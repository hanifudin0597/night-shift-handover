import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRoomThreadHints,
  handoverRequestSchema,
  normalizeFeed,
  parseFreeTextShifts,
} from "../src/server/ingest.js";
import { resolveHandoverMorning } from "../src/server/time.js";

const sampleData = JSON.parse(readFileSync(path.resolve("data/events.json"), "utf8"));
const sampleProse = readFileSync(path.resolve("data/night-logs.md"), "utf8");

describe("feed ingestion and 07:00 shift window", () => {
  it("keeps 07:00:00 inside the ending shift and assigns 07:00:01 to the next morning", () => {
    expect(resolveHandoverMorning("2026-05-29T07:00:00+08:00", "+08:00")).toBe("2026-05-29");
    expect(resolveHandoverMorning("2026-05-29T07:00:01+08:00", "+08:00")).toBe("2026-05-30");
    // UTC 23:00 on 28 May corresponds to 07:00:00 +08:00 on 29 May
    expect(resolveHandoverMorning("2026-05-28T23:00:00Z", "+08:00")).toBe("2026-05-29");
    expect(resolveHandoverMorning("2026-05-28T23:00:01Z", "+08:00")).toBe("2026-05-30");
  });

  it("drops every 30 May record (including out-of-order evt_0014 and evt_0019) before 29 May extraction", () => {
    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      events: sampleData.events,
      proseText: sampleProse,
      morningDate: "2026-05-29",
    });

    const normalized = normalizeFeed(req);
    const ids = new Set(normalized.visibleRecords.map((r) => r.id));

    expect(ids.has("evt_0013")).toBe(true);
    expect(ids.has("evt_0017")).toBe(true);
    expect(ids.has("evt_0024")).toBe(true);
    expect(ids.has("evt_0014")).toBe(false);
    expect(ids.has("evt_0018")).toBe(false);
    expect(ids.has("evt_0019")).toBe(false);
    expect(ids.has("evt_0026")).toBe(false);
    expect(normalized.droppedAfterCutoff).toBe(9);
  });

  it("parses multilingual free-text shifts verbatim and builds cross-room thread hints", () => {
    const { records, undatedSections } = parseFreeTextShifts(sampleProse, "2026-05-30", "+08:00");
    expect(undatedSections).toHaveLength(0);
    expect(records.every((r) => r.handoverMorning === "2026-05-28")).toBe(true);

    const wifiNote = records.find((r) => r.text.includes("wifi kept dropping"));
    expect(wifiNote?.operationalProse).toBe(true);

    const room205Note = records.find((r) => r.text.includes("205 had the door ajar"));
    expect(room205Note?.referencedRooms).toContain("205");

    const coffeeNote = records.find((r) => r.text.includes("Coffee machine"));
    expect(coffeeNote?.operationalProse).toBe(true);

    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      events: sampleData.events,
      proseText: sampleProse,
      morningDate: "2026-05-30",
    });
    const hints = buildRoomThreadHints(normalizeFeed(req).visibleRecords);
    expect(hints["205"]).toContain("evt_0024");
    expect(hints["205"]?.length).toBeGreaterThanOrEqual(2);
    expect(hints["309"]).toEqual(expect.arrayContaining(["evt_0006", "evt_0007", "evt_0014"]));
    expect(hints["312"]).toEqual(expect.arrayContaining(["evt_0010", "evt_0012"]));
  });

  it("surfaces warnings for duplicate IDs and missing intermediate shift feeds", () => {
    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      events: [
        sampleData.events[0],
        { ...sampleData.events[0], description: "Second entry with colliding ID" },
        sampleData.events[17],
      ],
      proseText: "",
      morningDate: "2026-05-30",
    });
    const normalized = normalizeFeed(req);
    expect(normalized.visibleRecords.some((r) => r.id === "evt_0001#2")).toBe(true);
    expect(normalized.warnings.some((w) => w.includes("Duplicate entry ID"))).toBe(true);
    expect(normalized.warnings.some((w) => w.includes("Missing shift feed"))).toBe(true);
  });

  it("rejects impossible calendar dates and timestamps missing timezone offsets", () => {
    expect(
      handoverRequestSchema.safeParse({
        hotel: { id: "h1", name: "Test", timezone: "+08:00" },
        events: [],
        proseText: "",
        morningDate: "2026-02-30",
      }).success,
    ).toBe(false);

    expect(
      handoverRequestSchema.safeParse({
        hotel: { id: "h1", name: "Test", timezone: "+08:00" },
        events: [{ id: "e1", timestamp: "2026-05-29T01:00:00", type: "note", description: "No offset" }],
        proseText: "",
        morningDate: "2026-05-29",
      }).success,
    ).toBe(false);
  });
});
