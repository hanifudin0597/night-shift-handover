import type {
  AlertItem,
  ArchivedSource,
  FeedRecord,
  HandoverItem,
  HandoverPayload,
  HandoverState,
  Priority,
  RiskLevel,
  SourceEvidence,
} from "./types.js";
import type { StructuredLogger } from "./logger.js";
import { type HandoverRequest, normalizeFeed } from "./ingest.js";
import {
  addCalendarDays,
  findCalendarDates,
  formatReadableDate,
  parseEnglishWeekday,
  shiftCutoffEpochMs,
} from "./time.js";
import {
  type AuditContext,
  auditGrounding,
  evaluateDeterministicRisk,
  excerptMatchesSource,
  expressesUnconfirmedAssumption,
  type ExtractedThread,
  findOmittedCheckInContext,
  hasExcessiveFreeTextBundling,
  hasOpenRecordedStatus,
  hasUnfinishedDeskHandover,
  isUnconfirmedAcuteSafetyRecord,
  type ScheduleMention,
} from "./grounding.js";
import { runThreadExtraction } from "./extractor.js";
import type { ModelCompleteFn } from "./gemini.js";

/**
 * Safety-first ordering inside `act`:
 * Acute human safety/medical events always occupy Rank 0.
 */
const PRIORITY_ORDER_WITHIN_ACT: readonly string[] = [
  "life_safety_medical",
  "facility_safety_hazard",
  "guest_imminently_blocked",
  "regulatory_compliance",
  "time_critical_today",
  "uncollected_payment",
];

const URGENT_RISKS: ReadonlyArray<Exclude<RiskLevel, "none" | "minor_back_of_house">> = [
  "life_safety_medical",
  "facility_safety_hazard",
  "guest_imminently_blocked",
  "regulatory_compliance",
  "uncollected_payment",
];

const PRIORITY_WEIGHT: Record<Priority, number> = { act: 0, pending: 1, fyi: 2 };
const STATE_WEIGHT: Record<HandoverState, number> = {
  new_tonight: 0,
  still_open: 1,
  newly_resolved: 2,
  resolved_earlier: 3,
};

const RELATIVE_TIME_RX =
  /\b(?:today|tomorrow|tonight|yesterday|last night|(?:this|next|in the|the following)\s+(?:morning|evening|afternoon|night))\b/i;

const CHECKOUT_DATE_CUE_RX = /\b(?:check[\s-]?out|through|until|depart|leaving|scheduled|repair)\b/i;

/**
 * Anchors schedule mentions relative to the record in which they were written.
 * Overnight/post-midnight "next_day" returns both possible calendar mornings so ambiguity is surfaced.
 */
export function resolveMentionDates(mention: ScheduleMention, rec: FeedRecord): string[] {
  if (mention.anchorType === "explicit_calendar") {
    return findCalendarDates(mention.excerpt, rec.handoverMorning ?? mention.parsedValue).slice(0, 1);
  }
  if (!rec.handoverMorning) return [];

  if (mention.anchorType === "day_of_week") {
    const targetDow = parseEnglishWeekday(mention.parsedValue);
    if (targetDow < 0) return [];
    let dateCursor = rec.calendarDate ?? addCalendarDays(rec.handoverMorning, -1);
    for (let step = 0; step < 7; step++) {
      if (new Date(`${dateCursor}T00:00:00Z`).getUTCDay() === targetDow) return [dateCursor];
      dateCursor = addCalendarDays(dateCursor, 1);
    }
    return [];
  }

  if (mention.anchorType === "same_day") {
    return [rec.calendarDate ?? rec.handoverMorning];
  }

  // next_day: unambiguous only if written before midnight (calendarDate < handoverMorning)
  if (rec.calendarDate && rec.calendarDate < rec.handoverMorning) {
    return [rec.handoverMorning];
  }
  return [rec.handoverMorning, addCalendarDays(rec.handoverMorning, 1)];
}

