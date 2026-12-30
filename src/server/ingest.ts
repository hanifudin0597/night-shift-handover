import { z } from "zod";
import type { FeedRecord } from "./types.js";
import {
  addCalendarDays,
  findCalendarDates,
  isCalendarDate,
  isOffsetTimestamp,
  resolveHandoverMorning,
  shiftCutoffEpochMs,
  toHotelWallClock,
} from "./time.js";

const cappedString = (max: number, message?: string) => z.string().max(max, message);

export const handoverRequestSchema = z.object({
  hotel: z.object({
    id: cappedString(100).trim().min(1, "hotel.id is required"),
    name: cappedString(200).trim().min(1, "hotel.name is required"),
    timezone: z
      .string()
      .regex(/^[+-](0\d|1[0-4]):[0-5]\d$/, "timezone must be a UTC offset like +08:00 or -05:00"),
    rooms: z.number().int().positive().optional(),
  }),
  events: z
    .array(
      z.object({
        id: cappedString(100).trim().min(1, "event.id is required"),
        timestamp: z
          .string()
          .refine(isOffsetTimestamp, "timestamp must be a valid ISO-8601 datetime with timezone offset"),
        type: cappedString(100).trim().min(1, "event.type is required"),
        room: cappedString(50).nullish(),
        guest: cappedString(200).nullish(),
        description: cappedString(5000).nullish(),
        status: cappedString(50).nullish(),
      }),
    )
    .max(1000, "events cannot exceed 1000 entries"),
  proseText: cappedString(60_000, "proseText cannot exceed 60,000 characters"),
  morningDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "morningDate must be YYYY-MM-DD")
    .refine(isCalendarDate, "morningDate is not a valid calendar date"),
});

export type HandoverRequest = z.infer<typeof handoverRequestSchema>;

/**
 * Identifies room numbers referenced in structured room fields or multilingual free text
 * while ignoring calendar years (20xx) and clock times.
 */
export function extractReferencedRooms(text: string, structuredRoom?: string | null): string[] {
  const rooms = new Set<string>();
  if (structuredRoom?.trim()) {
    rooms.add(structuredRoom.trim());
  }

  const patterns: RegExp[] = [
    /\b(?:rooms?|rm\.?|kamar|bilik)\s*#?(\d{2,4}[A-Z]?)\b/gi,
    /(?:^|[\s—–,;:(])(\d{3,4}[A-Z]?)\s*(?:房|号房|号室|号)/g,
    /\b(?:in|for|from|near|to|about|moved to|outside|noticed)\s+(\d{3,4}[A-Z]?)\b/gi,
    /^\s*(\d{3,4}[A-Z]?)(?=\s*(?:[—–:\-]|那个|房|had\b|is\b|was\b))/gi,
  ];

  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const token = match[1]?.trim();
      if (token && !/^20\d{2}$/.test(token)) {
        rooms.add(token);
      }
    }
  }

  for (const m of text.matchAll(/\brooms?\s+((?:\d{2,4}[A-Z]?(?:\s*,\s*|\s+and\s+)?)+)/gi)) {
    for (const num of m[1]!.matchAll(/\d{2,4}[A-Z]?/gi)) {
      if (!/^20\d{2}$/.test(num[0])) rooms.add(num[0]);
    }
  }

  return [...rooms];
}

