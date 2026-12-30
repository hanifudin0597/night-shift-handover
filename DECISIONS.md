# Design & Tradeoff Decisions

## 1. Scope Built vs. Deferred

**Built**
- **Specification & baselines first** (`ARCHITECTURE.md`, `tests/expected-handovers.ts`, `tests/fixtures/`): Defined expected outcomes for 29 May, 30 May, an unseen medical-safety fixture (chest pain + Chinese breathing distress), and an unseen multilingual hotel before writing application code.
- **Ingestion & shift boundary** (`src/server/ingest.ts`, `src/server/time.ts`): Strict Zod validation (`400`/`413`/`422`), explicit local-wall-clock `07:00:00` cutoff applied *before* model extraction, line-by-line state-machine parser for free-text logs, room cross-reference hints, missing-shift warnings, and duplicate-ID preservation.
- **Hybrid extraction & policy engine** (`src/server/gemini.ts`, `src/server/extractor.ts`, `src/server/grounding.ts`, `src/server/engine.ts`): Native Google Gemini `responseJsonSchema` extraction (`gemini-3.1-flash-lite` primary with `gemini-3.6-flash` and `gemini-3.5-flash-lite` fallback chain, bounded `thinkingLevel: "low"`, `maxOutputTokens: 32768`) backed by deterministic reconciliation, safety-first priority ranking, typed operational alerts (`safety`, `contradiction`, `ambiguity`, `deadline`, `verification`, `gap`), grounding audits, and verbatim fallback.
- **Morning briefing browser view** (`src/web/`): React 19 + TypeScript + Vite SPA calling the same `POST /handover` endpoint, with date pills + calendar input, KPI strip, inline expandable verbatim evidence rendered safely as React text nodes (XSS-safe), loading/error/retry states, archived-entry disclosure, and a custom JSON/prose test panel.
- **Production observability** (`src/server/logger.ts`): Single-line JSON diagnostics tied to `correlationId` (`X-Correlation-Id`), `hotelId`, and `morningDate`, deliberately excluding guest PII.

**Deferred Intentionally**
- **Auth, persistence, and workflow editing**: Excluded to stay focused within the 2-hour build window on handover accuracy, safety reliability, and source traceability.
- **Second LLM critic call**: Adds latency and failure modes inside serverless execution limits; deterministic policy guardrails plus inline verbatim evidence offer stronger guarantees with lower latency.
- **External distributed cache**: Used a bounded in-memory TTL cache (10 min / 100 keys) for warm serverless reuse instead of adding Redis/KV setup overhead.

## 2. Multi-Night Reconciliation Strategy

Because front-desk logs lack thread IDs and `status` reflects only the time of writing:
1. Entries strictly after `morningDate 07:00:00` in the hotel's UTC offset are excluded prior to extraction so later records (such as `evt_0014` or `evt_0019` on 30 May) cannot bleed backward into 29 May.
2. `buildRoomThreadHints` extracts rooms shared across 2+ visible records (both structured fields and multilingual text) and passes that cross-reference alongside chronological entries to Gemini.
3. `reconcileThread` replays each thread chronologically:
   - Only an explicit `confirmed_closed` record without an open structured status (`unresolved`/`pending`) closes a thread.
   - `expressesUnconfirmedAssumption` blocks premature closure when text relies on assumptions (`"assume it sorted itself out"`, `"line cut off"`, multilingual equivalents), keeping such entries visible as `still_open`.
   - `findOmittedCheckInContext` ensures an earlier `check_in` record for a room with an occupancy/billing discrepancy is validated during extraction and deterministically attached if still omitted, preserving stay checkout dates and deposit history.
   - `isUnconfirmedAcuteSafetyRecord` prevents acute medical/safety records without verified emergency clearance from being closed out.

## 3. Grounding, Safety-First Guarantees & Limits