function detectElapsedDeadlines(cited: FeedRecord[], ctx: AuditContext): AlertItem[] {
  const cutoff = shiftCutoffEpochMs(ctx.morningDate, ctx.timezone);
  const alerts: AlertItem[] = [];

  for (let i = 0; i < cited.length; i++) {
    const rec = cited[i]!;
    const hourToken = /\b(\d{1,3})[\s-]?(?:hours?|hrs?|h)\b/i.exec(rec.text);
    if (!hourToken || !/\b(?:deadline|within|time limit|no later than)\b/i.test(rec.text)) {
      continue;
    }
    const hours = Number(hourToken[1]);
    const predecessors = cited.slice(0, i).filter((p) => p.handoverMorning !== null);
    if (predecessors.length === 0) continue;

    const latestPredecessorMs = Math.max(...predecessors.map((p) => p.epochMs));
    if (cutoff - latestPredecessorMs > hours * 3_600_000) {
      alerts.push({
        kind: "deadline",
        message: `The stated ${hours}-hour limit has likely elapsed as of 07:00 on ${formatReadableDate(ctx.morningDate)}.`,
      });
    }
  }

  return alerts;
}

function quoteRecordVerbatim(rec: FeedRecord): string {
  const prefix = rec.room ? `Room ${rec.room}: ` : "";
  return `${prefix}“${rec.text || "No description logged"}”`;
}

function buildFallbackThread(rec: FeedRecord, question: string): ExtractedThread {
  return {
    timeline: [
      {
        sourceId: rec.id,
        transition:
          rec.recordedStatus === "resolved"
            ? "context_only"
            : expressesUnconfirmedAssumption(rec.text)
              ? "unverified_assumption"
              : "report",
      },
    ],
    narrative: quoteRecordVerbatim(rec),
    nextStep: "",
    riskEvidence: [],
    scheduleMentions: [],
    openQuestions: [question],
  };
}

