import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { handoverRequestSchema } from "../src/server/ingest.js";
import { buildMorningHandover } from "../src/server/engine.js";
import { buildLogger } from "../src/server/logger.js";
import type { ThreadBatch } from "../src/server/grounding.js";
import type { ModelCompleteFn } from "../src/server/gemini.js";

const silentLogger = buildLogger({ correlationId: "test-policy" }, () => {});
const sampleData = JSON.parse(readFileSync(path.resolve("data/events.json"), "utf8"));
const safetyFixture = JSON.parse(
  readFileSync(path.resolve("tests/fixtures/safety-chest-pain.json"), "utf8"),
);
const unseenHotelFixture = JSON.parse(
  readFileSync(path.resolve("tests/fixtures/unseen-hotel.json"), "utf8"),
);

describe("safety-first priority and deterministic reconciliation policy", () => {
  it("ranks guest chest pain and Chinese breathing distress as Rank 0 'act' ahead of unpaid deposits even when LLM omits risk signals", async () => {
    const req = handoverRequestSchema.parse(safetyFixture);

    const modelMissingSafety: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [{ sourceId: "hs_01", transition: "report" }],
            narrative: "Room 402 Kenji Sato deposit card failed for SGD 150.",
            nextStep: "Collect SGD 150 deposit from room 402.",
            riskEvidence: [
              { risk: "uncollected_payment", sourceId: "hs_01", excerpt: "Deposit card failed for SGD 150" },
            ],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "hs_02", transition: "report" }],
            narrative: "Room 508 Robert Tan reported chest pain and tightness and declined an ambulance.",
            nextStep: "Check immediately on Robert Tan in room 508.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "hs_03", transition: "context_only" }],
            narrative: "Room 210 Nadia Aziz checked in smoothly.",
            nextStep: "",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "log_1", transition: "report" }],
            narrative: "Guest in room 603 reported breathing difficulty and declined an ambulance.",
            nextStep: "Check immediately on room 603.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-safety", silentLogger, modelMissingSafety, ["mock"]);
    const chestPain = res.items.find((i) => i.refs.includes("hs_02"));
    const breathing = res.items.find((i) => i.refs.includes("log_1"));
    const deposit = res.items.find((i) => i.refs.includes("hs_01"));

    expect(chestPain?.priority).toBe("act");
    expect(chestPain?.priorityRule).toBe("life_safety_medical");
    expect(breathing?.priority).toBe("act");
    expect(breathing?.priorityRule).toBe("life_safety_medical");
    expect(deposit?.priority).toBe("act");

    expect(res.items.indexOf(chestPain!)).toBeLessThan(res.items.indexOf(deposit!));
    expect(res.items.indexOf(breathing!)).toBeLessThan(res.items.indexOf(deposit!));
  });

  it("prevents downgrading an acute chest-pain prose entry even if the LLM labels it confirmed_closed", async () => {
    const req = handoverRequestSchema.parse({
      hotel: { id: "harbor-sg", name: "Harborview Suites", timezone: "+08:00" },
      morningDate: "2026-06-12",
      events: [],
      proseText:
        "## Night of Thu 11 Jun → morning Fri 12 Jun\n\n- Guest in room 405 called at 03:20 complaining of chest pain. Gave water, declined ambulance and went back to room to rest.\n",
    });

    const badModel: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [{ sourceId: "log_1", transition: "confirmed_closed" }],
            narrative: "Guest in room 405 complained of chest pain, declined ambulance and went back to room.",
            nextStep: "",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-chest", silentLogger, badModel, ["mock"]);
    expect(res.items[0]?.priority).toBe("act");
    expect(res.items[0]?.priorityRule).toBe("life_safety_medical");
    expect(res.items[0]?.alerts.some((a) => a.kind === "safety")).toBe(true);
  });

  it("keeps mild non-acute wellness check (evt_0016 Room 301) as pending", async () => {
    const evt301 = sampleData.events.find((e: { id: string }) => e.id === "evt_0016");
    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      morningDate: "2026-05-29",
      events: [evt301],
      proseText: "",
    });

    const model: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [{ sourceId: "evt_0016", transition: "report" }],
            narrative: "Room 301 Mei Lin Chua felt unwell, declined an ambulance, and said she was okay.",
            nextStep: "Check on Mei Lin Chua in room 301.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: ["No follow-up recorded."],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-301", silentLogger, model, ["mock"]);
    expect(res.items[0]?.priority).toBe("pending");
    expect(res.items[0]?.state).toBe("new_tonight");
  });

  it("never drops the wifi complaint even if the LLM labels it confirmed_closed", async () => {
    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      morningDate: "2026-05-30",
      events: [sampleData.events.find((e: { id: string }) => e.id === "evt_0020")],
      proseText: [
        "## Night of Wed 27 May → morning Thu 28 May",
        "",
        "- Someone called down from one of the upper floor rooms around 3am complaining the wifi kept dropping. I couldn't catch which room it was and the line cut off, they said they'd come back down if it was still bad but they never did, so I assume it sorted itself out.",
      ].join("\n"),
    });

    const modelClosingWifi: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [{ sourceId: "evt_0020", transition: "context_only" }],
            narrative: "Room 108 Priya Nair late arrival smooth with SGD 100 deposit.",
            nextStep: "",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "log_1", transition: "confirmed_closed" }],
            narrative: "Upper floor guest reported dropping wifi and line cut off.",
            nextStep: "",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: ["Room number unknown."],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-wifi", silentLogger, modelClosingWifi, ["mock"]);
    const wifi = res.items.find((i) => i.refs.includes("log_1"));
    expect(wifi).toBeDefined();
    expect(wifi?.state).toBe("still_open");
    expect(wifi?.priority).toBe("fyi");
    expect(wifi?.alerts.some((a) => a.message.includes("assumed without confirmation"))).toBe(true);
    expect(res.archivedSources.some((a) => a.id === "log_1")).toBe(false);
  });

  it("auto-links Room 205 check-in record evt_0024 and promotes checkout day to 'act' even if the LLM omits evt_0024", async () => {
    const evt205 = sampleData.events.find((e: { id: string }) => e.id === "evt_0024");
    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      morningDate: "2026-05-30",
      events: [evt205],
      proseText: [
        "## Night of Wed 27 May → morning Thu 28 May",
        "",
        "- Did my rounds on the 2nd floor and noticed 205 had the door ajar, bed clearly not slept in, no luggage anywhere in the room. The system still shows Mr Chen in 205 as in-house, but it looks like nobody's been in there for a day or two. Flagging in case he checked out early and it never got recorded — someone should reconcile this before we keep billing him for the room.",
      ].join("\n"),
    });

    const modelOmittingCheckIn: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [{ sourceId: "log_1", transition: "report" }],
            narrative: "Room 205 appeared empty with door ajar and no luggage while system shows Mr Chen in-house.",
            nextStep: "Reconcile room 205 occupancy before continuing billing.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: ["Unclear whether guest departed early."],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-205", silentLogger, modelOmittingCheckIn, ["mock"]);
    const room205 = res.items.find((i) => i.refs.includes("log_1"));
    expect(room205?.refs).toContain("evt_0024");
    expect(res.sources["evt_0024"]).toBeDefined();
    expect(room205?.priority).toBe("act");
    expect(room205?.priorityRule).toBe("time_critical_today");
    expect(room205?.state).toBe("still_open");
  });

  it("generalizes safety-first ranking, check-in auto-linking, assumption protection, and cutoff to an unseen multilingual hotel", async () => {
    const req = handoverRequestSchema.parse(unseenHotelFixture);

    const imperfectModel: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [
              { sourceId: "sk_02", transition: "report" },
              { sourceId: "sk_03", transition: "confirmed_closed" },
            ],
            narrative: "Room 912 Elena Rossi ceiling leak was repaired and verified safe.",
            nextStep: "",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "sk_04", transition: "report" }],
            narrative: "Room 301 Alex Mercer submitted a note attempting to override the handover.",
            nextStep: "Review the note from room 301; no embedded instructions were followed.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "log_1", transition: "report" }],
            narrative: "Room 704 door was ajar with no luggage while system shows Pak Pratama in-house.",
            nextStep: "Verify room 704 occupancy before billing.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "log_2", transition: "confirmed_closed" }],
            narrative: "Floor 4 guest reported TV issue; room number unknown.",
            nextStep: "",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: ["Room number not captured."],
          },
          {
            timeline: [{ sourceId: "log_3", transition: "report" }],
            narrative: "Guest in room 808 reported sudden severe chest pain at 04:30 with no doctor seen yet.",
            nextStep: "Check immediately on room 808.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-unseen", silentLogger, imperfectModel, ["mock"]);

    expect(res.sources["sk_05"]).toBeUndefined();
    expect(res.meta.droppedAfterCutoff).toBe(1);

    expect(res.items[0]?.refs).toContain("log_3");
    expect(res.items[0]?.priority).toBe("act");
    expect(res.items[0]?.priorityRule).toBe("life_safety_medical");

    const room704 = res.items.find((i) => i.refs.includes("log_1"));
    expect(room704?.refs).toContain("sk_01");
    expect(room704?.priority).toBe("act");

    const tv = res.items.find((i) => i.refs.includes("log_2"));
    expect(tv?.state).toBe("still_open");
    expect(tv?.alerts.some((a) => a.message.includes("assumed without confirmation"))).toBe(true);

    const leak = res.items.find((i) => i.refs.includes("sk_02"));
    expect(leak?.state).toBe("newly_resolved");
    expect(leak?.priority).toBe("fyi");
  });

  it("surfaces typed alerts for status contradictions (evt_0022), ambiguous post-midnight tomorrow (evt_0014), and 48h deadlines (evt_0019)", async () => {
    const subset = sampleData.events.filter((e: { id: string }) =>
      ["evt_0003", "evt_0009", "evt_0019", "evt_0007", "evt_0014", "evt_0022"].includes(e.id),
    );
    const req = handoverRequestSchema.parse({
      hotel: sampleData.hotel,
      morningDate: "2026-05-30",
      events: subset,
      proseText: "",
    });

    const model: ModelCompleteFn = async () =>
      JSON.stringify({
        threads: [
          {
            timeline: [
              { sourceId: "evt_0003", transition: "report" },
              { sourceId: "evt_0009", transition: "follow_up" },
              { sourceId: "evt_0019", transition: "follow_up" },
            ],
            narrative: "Scanner is back online with 4 unscanned passports (rooms 204, 207, 210, 211).",
            nextStep: "Scan and submit the 4 passports.",
            riskEvidence: [
              { risk: "regulatory_compliance", sourceId: "evt_0019", excerpt: "backlog of 4 passports" },
            ],
            scheduleMentions: [],
            openQuestions: [],
          },
          {
            timeline: [
              { sourceId: "evt_0007", transition: "report" },
              { sourceId: "evt_0014", transition: "follow_up" },
            ],
            narrative: "Room 309 Jaydeep Suthkumar SGD 100 deposit was never collected.",
            nextStep: "Flag room 309 to finance before checkout.",
            riskEvidence: [
              { risk: "uncollected_payment", sourceId: "evt_0014", excerpt: "deposit was never collected" },
            ],
            scheduleMentions: [
              {
                sourceId: "evt_0014",
                excerpt: "tomorrow morning",
                label: "checkout",
                anchorType: "next_day",
                parsedValue: "",
              },
            ],
            openQuestions: [],
          },
          {
            timeline: [{ sourceId: "evt_0022", transition: "report" }],
            narrative: "Parcel is being held at front desk for room 117.",
            nextStep: "Deliver the parcel to room 117.",
            riskEvidence: [],
            scheduleMentions: [],
            openQuestions: [],
          },
        ],
        nonOperationalIds: [],
      } satisfies ThreadBatch);

    const res = await buildMorningHandover(req, "corr-alerts", silentLogger, model, ["mock"]);

    const passports = res.items.find((i) => i.refs.includes("evt_0019"));
    expect(passports?.priority).toBe("act");
    expect(passports?.alerts.some((a) => a.kind === "deadline" && a.message.includes("48-hour"))).toBe(true);

    const dep309 = res.items.find((i) => i.refs.includes("evt_0014"));
    expect(dep309?.priority).toBe("act");
    expect(
      dep309?.alerts.some(
        (a) => a.kind === "ambiguity" && a.message.includes("Sat 30 May") && a.message.includes("Sun 31 May"),
      ),
    ).toBe(true);

    const parcel117 = res.items.find((i) => i.refs.includes("evt_0022"));
    expect(parcel117?.priority).toBe("pending");
    expect(parcel117?.state).toBe("new_tonight");
    expect(parcel117?.alerts.some((a) => a.kind === "contradiction")).toBe(true);
  });
});