const NON_OPERATIONAL_PHRASE_RX =
  /^(?:hi\s+all|hello|hey\s+team|good\s+(?:morning|evening)|covering\s+tonight|few\s+things\s+to\s+pass\s+on|things\s+to\s+note|notes?:|that'?s\s+(?:it|all)\s*(?:from\s+me)?[.!]?|thanks?[.!]?)$/i;

const OPERATIONAL_SIGNAL_RX =
  /\d{3}|issue|problem|broken|complaint|check.?in|guest|leak|safe|wifi|pain|doctor|machine|repair|deposit/i;

function classifyOperationalProse(text: string, isBullet: boolean): boolean {
  if (isBullet) return true;
  const trimmed = text.trim();
  if (NON_OPERATIONAL_PHRASE_RX.test(trimmed)) return false;
  if (trimmed.length <= 45 && trimmed.endsWith(":")) return false;
  if (/^hi\s+all\b/i.test(trimmed) && !OPERATIONAL_SIGNAL_RX.test(trimmed)) return false;
  return true;
}

function isShiftHeading(line: string, anchorDate: string): boolean {
  if (line.length > 160) return false;
  if (/^#{1,6}\s+/.test(line)) return true;
  return /^\W*(?:night|shift|date|malam|夜|班次)\b/i.test(line) && findCalendarDates(line, anchorDate).length > 0;
}

/**
 * Line-oriented state-machine parser for free-text shift logs.
 * Preserves verbatim wording per paragraph/bullet and resolves shift dates from section headings.
 */
export function parseFreeTextShifts(
  proseText: string,
  anchorDate: string,
  tzOffset: string,
): { records: FeedRecord[]; undatedSections: string[] } {
  const records: FeedRecord[] = [];
  const undatedSections: string[] = [];
  if (!proseText.trim()) return { records, undatedSections };

  let activeMorning: string | null = null;
  let seenDatedSection = false;
  let bufferLines: string[] = [];
  let bufferIsBullet = false;

  const flushBuffer = () => {
    if (bufferLines.length === 0) return;
    const rawBlock = bufferLines.join("\n").trim();
    bufferLines = [];
    const wasBullet = bufferIsBullet;
    bufferIsBullet = false;

    if (!rawBlock || /^[-*_=\s]+$/.test(rawBlock)) return;
    // Skip file-level markdown blockquote notes appearing before the first dated night heading
    if (!seenDatedSection && rawBlock.split("\n").every((l) => l.trim().startsWith(">"))) {
      return;
    }

    const seq = records.length + 1;
    records.push({
      id: `log_${seq}`,
      origin: "free_text",
      handoverMorning: activeMorning,
      clockTime: null,
      calendarDate: null,
      epochMs: activeMorning ? shiftCutoffEpochMs(activeMorning, tzOffset) - 10_000 + seq : seq,
      text: rawBlock,
      operationalProse: classifyOperationalProse(rawBlock, wasBullet),
      referencedRooms: extractReferencedRooms(rawBlock),
    });
  };

  for (const rawLine of proseText.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();

    if (!trimmed || /^[-*_=\s]{3,}$/.test(trimmed)) {
      flushBuffer();
      continue;
    }

    if (isShiftHeading(trimmed, anchorDate)) {
      flushBuffer();
      const dates = findCalendarDates(trimmed, anchorDate);
      if (dates.length > 0) {
        seenDatedSection = true;
        if (dates.length >= 2) {
          activeMorning = dates[dates.length - 1]!;
        } else {
          const explicitMorning =
            /\bmorning\b|pagi|早/i.test(trimmed) && !/\bnight\b|malam|夜|晚/i.test(trimmed);
          activeMorning = explicitMorning ? dates[0]! : addCalendarDays(dates[0]!, 1);
        }
      } else if (seenDatedSection || !/^#\s+/.test(trimmed)) {
        activeMorning = null;
        undatedSections.push(trimmed);
      }
      continue;
    }

    const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (bullet) {
      flushBuffer();
      bufferIsBullet = true;
      bufferLines.push(bullet[1]!.trim());
      continue;
    }

    bufferLines.push(trimmed);
  }

  flushBuffer();
  return { records, undatedSections };
}

export type NormalizedFeed = {
  visibleRecords: FeedRecord[];
  droppedAfterCutoff: number;
  totalParsed: number;
  undatedSections: string[];
  warnings: string[];
};

const VALID_EVENT_STATUSES = new Set(["resolved", "unresolved", "pending"]);

export function normalizeFeed(req: HandoverRequest): NormalizedFeed {
  const tz = req.hotel.timezone;
  const feedWarnings: string[] = [];

  const structured: FeedRecord[] = req.events.map((ev) => {
    const wall = toHotelWallClock(ev.timestamp, tz);
    const body = ev.description ?? "";
    return {
      id: ev.id,
      origin: "structured",
      handoverMorning: resolveHandoverMorning(ev.timestamp, tz),
      clockTime: wall.clockTime,
      calendarDate: wall.calendarDate,
      epochMs: Date.parse(ev.timestamp),
      text: body,
      eventType: ev.type,
      room: ev.room ?? null,
      guest: ev.guest ?? null,
      recordedStatus: ev.status ?? null,
      referencedRooms: extractReferencedRooms(body, ev.room),
    };
  });

  const { records: freeText, undatedSections } = parseFreeTextShifts(
    req.proseText,
    req.morningDate,
    tz,
  );

  // Guarantee zero ID collision between structured events and generated free-text IDs
  const occupiedIds = new Set(structured.map((r) => r.id));
  for (const rec of freeText) {
    while (occupiedIds.has(rec.id)) {
      rec.id = `txt_${rec.id}`;
    }
    occupiedIds.add(rec.id);
  }

  const combined = [...structured, ...freeText].sort((a, b) => a.epochMs - b.epochMs);

  // Enforce strict 07:00 local cutoff before any downstream LLM sees the feed
  const visibleRecords = combined.filter(
    (rec) => rec.handoverMorning === null || rec.handoverMorning <= req.morningDate,
  );
  const droppedAfterCutoff = combined.length - visibleRecords.length;

  // Preserve duplicate IDs distinctly with an explicit warning
  const idOccurrences = new Map<string, number>();
  for (const rec of visibleRecords) {
    const n = (idOccurrences.get(rec.id) ?? 0) + 1;
    idOccurrences.set(rec.id, n);
    if (n > 1) {
      feedWarnings.push(`Duplicate entry ID "${rec.id}" received; kept separately as "${rec.id}#${n}".`);
      rec.id = `${rec.id}#${n}`;
    }
  }

  if (visibleRecords.length === 0) {
    feedWarnings.push(
      combined.length === 0
        ? "No input received; verify the feed."
        : `No records found at or before 07:00 on ${req.morningDate}; verify the feed and selected date.`,
    );
    return {
      visibleRecords,
      droppedAfterCutoff,
      totalParsed: combined.length,
      undatedSections,
      warnings: feedWarnings,
    };
  }

  const presentShifts = new Set(
    visibleRecords.map((r) => r.handoverMorning).filter((d): d is string => d !== null),
  );
  if (!presentShifts.has(req.morningDate)) {
    feedWarnings.push(
      `No entries were logged for the shift ending ${req.morningDate} 07:00; verify upstream logging before assuming a quiet shift.`,
    );
  }

  const chronologicalShifts = [...presentShifts].sort();
  if (chronologicalShifts.length > 0) {
    const gaps: string[] = [];
    for (
      let day = chronologicalShifts[0]!;
      day < req.morningDate && gaps.length < 31;
      day = addCalendarDays(day, 1)
    ) {
      if (!presentShifts.has(day)) gaps.push(day);
    }
    if (gaps.length > 0) {
      feedWarnings.push(
        `Missing shift feed for ${gaps.join(", ")}; intermediate updates may be unavailable.`,
      );
    }
  }

  if (undatedSections.length > 0) {
    feedWarnings.push(
      `Free-text log contains ${undatedSections.length} section heading(s) without a recognizable date.`,
    );
  }

  for (const rec of visibleRecords) {
    if (
      rec.origin === "structured" &&
      (!rec.recordedStatus || !VALID_EVENT_STATUSES.has(rec.recordedStatus))
    ) {
      feedWarnings.push(
        `Record ${rec.id} has an unrecognized status (${rec.recordedStatus ? `"${rec.recordedStatus}"` : "missing"}); treated as requiring review.`,
      );
    }
  }

  return {
    visibleRecords,
    droppedAfterCutoff,
    totalParsed: combined.length,
    undatedSections,
    warnings: feedWarnings,
  };
}

/**
 * Indexes rooms referenced across 2+ visible records so cross-night threads and
 * check-in vs. occupancy contradictions are immediately visible during extraction.
 */
export function buildRoomThreadHints(records: FeedRecord[]): Record<string, string[]> {
  const roomMap = new Map<string, string[]>();
  for (const rec of records) {
    for (const room of rec.referencedRooms) {
      const ids = roomMap.get(room) ?? [];
      if (!ids.includes(rec.id)) ids.push(rec.id);
      roomMap.set(room, ids);
    }
  }
  const shared: Record<string, string[]> = {};
  for (const [room, ids] of [...roomMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (ids.length >= 2) shared[room] = ids;
  }
  return shared;
}