function dedupeAlerts(alerts: AlertItem[]): AlertItem[] {
  const seen = new Set<string>();
  const out: AlertItem[] = [];
  for (const a of alerts) {
    const key = `${a.kind}::${a.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(a);
    }
  }
  return out;
}

/**
 * Deterministically reconciles an extracted thread into a HandoverItem (or "archive_earlier_shift").
 */
export function reconcileThread(
  rawThread: ExtractedThread,
  ctx: AuditContext,
): HandoverItem | "archive_earlier_shift" {
  // Deterministic check-in auto-linking: preserve prior check_in records on stay/occupancy discrepancies
  const missingCheckIns = findOmittedCheckInContext(rawThread, ctx);
  const augmentedTimeline = [...rawThread.timeline];
  const augmentedSchedules = [...rawThread.scheduleMentions];

  for (const ci of missingCheckIns) {
    augmentedTimeline.push({ sourceId: ci.id, transition: "context_only" });
    if (CHECKOUT_DATE_CUE_RX.test(ci.text)) {
      for (const iso of findCalendarDates(ci.text, ci.handoverMorning ?? ctx.morningDate)) {
        const dayNum = String(Number(iso.slice(8)));
        const excerptMatch = new RegExp(
          `(?:\\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\\s+)?\\b0?${dayNum}(?:st|nd|rd|th)?\\s+[a-z]{3,9}\\b`,
          "i",
        ).exec(ci.text);
        if (excerptMatch) {
          augmentedSchedules.push({
            sourceId: ci.id,
            excerpt: excerptMatch[0],
            label: "recorded checkout",
            anchorType: "explicit_calendar",
            parsedValue: iso,
          });
        }
      }
    }
  }

  const thread: ExtractedThread = {
    ...rawThread,
    timeline: augmentedTimeline,
    scheduleMentions: augmentedSchedules,
  };

  // Deduplicate & sort timeline entries chronologically
  const uniqueIds = new Set<string>();
  const orderedSteps = thread.timeline
    .filter((s) => {
      if (!ctx.recordById.has(s.sourceId) || uniqueIds.has(s.sourceId)) return false;
      uniqueIds.add(s.sourceId);
      return true;
    })
    .map((s) => ({ rec: ctx.recordById.get(s.sourceId)!, transition: s.transition }))
    .sort((a, b) => a.rec.epochMs - b.rec.epochMs);

  if (orderedSteps.length === 0) return "archive_earlier_shift";

  const cited = orderedSteps.map((s) => s.rec);
  const alerts: AlertItem[] = [];

  if (missingCheckIns.length > 0) {
    alerts.push({
      kind: "contradiction",
      message: `Auto-linked prior stay record (${missingCheckIns.map((c) => c.id).join(", ")}) for occupancy reconciliation.`,
    });
  }

  // Chronological lifecycle replay
  let open = false;
  let assumedOnly = false;
  let closingRecord: FeedRecord | null = null;

  for (const step of orderedSteps) {
    const { rec } = step;
    let transition = step.transition;

    // Unconfirmed assumptions never close a thread
    if (
      transition === "confirmed_closed" &&
      rec.recordedStatus !== "resolved" &&
      expressesUnconfirmedAssumption(rec.text)
    ) {
      transition = "unverified_assumption";
    }

    // Acute life-safety/medical records without verified emergency clearance cannot close
    if (
      (transition === "confirmed_closed" || transition === "context_only") &&
      isUnconfirmedAcuteSafetyRecord(rec)
    ) {
      transition = "report";
      alerts.push({
        kind: "safety",
        message: "Acute safety/medical event without confirmed emergency clearance; immediate morning verification required.",
      });
    }

    // Items still being held at front desk cannot be treated as completed context_only
    if (
      (transition === "confirmed_closed" || transition === "context_only") &&
      hasUnfinishedDeskHandover(rec)
    ) {
      transition = "report";
    }

    if (
      hasOpenRecordedStatus(rec) ||
      (transition !== "confirmed_closed" && transition !== "context_only")
    ) {
      open = true;
      closingRecord = null;
      assumedOnly = transition === "unverified_assumption" && !hasOpenRecordedStatus(rec);

      if (rec.recordedStatus === "resolved") {
        alerts.push({
          kind: "contradiction",
          message: `Record ${rec.id} is marked "resolved" in the system, yet its description leaves an unfinished action.`,
        });
      }
    } else if (transition === "confirmed_closed") {
      open = false;
      assumedOnly = false;
      closingRecord = rec;
    }
  }

  if (assumedOnly) {
    alerts.push({
      kind: "verification",
      message: "Outcome was assumed without confirmation; verify whether the issue persists.",
    });
  }

  const fromCurrentShift = (r: FeedRecord) => r.handoverMorning === ctx.morningDate;

  let state: HandoverState;
  if (cited.every(fromCurrentShift)) {
    state = "new_tonight";
  } else if (open) {
    state = "still_open";
  } else if (closingRecord && fromCurrentShift(closingRecord)) {
    state = "newly_resolved";
  } else if (cited.every((r) => r.handoverMorning === cited[0]!.handoverMorning)) {
    return "archive_earlier_shift";
  } else {
    state = "resolved_earlier";
  }

  const latest = cited[cited.length - 1]!;
  if (state === "still_open" && !cited.some(fromCurrentShift)) {
    alerts.push({
      kind: "verification",
      message: `No update on the latest shift; last noted ${latest.handoverMorning ? `in the shift ending ${formatReadableDate(latest.handoverMorning)}` : "in an undated section"}.`,
    });
  }
  if (cited.some((r) => r.handoverMorning === null)) {
    alerts.push({
      kind: "ambiguity",
      message: "Includes an excerpt from a free-text section without a readable shift date.",
    });
  }

  // Schedule anchoring & ambiguity checks
  let dueThisMorning = false;
  if (open) {
    const validMentions = thread.scheduleMentions.filter((m) =>
      excerptMatchesSource(m, thread, ctx.recordById),
    );
    for (const mention of validMentions) {
      const rec = ctx.recordById.get(mention.sourceId)!;
      const dates = resolveMentionDates(mention, rec);
      if (dates.length === 0) continue;

      if (dates.includes(ctx.morningDate)) {
        dueThisMorning = true;
      }

      const cleanExcerpt = mention.excerpt.trim().replace(/[.。]$/, "");
      if (dates.length > 1) {
        alerts.push({
          kind: "ambiguity",
          message: `Ambiguous date: “${cleanExcerpt}” was logged overnight in the shift ending ${formatReadableDate(rec.handoverMorning!)}, so it could mean ${dates.map(formatReadableDate).join(" or ")}.`,
        });
      } else if (dates[0]! < ctx.morningDate) {
        alerts.push({
          kind: "deadline",
          message: `“${cleanExcerpt}” refers to ${formatReadableDate(dates[0]!)}, which has passed with no completion logged.`,
        });
      } else if (
        mention.anchorType !== "explicit_calendar" &&
        findCalendarDates(mention.excerpt, ctx.morningDate).length === 0
      ) {
        alerts.push({
          kind: "ambiguity",
          message: `“${cleanExcerpt}” resolves to ${formatReadableDate(dates[0]!)}.`,
        });
      }
    }

    // Fallback: inspect explicit checkout dates inside linked check_in records, or same-shift early checkout requests
    if (!dueThisMorning) {
      for (const rec of cited) {
        if (
          rec.origin === "structured" &&
          rec.eventType === "check_in" &&
          CHECKOUT_DATE_CUE_RX.test(rec.text)
        ) {
          const dates = findCalendarDates(rec.text, rec.handoverMorning ?? ctx.morningDate);
          if (dates.includes(ctx.morningDate)) dueThisMorning = true;
        }
        if (
          rec.origin === "structured" &&
          rec.eventType === "early_checkout_request" &&
          rec.handoverMorning === ctx.morningDate
        ) {
          dueThisMorning = true;
        }
      }
    }

    alerts.push(...detectElapsedDeadlines(cited, ctx));
  }

  // Risk & priority resolution
  const activeRisks = new Set<RiskLevel>();
  const isDisputedCharge = orderedSteps.some((s) => s.transition === "disputed_reopen");
  for (const risk of thread.riskEvidence) {
    if (excerptMatchesSource(risk, thread, ctx.recordById)) {
      // A contested charge that was already applied is a dispute to investigate, not an uncollected payment
      if (risk.risk === "uncollected_payment" && isDisputedCharge) continue;
      activeRisks.add(risk.risk);
    }
  }
  const deterministicRisk = open ? evaluateDeterministicRisk(cited) : null;
  if (deterministicRisk) activeRisks.add(deterministicRisk);

  const topUrgentRisk = URGENT_RISKS.find((r) => activeRisks.has(r));

  let priority: Priority = "pending";
  let priorityRule = "open_followup";

  if (!open) {
    priority = "fyi";
    priorityRule = "closed_or_informational";
  } else if (topUrgentRisk) {
    priority = "act";
    priorityRule = topUrgentRisk;
  } else if (dueThisMorning) {
    priority = "act";
    priorityRule = "time_critical_today";
  } else if (assumedOnly) {
    priority = "fyi";
    priorityRule = "unverified_assumption";
  } else if (activeRisks.has("minor_back_of_house") && !cited.some(hasOpenRecordedStatus)) {
    priority = "fyi";
    priorityRule = "minor_back_of_house";
  }

  // Final grounding barrier on generated wording
  const narrative = thread.narrative.trim();
  const nextStep = open ? thread.nextStep.trim() : "";

  if (open && !nextStep) {
    alerts.push({
      kind: "verification",
      message: "No explicit resolution recorded; confirm whether action is still required.",
    });
  }

  const wordingGrounded =
    auditGrounding(narrative, cited).length === 0 &&
    (nextStep ? auditGrounding(nextStep, cited).length === 0 : true);

  const mergedText = [nextStep, narrative].filter(Boolean).join(" ");
  if (wordingGrounded && RELATIVE_TIME_RX.test(mergedText)) {
    alerts.push({
      kind: "ambiguity",
      message: "Relative time expressions refer to the original record's shift, not this handover morning.",
    });
  }

  if (!wordingGrounded) {
    alerts.unshift({
      kind: "verification",
      message: "Shown verbatim from source logs because generated wording failed grounding audit.",
    });
  }

  for (const q of thread.openQuestions) {
    const trimmed = q.trim();
    if (trimmed && auditGrounding(trimmed, cited).length === 0) {
      alerts.push({ kind: "gap", message: trimmed });
    }
  }

  const verbatimCopy = cited.map(quoteRecordVerbatim).join(" ");

  return {
    text: wordingGrounded ? mergedText : verbatimCopy,
    nextStep: wordingGrounded ? nextStep : "",
    context: wordingGrounded ? narrative : verbatimCopy,
    priority,
    state,
    refs: cited.map((r) => r.id),
    alerts: dedupeAlerts(alerts),
    priorityRule,
  };
}

function actRank(item: HandoverItem): number {
  const idx = PRIORITY_ORDER_WITHIN_ACT.indexOf(item.priorityRule);
  return idx === -1 ? PRIORITY_ORDER_WITHIN_ACT.length : idx;
}

export async function buildMorningHandover(
  req: HandoverRequest,
  correlationId: string,
  logger: StructuredLogger,
  complete: ModelCompleteFn,
  models: string[],
): Promise<HandoverPayload> {
  const feed = normalizeFeed(req);

  logger("feed.normalized", {
    inputEvents: req.events.length,
    totalParsed: feed.totalParsed,
    visibleRecords: feed.visibleRecords.length,
    droppedAfterCutoff: feed.droppedAfterCutoff,
    warningCount: feed.warnings.length,
  });

  const baseMeta = {
    hotelId: req.hotel.id,
    hotelName: req.hotel.name,
    timezone: req.hotel.timezone,
    correlationId,
    model: null as string | null,
    generatedAt: new Date().toISOString(),
    visibleRecords: feed.visibleRecords.length,
    droppedAfterCutoff: feed.droppedAfterCutoff,
  };

  if (feed.visibleRecords.length === 0) {
    return {
      morningDate: req.morningDate,
      items: [],
      sources: {},
      warnings: feed.warnings,
      archivedSources: [],
      meta: baseMeta,
    };
  }

  const ctx: AuditContext = {
    recordById: new Map(feed.visibleRecords.map((r) => [r.id, r])),
    visibleRecords: feed.visibleRecords,
    morningDate: req.morningDate,
    timezone: req.hotel.timezone,
  };

  const { batch, model } = await runThreadExtraction(ctx, logger, complete, models);

  // Unwrap any disallowed free-text mega-bundles so individual entries are recovered verbatim
  const validThreads = batch.threads.filter(
    (t) =>
      t.timeline.some((s) => ctx.recordById.has(s.sourceId)) &&
      !hasExcessiveFreeTextBundling(t, ctx.recordById),
  );

  const representedIds = new Set(validThreads.flatMap((t) => t.timeline.map((s) => s.sourceId)));
  const nonOpSet = new Set(batch.nonOperationalIds);
  const archived: ArchivedSource[] = [];

  for (const rec of feed.visibleRecords) {
    if (representedIds.has(rec.id)) continue;

    const safelyIgnored =
      nonOpSet.has(rec.id) &&
      !hasOpenRecordedStatus(rec) &&
      !(rec.origin === "free_text" && rec.operationalProse === true);

    if (safelyIgnored) {
      archived.push({ id: rec.id, disposition: "non-operational greeting or section header" });
    } else if (
      rec.origin === "structured" &&
      rec.recordedStatus === "resolved" &&
      rec.handoverMorning !== req.morningDate
    ) {
      archived.push({ id: rec.id, disposition: "routine record completed on an earlier shift" });
    } else {
      validThreads.push(
        buildFallbackThread(rec, "Included verbatim because automated extraction omitted this entry."),
      );
      logger("record.recovered_verbatim", { sourceId: rec.id }, "warn");
    }
  }

  const items: HandoverItem[] = [];
  for (const thread of validThreads) {
    const result = reconcileThread(thread, ctx);
    if (result === "archive_earlier_shift") {
      for (const step of thread.timeline) {
        if (ctx.recordById.has(step.sourceId)) {
          archived.push({
            id: step.sourceId,
            disposition: "routine record completed on an earlier shift",
          });
        }
      }
    } else {
      items.push(result);
    }
  }

  items.sort(
    (a, b) =>
      PRIORITY_WEIGHT[a.priority] - PRIORITY_WEIGHT[b.priority] ||
      actRank(a) - actRank(b) ||
      STATE_WEIGHT[a.state] - STATE_WEIGHT[b.state] ||
      (a.refs[0] ?? "").localeCompare(b.refs[0] ?? ""),
  );

  for (const item of items) {
    logger("handover.item", {
      refs: item.refs,
      priority: item.priority,
      state: item.state,
      priorityRule: item.priorityRule,
      alertCount: item.alerts.length,
    });
  }

  const citedIds = new Set(items.flatMap((i) => i.refs));
  const seenArchived = new Set<string>();
  const archivedSources: ArchivedSource[] = [];
  for (const entry of archived) {
    if (ctx.recordById.has(entry.id) && !citedIds.has(entry.id) && !seenArchived.has(entry.id)) {
      seenArchived.add(entry.id);
      archivedSources.push(entry);
    }
  }

  const sources: Record<string, SourceEvidence> = {};
  for (const rec of feed.visibleRecords) {
    sources[rec.id] = {
      text: rec.text,
      origin: rec.origin,
      shiftDate: rec.handoverMorning,
      localTime: rec.clockTime,
      ...(rec.origin === "structured"
        ? {
            eventType: rec.eventType,
            room: rec.room,
            guest: rec.guest,
            recordedStatus: rec.recordedStatus,
          }
        : {}),
    };
  }

  logger("handover.ready", {
    model,
    totalItems: items.length,
    actItems: items.filter((i) => i.priority === "act").length,
    pendingItems: items.filter((i) => i.priority === "pending").length,
    fyiItems: items.filter((i) => i.priority === "fyi").length,
    archivedCount: archivedSources.length,
    warningCount: feed.warnings.length,
  });

  return {
    morningDate: req.morningDate,
    items,
    sources,
    warnings: feed.warnings,
    archivedSources,
    meta: {
      ...baseMeta,
      model,
    },
  };
}
