# Architecture & Expected Handovers

Authored prior to implementation to establish shift semantics, safety-first priority ordering, grounding invariants, and test baselines.

## 1. Pipeline Overview

```text
POST /handover (JSON)
  ├─ 1. Schema & Size Validation (Zod + 1 MB body limit -> 400 / 413 / 422)
  ├─ 2. Normalization & 07:00 Cutoff (src/server/ingest.ts, time.ts)
  │     • Parse structured events & line-state-machine free-text shift logs
  │     • Drop entries strictly after morningDate 07:00:00 in hotel timezone
  │     • Build shared-room cross-reference hints across formats
  ├─ 3. Structured Thread Extraction (src/server/gemini.ts, extractor.ts)
  │     • Gemini 2.5 Flash (+ Flash-Lite fallback) with native responseJsonSchema
  │     • Grounding/coverage audit + 1 targeted self-repair retry
  ├─ 4. Deterministic Reconciliation & Safety Policy (src/server/grounding.ts, engine.ts)
  │     • Safety-first Rank 0 escalation (medical/life safety before operational items)
  │     • Unconfirmed-assumption protection (prevents silent closure of unverified issues)
  │     • Stay-record auto-linking (preserves check-in context on occupancy conflicts)
  │     • Relative-date anchoring & ambiguity alerting
  │     • Verbatim source fallback if wording fails grounding audit
  └─ 5. JSON Response + React Briefing UI (src/web/App.tsx)
```

## 2. Priority Order (Safety-First)

| Rank | Priority | Policy Rule | Scope |
|---|---|---|---|
| 0 | `act` | `life_safety_medical` | Acute medical symptoms (chest pain, breathing distress, collapse, severe injury/bleeding), fire/smoke/gas, security/assault threats |
| 1 | `act` | `facility_safety_hazard` | Ongoing physical hazards (active water leak/slip hazard, electrical spark, unsecured exterior access) |
| 2 | `act` | `guest_imminently_blocked` | Guest unable to reach travel documents, room, or depart on schedule |
| 3 | `act` | `regulatory_compliance` | Open statutory/immigration reporting obligations |
| 4 | `act` | `time_critical_today` | Scheduled repairs, early-checkout refunds, or stay-billing reconciliations falling on the requested morning |
| 5 | `act` | `uncollected_payment` | Owed deposits/charges never collected (excludes waived, disputed, and unapproved fees) |
| — | `pending` | `open_followup` | Disputes, unapproved charges, OTA mismatches, prompt-injection notes needing review, desk parcels, non-acute welfare checks, open complaints |
| — | `fyi` | `closed_or_informational` / `unverified_assumption` / `minor_back_of_house` | Resolved threads, smooth overnight routine records, waived deposits, minor back-of-house notes, unconfirmed low-impact assumptions kept visible |

## 3. Baseline Expectations for Lumen Boutique Hotel

Machine-checked baselines live in `tests/expected-handovers.ts` for both **2026-05-29** (13 core threads, strictly excluding 30 May entries `evt_0014` and `evt_0019`) and **2026-05-30** (17 core threads, including Room 205 linked with `evt_0024` checkout Saturday 30 May, Room 309 ambiguous post-midnight `"tomorrow morning"`, Room 117 `"resolved"` status contradiction, Room 214 untrusted prompt-injection note, Room 230 waived deposit, and the preserved unverified wifi drop complaint).
