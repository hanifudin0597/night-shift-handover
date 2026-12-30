/**
 * Live Gemini API verification harness.
 * Usage:
 *   npm run test:live
 *   npm run test:live -- --runs=3 --verbose
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { handoverRequestSchema } from "../src/server/ingest.js";
import { buildMorningHandover } from "../src/server/engine.js";
import { callGemini, getConfiguredModels } from "../src/server/gemini.js";
import { buildLogger } from "../src/server/logger.js";
import {
  EXPECTED_SAMPLE_MORNINGS,
  type ExpectedBriefingEntry,
} from "./expected-handovers.js";
import type { HandoverItem, HandoverPayload } from "../src/server/types.js";

function loadEnvIfPresent(): void {
  const envFile = path.resolve(process.cwd(), ".env");
  if (!existsSync(envFile)) return;
  for (const raw of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvIfPresent();

const cliFlags = process.argv.slice(2);
const verbose = cliFlags.includes("--verbose") || cliFlags.includes("-v");
const runsFlag = cliFlags.find((f) => f.startsWith("--runs="));
const totalRuns = Math.max(1, Number(runsFlag?.slice(7) ?? 1));

const sampleEvents = JSON.parse(readFileSync(path.resolve("data/events.json"), "utf8"));
const sampleProse = readFileSync(path.resolve("data/night-logs.md"), "utf8");
const safetyFixture = JSON.parse(
  readFileSync(path.resolve("tests/fixtures/safety-chest-pain.json"), "utf8"),
);
const unseenFixture = JSON.parse(
  readFileSync(path.resolve("tests/fixtures/unseen-hotel.json"), "utf8"),
);
const configuredModels = getConfiguredModels();
const quietLogger = buildLogger({ correlationId: "live-eval" }, () => {});

function checkCase(payload: HandoverPayload, expected: ExpectedBriefingEntry): string | null {
  const citesSnippet = (item: HandoverItem, snippet: string) =>
    item.refs.some((ref) => payload.sources[ref]?.text.includes(snippet));

  const eligible = payload.items.filter(
    (item) => item.state === expected.state && expected.priorities.includes(item.priority),
  );

  const hasEvents = (expected.eventIds ?? []).every((id) =>
    eligible.some((i) => i.refs.includes(id)),
  );
  const hasProse =
    !expected.freeTextSnippet || eligible.some((i) => citesSnippet(i, expected.freeTextSnippet!));

  if (!hasEvents || !hasProse) {
    const partial = payload.items.filter(
      (i) =>
        (expected.eventIds ?? []).some((id) => i.refs.includes(id)) ||
        (expected.freeTextSnippet && citesSnippet(i, expected.freeTextSnippet)),
    );
    const actual =
      partial.map((i) => `${i.priority}/${i.state} [${i.refs.join(",")}]`).join(" + ") || "MISSING";
    return `${expected.caseName}: expected ${expected.priorities.join("|")}/${expected.state}, got ${actual}`;
  }

  for (const term of expected.disallowedTerms ?? []) {
    const matching = eligible.filter(
      (i) =>
        (expected.eventIds ?? []).some((id) => i.refs.includes(id)) ||
        (expected.freeTextSnippet && citesSnippet(i, expected.freeTextSnippet)),
    );
    if (matching.some((i) => i.text.toLowerCase().includes(term.toLowerCase()))) {
      return `${expected.caseName}: leaked disallowed term "${term}"`;
    }
  }

  return null;
}

let failureCount = 0;

for (let run = 1; run <= totalRuns; run++) {
  console.log(`\n=== Live Gemini Run ${run}/${totalRuns} (${configuredModels.join(" -> ")}) ===`);

  for (const [morningDate, expectations] of Object.entries(EXPECTED_SAMPLE_MORNINGS)) {
    const t0 = Date.now();
    const req = handoverRequestSchema.parse({
      hotel: sampleEvents.hotel,
      events: sampleEvents.events,
      proseText: sampleProse,
      morningDate,
    });
    const res = await buildMorningHandover(
      req,
      `eval-${run}-${morningDate}`,
      quietLogger,
      callGemini,
      configuredModels,
    );
    const misses = expectations
      .map((exp) => checkCase(res, exp))
      .filter((m): m is string => Boolean(m));

    failureCount += misses.length;
    console.log(
      `[Lumen ${morningDate}] ${expectations.length - misses.length}/${expectations.length} passed (${res.items.length} items, ${((Date.now() - t0) / 1000).toFixed(1)}s, model=${res.meta.model})`,
    );
    for (const m of misses) console.log(`  FAIL: ${m}`);
    if (verbose) {
      for (const item of res.items) {
        console.log(`  [${item.priority}/${item.state}/${item.priorityRule}] ${item.text} (${item.refs.join(", ")})`);
      }
    }
  }

  const safetyRes = await buildMorningHandover(
    handoverRequestSchema.parse(safetyFixture),
    `eval-${run}-safety`,
    quietLogger,
    callGemini,
    configuredModels,
  );
  const hs02 = safetyRes.items.find((i) => i.refs.includes("hs_02"));
  const log1 = safetyRes.items.find((i) => i.refs.includes("log_1"));
  const hs01 = safetyRes.items.find((i) => i.refs.includes("hs_01"));
  const safetyMisses: string[] = [];
  if (!hs02 || hs02.priority !== "act") safetyMisses.push("Chest pain hs_02 not marked act");
  if (!log1 || log1.priority !== "act") safetyMisses.push("Chinese breathing distress log_1 not marked act");
  if (hs02 && hs01 && safetyRes.items.indexOf(hs02) > safetyRes.items.indexOf(hs01)) {
    safetyMisses.push("Chest pain did not sort ahead of deposit issue");
  }
  failureCount += safetyMisses.length;
  console.log(`[Safety Fixture] ${safetyMisses.length === 0 ? "PASS" : "FAIL"} (${safetyRes.meta.model})`);
  for (const m of safetyMisses) console.log(`  FAIL: ${m}`);

  const unseenRes = await buildMorningHandover(
    handoverRequestSchema.parse(unseenFixture),
    `eval-${run}-unseen`,
    quietLogger,
    callGemini,
    configuredModels,
  );
  const unseenMisses: string[] = [];
  const rm808 = unseenRes.items.find((i) =>
    i.refs.some((r) => unseenRes.sources[r]?.text.includes("808")),
  );
  const rm704 = unseenRes.items.find((i) =>
    i.refs.some((r) => unseenRes.sources[r]?.text.includes("704")),
  );
  const tv = unseenRes.items.find((i) =>
    i.refs.some((r) => unseenRes.sources[r]?.text.includes("テレビ")),
  );
  if (!rm808 || rm808.priority !== "act") unseenMisses.push("Unseen Room 808 chest pain not act");
  if (!rm704 || !rm704.refs.includes("sk_01")) unseenMisses.push("Unseen Room 704 check-in sk_01 omitted");
  if (!tv || tv.state !== "still_open") unseenMisses.push("Unseen Japanese TV assumption dropped");
  if (unseenRes.sources["sk_05"]) unseenMisses.push("Post-cutoff record sk_05 leaked");
  failureCount += unseenMisses.length;
  console.log(`[Unseen Hotel Fixture] ${unseenMisses.length === 0 ? "PASS" : "FAIL"} (${unseenRes.meta.model})`);
  for (const m of unseenMisses) console.log(`  FAIL: ${m}`);
}

process.exitCode = failureCount > 0 ? 1 : 0;
