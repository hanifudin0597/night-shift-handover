const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
export const HANDOVER_CUTOFF_HOUR = 7;

const MONTH_INDEX: Record<string, number> = {
  jan: 1, january: 1, januari: 1,
  feb: 2, february: 2, februari: 2,
  mar: 3, march: 3, maret: 3,
  apr: 4, april: 4,
  may: 5, mei: 5,
  jun: 6, june: 6, juni: 6,
  jul: 7, july: 7, juli: 7,
  aug: 8, august: 8, agustus: 8, ags: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, okt: 10, oktober: 10,
  nov: 11, november: 11,
  dec: 12, december: 12, des: 12, desember: 12,
};

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const ENGLISH_WEEKDAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

function twoDigits(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function timezoneOffsetToMs(offset: string): number {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!match) {
    throw new Error(`Invalid UTC offset: ${offset}`);
  }
  const direction = match[1] === "-" ? -1 : 1;
  return direction * (Number(match[2]) * MS_PER_HOUR + Number(match[3]) * MS_PER_MINUTE);
}

export function isCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === dateStr;
}

export function isOffsetTimestamp(ts: string): boolean {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(ts);
  if (!match) return false;
  const [, datePart, h, m, s, tzPart] = match;
  if (!datePart || !isCalendarDate(datePart)) return false;
  if (Number(h) > 23 || Number(m) > 59 || Number(s) > 59) return false;
  if (tzPart && tzPart !== "Z") {
    const om = /^[+-](\d{2}):(\d{2})$/.exec(tzPart);
    if (!om || Number(om[1]) > 14 || Number(om[2]) > 59) return false;
  }
  return !Number.isNaN(Date.parse(ts));
}

export function addCalendarDays(isoDate: string, delta: number): string {
  const base = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(base + delta * MS_PER_DAY).toISOString().slice(0, 10);
}

export function toHotelWallClock(isoTimestamp: string, tzOffset: string): {
  calendarDate: string;
  clockTime: string;
  hour: number;
  minute: number;
  second: number;
  ms: number;
} {
  const shifted = new Date(Date.parse(isoTimestamp) + timezoneOffsetToMs(tzOffset));
  return {
    calendarDate: shifted.toISOString().slice(0, 10),
    clockTime: shifted.toISOString().slice(11, 16),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    ms: shifted.getUTCMilliseconds(),
  };
}

/**
 * Assigns a timestamp to its handover morning date (YYYY-MM-DD).
 * Each handover covers `(previousDay 07:00:00, morningDate 07:00:00]` in the hotel's local time.
 */
export function resolveHandoverMorning(isoTimestamp: string, tzOffset: string): string {
  const wall = toHotelWallClock(isoTimestamp, tzOffset);
  const atOrBeforeCutoff =
    wall.hour < HANDOVER_CUTOFF_HOUR ||
    (wall.hour === HANDOVER_CUTOFF_HOUR &&
      wall.minute === 0 &&
      wall.second === 0 &&
      wall.ms === 0);

  return atOrBeforeCutoff ? wall.calendarDate : addCalendarDays(wall.calendarDate, 1);
}

export function shiftCutoffEpochMs(morningDate: string, tzOffset: string): number {
  return Date.parse(`${morningDate}T0${HANDOVER_CUTOFF_HOUR}:00:00${tzOffset}`);
}

export function formatReadableDate(isoDate: string): string {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  return `${DAY_NAMES[dt.getUTCDay()]} ${dt.getUTCDate()} ${MONTH_NAMES[dt.getUTCMonth()]}`;
}

export function parseEnglishWeekday(word: string): number {
  return ENGLISH_WEEKDAYS.indexOf(word.trim().toLowerCase() as (typeof ENGLISH_WEEKDAYS)[number]);
}

/**
 * Scans text for explicit calendar dates across ISO, English, Indonesian, and CJK (`M月D日`) styles.
 * Dates without an explicit year resolve to the occurrence nearest `anchorDate`.
 */
export function findCalendarDates(text: string, anchorDate: string): string[] {
  const hits: Array<{ pos: number; iso: string }> = [];
  const anchorYear = Number(anchorDate.slice(0, 4));
  const anchorMs = Date.parse(`${anchorDate}T00:00:00Z`);

  const pushDate = (pos: number, year: number | undefined, month: number, day: number) => {
    const candidateYears = year ? [year] : [anchorYear - 1, anchorYear, anchorYear + 1];
    const valid = candidateYears
      .map((y) => `${y}-${twoDigits(month)}-${twoDigits(day)}`)
      .filter(isCalendarDate)
      .sort((a, b) => Math.abs(Date.parse(a) - anchorMs) - Math.abs(Date.parse(b) - anchorMs));
    if (valid[0]) hits.push({ pos, iso: valid[0] });
  };

  const monthPattern = Object.keys(MONTH_INDEX).join("|");

  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    pushDate(m.index ?? 0, Number(m[1]), Number(m[2]), Number(m[3]));
  }

  const dmyRx = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthPattern})\\.?(?:,?\\s+(\\d{4}))?\\b`,
    "gi",
  );
  for (const m of text.matchAll(dmyRx)) {
    const month = MONTH_INDEX[m[2]!.toLowerCase()];
    if (month) pushDate(m.index ?? 0, m[3] ? Number(m[3]) : undefined, month, Number(m[1]));
  }

  const mdyRx = new RegExp(
    `\\b(${monthPattern})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!\\s*:)(?:,?\\s+(\\d{4}))?`,
    "gi",
  );
  for (const m of text.matchAll(mdyRx)) {
    const pos = m.index ?? 0;
    const month = MONTH_INDEX[m[1]!.toLowerCase()];
    const nearExisting = hits.some((h) => Math.abs(h.pos - pos) < 8);
    if (month && !nearExisting) {
      pushDate(pos, m[3] ? Number(m[3]) : undefined, month, Number(m[2]));
    }
  }

  for (const m of text.matchAll(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]/g)) {
    pushDate(m.index ?? 0, m[1] ? Number(m[1]) : undefined, Number(m[2]), Number(m[3]));
  }

  return hits.sort((a, b) => a.pos - b.pos).map((h) => h.iso);
}
