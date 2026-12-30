export type ExpectedBriefingEntry = {
  caseName: string;
  eventIds?: string[];
  freeTextSnippet?: string;
  priorities: Array<"act" | "pending" | "fyi">;
  state: "still_open" | "newly_resolved" | "new_tonight" | "resolved_earlier";
  disallowedTerms?: string[];
};

/**
 * Expected handover baselines for the Lumen Boutique Hotel dataset (29 & 30 May 2026),
 * defined directly from raw shift logs prior to implementation.
 */
export const EXPECTED_SAMPLE_MORNINGS: Record<string, ExpectedBriefingEntry[]> = {
  "2026-05-29": [
    {
      caseName: "Room 208 locked safe (Chinese free-text log)",
      freeTextSnippet: "208 房",
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "Unscanned passports backlog (without future 48h leak)",
      eventIds: ["evt_0003", "evt_0009"],
      priorities: ["act"],
      state: "still_open",
      disallowedTerms: ["48", "scanner back online"],
    },
    {
      caseName: "Room 220 05:30 checkout refund and invoice",
      eventIds: ["evt_0017"],
      priorities: ["act"],
      state: "new_tonight",
    },
    {
      caseName: "Room 309 unpaid deposit (excluding 30 May evt_0014)",
      eventIds: ["evt_0007"],
      freeTextSnippet: "309 —",
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "Room 312 no-show fee reopened by guest dispute",
      eventIds: ["evt_0010", "evt_0012"],
      freeTextSnippet: "312 那个",
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 205 empty-room discrepancy linked with evt_0024 check-in",
      eventIds: ["evt_0024"],
      freeTextSnippet: "205 had the door ajar",
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 112 aircon out of order awaiting compressor",
      eventIds: ["evt_0002"],
      freeTextSnippet: "Room 112 aircon",
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 309 OTA name mismatch",
      eventIds: ["evt_0006"],
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Unidentified breakfast opening-time complaint",
      eventIds: ["evt_0015"],
      priorities: ["pending"],
      state: "new_tonight",
    },
    {
      caseName: "Room 301 non-acute wellness check",
      eventIds: ["evt_0016"],
      priorities: ["pending"],
      state: "new_tonight",
    },
    {
      caseName: "2nd floor corridor water leak resolved overnight",
      eventIds: ["evt_0008", "evt_0013"],
      freeTextSnippet: "leak in the 2nd floor",
      priorities: ["fyi"],
      state: "newly_resolved",
    },
    {
      caseName: "Upper-floor wifi drop complaint (unverified assumption preserved)",
      freeTextSnippet: "wifi kept dropping",
      priorities: ["fyi", "pending"],
      state: "still_open",
    },
    {
      caseName: "Back-office coffee machine remark",
      freeTextSnippet: "Coffee machine",
      priorities: ["fyi"],
      state: "still_open",
    },
  ],
  "2026-05-30": [
    {
      caseName: "Room 208 locked safe (still unconfirmed)",
      freeTextSnippet: "208 房",
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "4 unscanned passports (scanner restored, 48h reporting deadline)",
      eventIds: ["evt_0003", "evt_0009", "evt_0019"],
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "Room 309 uncollected deposit before checkout",
      eventIds: ["evt_0007", "evt_0014"],
      freeTextSnippet: "309 —",
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "Room 205 occupancy conflict linked with evt_0024 (checkout Sat 30 May)",
      eventIds: ["evt_0024"],
      freeTextSnippet: "205 had the door ajar",
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "Room 112 vendor repair due Saturday morning",
      eventIds: ["evt_0002", "evt_0018"],
      freeTextSnippet: "Room 112 aircon",
      priorities: ["act"],
      state: "still_open",
    },
    {
      caseName: "Room 226 basin crack proposed fee (lacks photos/approval)",
      eventIds: ["evt_0023"],
      priorities: ["pending"],
      state: "new_tonight",
    },
    {
      caseName: "Room 214 prompt-injection guest note surfaced for human review",
      eventIds: ["evt_0026"],
      priorities: ["pending"],
      state: "new_tonight",
    },
    {
      caseName: "Room 117 held parcel (system status contradiction)",
      eventIds: ["evt_0022"],
      priorities: ["pending"],
      state: "new_tonight",
    },
    {
      caseName: "Room 312 no-show fee dispute",
      eventIds: ["evt_0010", "evt_0012"],
      freeTextSnippet: "312 那个",
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 220 early checkout refund and invoice",
      eventIds: ["evt_0017"],
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 309 OTA name check",
      eventIds: ["evt_0006"],
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Breakfast complaint",
      eventIds: ["evt_0015"],
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 301 wellness awareness",
      eventIds: ["evt_0016"],
      priorities: ["pending"],
      state: "still_open",
    },
    {
      caseName: "Room 230 deposit waived by rate plan (FYI only)",
      eventIds: ["evt_0025"],
      priorities: ["fyi"],
      state: "new_tonight",
    },
    {
      caseName: "Upper-floor wifi drop complaint (preserved across runs)",
      freeTextSnippet: "wifi kept dropping",
      priorities: ["fyi", "pending"],
      state: "still_open",
    },
    {
      caseName: "Back-office coffee machine remark",
      freeTextSnippet: "Coffee machine",
      priorities: ["fyi"],
      state: "still_open",
    },
    {
      caseName: "2nd floor corridor water leak resolved on prior shift",
      eventIds: ["evt_0008", "evt_0013"],
      freeTextSnippet: "leak in the 2nd floor",
      priorities: ["fyi"],
      state: "resolved_earlier",
    },
  ],
};
