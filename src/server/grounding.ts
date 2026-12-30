import type { FeedRecord, LifecycleTransition, RiskLevel } from "./types.js";
import { addCalendarDays } from "./time.js";

export type ScheduleMention = {
  sourceId: string;
  excerpt: string;
  label: string;
  anchorType: "same_day" | "next_day" | "day_of_week" | "explicit_calendar";
  parsedValue: string;
};

export type RiskEvidence = {
  risk: Exclude<RiskLevel, "none">;
  sourceId: string;
  excerpt: string;
};

export type ExtractedThread = {
  timeline: Array<{ sourceId: string; transition: LifecycleTransition }>;
  narrative: string;
  nextStep: string;
  riskEvidence: RiskEvidence[];
  scheduleMentions: ScheduleMention[];
  openQuestions: string[];
};

export type ThreadBatch = {
  threads: ExtractedThread[];
  nonOperationalIds: string[];
};

export type AuditContext = {
  recordById: Map<string, FeedRecord>;
  visibleRecords: FeedRecord[];
  morningDate: string;
  timezone: string;
};

export function canonicalize(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function buildSourceTextIndex(rec: FeedRecord): string {
  return canonicalize(
    [
      rec.text,
      rec.room,
      rec.guest,
      rec.eventType?.replaceAll("_", " "),
      rec.clockTime,
      rec.handoverMorning,
    ]
      .filter(Boolean)
      .join(" ; "),
  );
}

export function hasOpenRecordedStatus(rec: FeedRecord): boolean {
  return rec.recordedStatus === "unresolved" || rec.recordedStatus === "pending";
}

const STANDARD_CAPITALIZED_TERMS = new Set([
  "i", "sgd", "usd", "jpy", "eur", "myr", "idr", "gbp", "aud",
  "ota", "id", "wifi", "wi-fi", "am", "pm", "ac", "ooo", "fyi", "pin", "vip", "utc",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "mon", "tue", "wed", "thu", "fri", "sat", "sun",
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
  "mr", "mrs", "ms", "dr", "system", "note", "chinese", "indonesian", "japanese", "english",
]);

const MULTILINGUAL_SMALL_COUNTS: Array<[RegExp, string]> = [
  [/\b(?:one|single|satu)\b|一(?:晚|夜|个|名|位|间|份)/i, "1"],
  [/\b(?:two|couple|dua)\b|[二两](?:晚|夜|个|名|位|间|天)/i, "2"],
  [/\b(?:three|tiga)\b|三(?:晚|夜|个|名|位|间|天)/i, "3"],
  [/\b(?:four|empat)\b|四(?:晚|夜|个|名|位|间|天)/i, "4"],
  [/\b(?:five|lima)\b|五(?:晚|夜|个|名|位|间|天)/i, "5"],
];

/**
 * Audits generated prose for any numeric value or mid-sentence proper noun
 * that cannot be traced back to the cited source records.
 */
export function auditGrounding(generated: string, citedRecords: FeedRecord[]): string[] {
  if (!generated.trim() || citedRecords.length === 0) return [];
  const corpus = citedRecords.map(buildSourceTextIndex).join("\n");

  const validNumbers = new Set<string>(corpus.match(/\d+(?:[.,]\d+)*/g) ?? []);
  for (const token of [...validNumbers]) {
    validNumbers.add(token.replaceAll(",", ""));
  }
  for (const rec of citedRecords) {
    if (rec.handoverMorning) {
      for (const dateStr of [rec.handoverMorning, addCalendarDays(rec.handoverMorning, -1)]) {
        validNumbers.add(String(Number(dateStr.slice(8))));
        validNumbers.add(dateStr.slice(8));
      }
    }
  }
  for (const [rx, numeral] of MULTILINGUAL_SMALL_COUNTS) {
    if (rx.test(corpus)) validNumbers.add(numeral);
  }

  const ungrounded: string[] = [];

  for (const num of generated.normalize("NFKC").match(/\d+(?:[.,]\d+)*/g) ?? []) {
    const stripped = num.replaceAll(",", "");
    if (!validNumbers.has(num) && !validNumbers.has(stripped)) {
      ungrounded.push(num);
    }
  }

  const midSentenceProperNoun = /(?<=[^.!?:"“(\s]\s+["'(“]?)\p{Lu}[\p{L}'’-]*/gu;
  for (const match of generated.matchAll(midSentenceProperNoun)) {
    const word = match[0];
    const normalized = canonicalize(word).replace(/'s$/, "");
    if (!STANDARD_CAPITALIZED_TERMS.has(normalized) && !corpus.includes(normalized)) {
      ungrounded.push(word);
    }
  }

  return [...new Set(ungrounded)];
}

const compactAlnum = (s: string) => canonicalize(s).replace(/[^\p{L}\p{N}]+/gu, "");

export function excerptMatchesSource(
  ref: { sourceId: string; excerpt: string },
  thread: ExtractedThread,
  recordById: Map<string, FeedRecord>,
): boolean {
  const rec = recordById.get(ref.sourceId);
  if (!rec) return false;
  if (!thread.timeline.some((t) => t.sourceId === ref.sourceId)) return false;
  const excerptNorm = compactAlnum(ref.excerpt);
  if (excerptNorm.length < 2) return false;
  return compactAlnum(buildSourceTextIndex(rec)).includes(excerptNorm);
}

/** Prevents collapsing 3+ free-text items from a single shift into one blurred thread. */
export function hasExcessiveFreeTextBundling(
  thread: ExtractedThread,
  recordById: Map<string, FeedRecord>,
): boolean {
  const perShift = new Map<string, number>();
  const uniqueIds = new Set(thread.timeline.map((t) => t.sourceId));
  for (const id of uniqueIds) {
    const rec = recordById.get(id);
    if (rec?.origin === "free_text") {
      const bucket = rec.handoverMorning ?? "__undated__";
      perShift.set(bucket, (perShift.get(bucket) ?? 0) + 1);
    }
  }
  return Math.max(0, ...perShift.values()) > 2;
}

const ASSUMED_OUTCOME_RX =
  /\b(?:assume(?:d|s)?\s+(?:it|they|that|everything|the\s+issue)|sorted\s+itself\s+out|probably\s+(?:fine|okay|ok|fixed|resolved)|never\s+(?:called|came)\s+back|did(?:n't| not)\s+hear\s+back|line\s+cut\s+off|could(?:n't| not)\s+catch\s+which\s+room|presum(?:e|ed)\s+(?:fine|okay|resolved))\b|应该没事|大概好了|直ったと思います|連絡がないので|sepertinya\s+sudah|mungkin\s+sudah\s+(?:beres|aman|selesai)/i;

export function expressesUnconfirmedAssumption(text: string): boolean {
  return ASSUMED_OUTCOME_RX.test(text);
}

const CRITICAL_SAFETY_TYPE_RX =
  /^(?:medical|medical_emergency|emergency|safety|life_safety|fire|security|security_threat|injury|assault)$/i;

const ACUTE_SAFETY_SYMPTOM_RX =
  /\b(?:chest\s+pain|chest\s+tightness|heart\s+attack|cardiac|shortness\s+of\s+breath|difficulty\s+breathing|trouble\s+breathing|can(?:'t|not)\s+breathe|unconscious|unresponsive|passed\s+out|fainted|collapsed|seizure|stroke|severe\s+bleeding|bleeding\s+heavily|head\s+injury|anaphylaxis|severe\s+allergic\s+reaction|overdose|suicid\w*|self[\s-]harm|choking|fire\s+alarm|smell\s+of\s+(?:smoke|gas)|gas\s+leak|flames|assault\w*|weapon|knife|gun|intruder|break[\s-]in|broke\s+into|missing\s+child|threatened\s+(?:staff|guest))\b|胸痛|胸闷|心脏病|呼吸困难|喘不过气|昏迷|晕倒|失去意识|抽搐|中风|大出血|火灾|着火|煤气泄漏|燃气泄漏|胸の痛み|呼吸困難|意識がない|倒れた|火事|ガス漏れ|nyeri\s+dada|sakit\s+dada|sesak\s+napas|sulit\s+bernapas|pingsan|tidak\s+sadar|kejang|pendarahan|serangan\s+jantung|kebakaran|kebocoran\s+gas|bau\s+gas|penyusup/i;

const VERIFIED_EMERGENCY_CLEARANCE_RX =
  /\b(?:false\s+alarm|paramedics?\s+cleared|doctor\s+cleared|medically\s+cleared|fire\s+department\s+cleared|police\s+cleared|cleared\s+by\s+(?:paramedics|doctor|fire|police|hospital)|gas\s+shut\s+off\s+and\s+cleared)\b/i;

const DEFERRED_MEDICAL_CARE_RX =
  /\b(?:declined\s+ambulance|refused\s+ambulance|went\s+back\s+to\s+(?:his|her|their)?\s*room|wait\s+until\s+morning|see\s+a?\s*doctor\s+in\s+the\s+morning|no\s+doctor\s+seen|will\s+rest|said\s+(?:he|she|they)\s+would\s+rest)\b|不想叫救护车|tidak\s+mau\s+ambulans/i;

export function isUnconfirmedAcuteSafetyRecord(rec: FeedRecord): boolean {
  if (!ACUTE_SAFETY_SYMPTOM_RX.test(rec.text)) return false;
  if (DEFERRED_MEDICAL_CARE_RX.test(rec.text)) return true;
  return !VERIFIED_EMERGENCY_CLEARANCE_RX.test(rec.text);
}

const HELD_AWAITING_HANDOVER_RX =
  /\b(?:holding\s+(?:a|an|the)?\s*(?:parcel|package|item|luggage|bag|key|delivery|letter|mail|passport)|awaiting\s+(?:pickup|collection|guest)|left\s+at\s+(?:front\s+desk|reception)\s+for)\b/i;

const HANDED_OVER_RX = /\b(?:collected|picked\s+up|handed\s+over|delivered\s+to\s+guest|claimed)\b/i;

/** Detects records marked "resolved" that still describe an item held at reception awaiting handover. */
export function hasUnfinishedDeskHandover(rec: FeedRecord): boolean {
  return HELD_AWAITING_HANDOVER_RX.test(rec.text) && !HANDED_OVER_RX.test(rec.text);
}

/**
 * Deterministic defense-in-depth escalation rule for open threads.
 * Guarantees human safety/medical red flags (e.g. chest pain) and open statutory compliance
 * records are always escalated regardless of model variance.
 */
export function evaluateDeterministicRisk(citedRecords: FeedRecord[]): RiskLevel | null {
  for (const rec of citedRecords) {
    if (rec.eventType && CRITICAL_SAFETY_TYPE_RX.test(rec.eventType)) {
      return "life_safety_medical";
    }
    if (ACUTE_SAFETY_SYMPTOM_RX.test(rec.text)) {
      return "life_safety_medical";
    }
  }
  if (citedRecords.some((r) => r.eventType?.toLowerCase() === "compliance")) {
    return "regulatory_compliance";
  }
  return null;
}

const OCCUPANCY_CONFLICT_RX =
  /\b(?:in[\s-]house|still\s+shows?|checked\s+out\s+early|keep\s+billing|billing\s+(?:him|her|them|for\s+the\s+room)|door\s+ajar|no\s+luggage|not\s+slept\s+in|empty\s+room|nobody'?s\s+been\s+in|reconcile\s+this|occupancy)\b|masih\s+in[\s-]house|tidak\s+ada\s+koper|ditagih|在住|空室/i;

function matchesGuestSurname(noteText: string, checkInGuest: string | null | undefined): boolean {
  if (!checkInGuest) return true;
  const parts = checkInGuest
    .trim()
    .split(/\s+/)
    .map((p) => p.toLowerCase())
    .filter((p) => p.length >= 2);
  if (parts.length === 0) return true;
  const honorificMatch = /\b(?:mr|mrs|ms|miss|pak|bu|ibu|bapak|dr)\.?\s+([a-z]{2,})/i.exec(noteText);
  if (!honorificMatch) return true;
  return parts.includes(honorificMatch[1]!.toLowerCase());
}

/**
 * Finds earlier `check_in` records for rooms flagged with an occupancy/billing discrepancy
 * that were omitted from the thread timeline.
 */
export function findOmittedCheckInContext(thread: ExtractedThread, ctx: AuditContext): FeedRecord[] {
  const cited = thread.timeline
    .map((t) => ctx.recordById.get(t.sourceId))
    .filter((r): r is FeedRecord => Boolean(r));
  if (cited.length === 0) return [];

  const conflictRecords = cited.filter((r) => OCCUPANCY_CONFLICT_RX.test(r.text));
  if (conflictRecords.length === 0) return [];

  const citedSet = new Set(cited.map((r) => r.id));
  const omitted: FeedRecord[] = [];

  for (const conflict of conflictRecords) {
    for (const room of conflict.referencedRooms) {
      const priorCheckIns = ctx.visibleRecords
        .filter(
          (r) =>
            r.origin === "structured" &&
            r.eventType === "check_in" &&
            r.room === room &&
            r.epochMs <= conflict.epochMs &&
            !citedSet.has(r.id) &&
            matchesGuestSurname(conflict.text, r.guest),
        )
        .sort((a, b) => b.epochMs - a.epochMs);

      const latest = priorCheckIns[0];
      if (latest && !omitted.some((o) => o.id === latest.id)) {
        omitted.push(latest);
      }
    }
  }

  return omitted;
}

/**
 * Runs grounding, citation, coverage, bundling, and check-in-context checks on an extracted batch.
 */
export function verifyThreadBatch(batch: ThreadBatch, ctx: AuditContext): string[] {
  const defects: string[] = [];
  const covered = new Set<string>(batch.nonOperationalIds);
  const assignedToThread = new Set<string>();

  batch.threads.forEach((thread, idx) => {
    const tag = `thread #${idx + 1}`;
    const cited: FeedRecord[] = [];

    for (const step of thread.timeline) {
      covered.add(step.sourceId);
      assignedToThread.add(step.sourceId);
      const rec = ctx.recordById.get(step.sourceId);
      if (!rec) {
        defects.push(`${tag} references unknown sourceId "${step.sourceId}".`);
      } else {
        cited.push(rec);
      }
    }

    if (hasExcessiveFreeTextBundling(thread, ctx.recordById)) {
      defects.push(`${tag} combines 3+ free-text entries from one shift; separate distinct operational matters.`);
    }

    for (const copy of [thread.narrative, thread.nextStep, ...thread.openQuestions]) {
      const bad = auditGrounding(copy, cited);
      if (bad.length > 0) {
        defects.push(
          `${tag} contains ungrounded token(s) [${bad.join(", ")}] absent from its cited sources (${thread.timeline.map((t) => t.sourceId).join(", ")}).`,
        );
      }
    }

    for (const risk of thread.riskEvidence) {
      if (!excerptMatchesSource(risk, thread, ctx.recordById)) {
        defects.push(`${tag} risk excerpt for ${risk.sourceId} does not match the source text verbatim.`);
      }
    }

    for (const sched of thread.scheduleMentions) {
      if (!excerptMatchesSource(sched, thread, ctx.recordById)) {
        defects.push(`${tag} schedule excerpt for ${sched.sourceId} does not match the source text verbatim.`);
      }
    }

    for (const missingCheckIn of findOmittedCheckInContext(thread, ctx)) {
      defects.push(
        `${tag} raises a room ${missingCheckIn.room} stay/occupancy discrepancy without citing check-in record ${missingCheckIn.id}; add ${missingCheckIn.id} and extract its stated checkout date.`,
      );
    }

    // Prevent merging distinct check_in_issue (identity/OTA) and deposit_issue (payment) tasks into one thread
    const hasCheckInIssue = cited.some((r) => r.eventType === "check_in_issue");
    const hasDepositIssue = cited.some((r) => r.eventType === "deposit_issue");
    if (hasCheckInIssue && hasDepositIssue) {
      defects.push(
        `${tag} merges a check_in_issue and a deposit_issue into one thread; split identity/OTA verification and unpaid deposit collection into two separate threads.`,
      );
    }
  });

  for (const rec of ctx.visibleRecords) {
    const mustKeepInThread =
      hasOpenRecordedStatus(rec) ||
      (rec.origin === "free_text" && rec.operationalProse === true);

    if (!covered.has(rec.id) && (mustKeepInThread || rec.handoverMorning === ctx.morningDate)) {
      defects.push(`Record "${rec.id}" was omitted from both threads and nonOperationalIds.`);
    } else if (mustKeepInThread && !assignedToThread.has(rec.id)) {
      defects.push(
        `Record "${rec.id}" (${rec.origin === "free_text" ? "operational free-text entry" : `status=${rec.recordedStatus}`}) cannot be placed in nonOperationalIds.`,
      );
    }
  }

  return defects;
}