- **Safety-first ranking**: `life_safety_medical` sits at **Rank 0** inside `act`, backed by both the Gemini risk schema and a deterministic multilingual safety guardrail (`evaluateDeterministicRisk`) so red-flag events such as chest pain, breathing distress, fire, or gas leaks are always surfaced first even under model variance.
- **Anti-hallucination verification**: `auditGrounding` checks numeric tokens and mid-sentence proper nouns in `narrative`, `nextStep`, and `openQuestions` against cited records; `excerptMatchesSource` verifies every risk and schedule excerpt verbatim. Any defect triggers one targeted repair pass; if wording still fails audit, `reconcileThread` emits verbatim source quotes with a `verification` alert.
- **Anchored relative dates**: `resolveMentionDates` resolves date phrases strictly from the originating record's shift. Overnight/post-midnight `"tomorrow"` phrases emit an explicit `ambiguity` alert listing both candidate dates rather than silently shifting to `morningDate`.
- **Untrusted input & failure semantics**: Embedded prompt-injection instructions are surfaced for review while open records and operational prose remain protected from suppression; upstream LLM errors return HTTP `502`/`503` with `code: "UPSTREAM_LLM_FAILURE"`, never an empty success payload.

**Known Limits on Unseen Data**
- Grounding audits verify numbers, proper nouns, and verbatim excerpts, but cannot detect a fluent mistranslation composed purely of ordinary lowercase English words; inline original-language evidence remains the operator's verification backstop.
- Multilingual lexical guardrails currently cover English, Chinese, Japanese, and Indonesian/Malay; other languages rely on Gemini's native multilingual understanding.
- Hour-limit calculations (`detectElapsedDeadlines`) recognize English hour-deadline phrases; prose date headings support ISO, English, Indonesian, and CJK `M月D日` formats (unrecognized headings are preserved as undated with a feed warning).

## 4. AI Workflow & One Verified Defect

- **Where AI accelerated delivery**: Structuring the deterministic policy boundaries alongside Gemini JSON Schema definitions, generating multilingual unseen test fixtures, and scaffolding the React briefing interface.
- **Defect caught by automated verification**:
  - **Check 1 (Offline unit suite)**: Verified `extractReferencedRooms` in `src/server/ingest.ts` via `npm test`. 15 tests threw `TypeError: String.prototype.matchAll called with a non-global RegExp argument` because the leading room-prefix regex omitted `/g`. Fixed by adding `/g` and re-verified (`20/20 passed`).
  - **Check 2 (Live multi-run benchmark)**: Ran `npm run test:live -- --runs=3 -v` against the live Gemini API. Initial runs exposed two real issues: (a) `gemini-3.1-flash-lite` truncated on 30 May at `maxOutputTokens: 12288` while `gemini-4-hydrogen` exceeded 45s latency, and (b) `gemini-3.1-flash-lite` merged `check_in_issue` + `deposit_issue` for Room 309 and marked Room 117's held parcel as `fyi` due to its `status: "resolved"`. Fixed by raising `maxOutputTokens` to `32768`, switching the chain to `gemini-3.1-flash-lite -> gemini-3.6-flash -> gemini-3.5-flash-lite`, adding a general `hasUnfinishedDeskHandover` check, and enforcing separate threads for `check_in_issue` vs `deposit_issue`. Re-running `npm run test:live -- --runs=3 -v` achieved **3/3 perfect runs** (29 May `13/13`, 30 May `17/17`, Unseen Safety Chest-Pain `PASS`, Unseen Multilingual Hotel `PASS`).

## 5. Planned Next Steps (Hours 3–6)

1. Run multi-iteration live consistency benchmarks (`npm run test:live -- --runs=5`) across a larger multilingual synthetic hotel suite (Thai, Spanish, Vietnamese, back-to-back room turnovers).
2. Add Redis/KV caching keyed by `(hotelId, inputDigest, promptVersion)` plus per-hotel API authentication and rate limiting.
3. Add a manager feedback control in the UI (`Report inaccuracy`) that captures `correlationId` and `refs` into a regression test queue.
4. Connect failed/empty 07:00 runs to webhook alerting so silent feed outages page operations automatically.

## 6. Key Surprise During Engineering

Archiving routine single-shift records from prior nights interacts dangerously with stochastic LLM outputs in two subtle ways: mislabeling an unconfirmed prose complaint (like a dropped wifi call) as closed deletes it outright, and forgetting to cite an earlier `check_in` record on an occupancy discrepancy silently hides the room's checkout date. Enforcing assumption protection and stay-record auto-linking deterministically in code closed both reliability gaps across runs without adding another LLM round-trip.
