import { describe, expect, it } from "vitest";
import { createHandoverApp } from "../src/server/app.js";
import { GenerationError } from "../src/server/gemini.js";
import type { ThreadBatch } from "../src/server/grounding.js";

describe("POST /handover HTTP contract", () => {
  it("returns 400 on malformed JSON and 422 on invalid fields or dates", async () => {
    const app = createHandoverApp({ logWriter: () => {} });

    const malformed = await app.request("/handover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get("X-Correlation-Id")).toBeTruthy();

    const invalid = await app.request("/handover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hotel: { id: "h1", name: "Test", timezone: "UTC+8" },
        events: "not-an-array",
        proseText: "",
        morningDate: "2026-02-30",
      }),
    });
    expect(invalid.status).toBe(422);
    const body = (await invalid.json()) as { code: string; fieldErrors: unknown[] };
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.fieldErrors.length).toBeGreaterThan(0);
  });

  it("returns 200 with a feed warning on empty input without calling the LLM", async () => {
    let called = false;
    const app = createHandoverApp({
      logWriter: () => {},
      complete: async () => {
        called = true;
        return "{}";
      },
    });

    const res = await app.request("/handover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hotel: { id: "lumen-sg", name: "Lumen Boutique Hotel", timezone: "+08:00" },
        events: [],
        proseText: "",
        morningDate: "2026-05-30",
      }),
    });

    expect(res.status).toBe(200);
    expect(called).toBe(false);
    const body = (await res.json()) as { items: unknown[]; warnings: string[] };
    expect(body.items).toEqual([]);
    expect(body.warnings[0]).toContain("No input received");
  });

  it("returns 502 with structured error code when upstream model generation fails", async () => {
    const app = createHandoverApp({
      logWriter: () => {},
      models: ["gemini-2.5-flash"],
      complete: async () => {
        throw new GenerationError("Upstream unavailable", 502);
      },
    });

    const res = await app.request("/handover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hotel: { id: "lumen-sg", name: "Lumen Boutique Hotel", timezone: "+08:00" },
        events: [
          {
            id: "e1",
            timestamp: "2026-05-30T02:00:00+08:00",
            type: "incident",
            room: "101",
            guest: "Test Guest",
            description: "Fire alarm triggered.",
            status: "unresolved",
          },
        ],
        proseText: "",
        morningDate: "2026-05-30",
      }),
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as { code: string; error: string; items?: unknown };
    expect(body.code).toBe("UPSTREAM_LLM_FAILURE");
    expect(body.items).toBeUndefined();
  });

  it("logs hotel/morning/correlationId without guest PII and caches identical requests", async () => {
    const lines: string[] = [];
    let invocations = 0;

    const app = createHandoverApp({
      logWriter: (line) => lines.push(line),
      models: ["mock-gemini"],
      complete: async () => {
        invocations++;
        return JSON.stringify({
          threads: [
            {
              timeline: [{ sourceId: "e1", transition: "report" }],
              narrative: "Room 309 Jaydeep Suthkumar unpaid SGD 100 deposit.",
              nextStep: "Collect SGD 100 deposit from room 309.",
              riskEvidence: [
                { risk: "uncollected_payment", sourceId: "e1", excerpt: "SGD 100" },
              ],
              scheduleMentions: [],
              openQuestions: [],
            },
          ],
          nonOperationalIds: [],
        } satisfies ThreadBatch);
      },
    });

    const reqBody = JSON.stringify({
      hotel: { id: "lumen-sg", name: "Lumen Boutique Hotel", timezone: "+08:00" },
      events: [
        {
          id: "e1",
          timestamp: "2026-05-30T01:00:00+08:00",
          type: "deposit_issue",
          room: "309",
          guest: "Jaydeep Suthkumar",
          description: "Card declined for SGD 100 deposit.",
          status: "unresolved",
        },
      ],
      proseText: "",
      morningDate: "2026-05-30",
    });

    const first = await app.request("/handover", { method: "POST", body: reqBody });
    const second = await app.request("/handover", { method: "POST", body: reqBody });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(invocations).toBe(1);

    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed.some((l) => l.hotelId === "lumen-sg" && l.morningDate === "2026-05-30")).toBe(true);
    expect(parsed.some((l) => l.event === "cache.served")).toBe(true);
    expect(lines.join("\n")).not.toContain("Jaydeep");
  });
});
