# Night-Shift Handover Service

Action-first, source-grounded **07:00 morning handover** API and React briefing interface for hotel operations, reconciling structured front-desk events (`events.json`) with multilingual free-text shift notes (`night-logs.md`).

## Local Setup

Requires **Node.js 20+** and a Google Gemini API key (`GEMINI_API_KEY`).

```bash
cp .env.example .env
# Set GEMINI_API_KEY inside .env

npm install
npm test          # 20 unit & HTTP contract tests (deterministic offline mock)
npm run typecheck # Strict TypeScript checks (server + React web)
npm run build     # Build Vite React frontend -> dist/web
npm run dev       # Start API + built UI on http://localhost:3001
```

For hot-reload frontend development alongside the API:

```bash
npm run dev:api   # API on http://localhost:3001
npm run dev:web   # Vite dev server on http://localhost:5173 (proxies /handover & /health)
```

### Live Multi-Run Gemini Evaluation

```bash
npm run test:live -- --runs=3 --verbose
```

Evaluates the live Gemini pipeline across:
- Sample mornings `2026-05-29` and `2026-05-30` (`tests/expected-handovers.ts`)
- Unseen life-safety fixture (`tests/fixtures/safety-chest-pain.json`)
- Unseen multilingual hotel (`tests/fixtures/unseen-hotel.json`)

## API Reference

### `POST /handover`

```json
{
  "hotel": { "id": "lumen-sg", "name": "Lumen Boutique Hotel", "timezone": "+08:00" },
  "events": [],
  "proseText": "",
  "morningDate": "2026-05-30"
}
```

### Live Deployment

- **Browser View**: https://night-shift-handover-xi.vercel.app
- **API Endpoint**: `POST https://night-shift-handover-xi.vercel.app/handover`
- **Health Check**: `GET https://night-shift-handover-xi.vercel.app/health`

### Sample `curl`

Deployed (production):

```bash
curl -sS https://night-shift-handover-xi.vercel.app/sample-data/sample-request.json \
  | curl -sS -X POST https://night-shift-handover-xi.vercel.app/handover \
      -H "Content-Type: application/json" \
      --data-binary @-
```

Local:

```bash
curl -sS -X POST http://localhost:3001/handover \
  -H "Content-Type: application/json" \
  --data-binary @public/sample-data/sample-request.json
```

### Response Fields

- Required contract: `morningDate`, `items` (`text`, `priority`, `state`, `refs`), `sources` (`{ [id]: { text, ... } }`), `warnings`.
- Additional briefing metadata: `nextStep`, `context`, typed `alerts` (`safety`, `contradiction`, `ambiguity`, `deadline`, `verification`, `gap`), `priorityRule`, `archivedSources`, and `meta` (`correlationId`, `model`, `visibleRecords`, `droppedAfterCutoff`).
- Non-success responses: `400` (`INVALID_JSON`), `413` (`PAYLOAD_TOO_LARGE`), `422` (`VALIDATION_ERROR`), `502`/`503` (`UPSTREAM_LLM_FAILURE`).

## Debugging Production Logs

Logs are JSONL emitted to stdout (`src/server/logger.ts`) and correlated via `X-Correlation-Id`, `hotelId`, and `morningDate` (no guest PII logged):

- `request.invalid`: rejected payload code and invalid fields
- `feed.normalized`: visible record count, records dropped after 07:00 cutoff, warning count
- `extractor.pass` / `extractor.error`: model name, latency, validation defect summary
- `record.recovered_verbatim`: open/operational record omitted by model and preserved verbatim
- `handover.item`: per-item `refs`, `priority`, `state`, `priorityRule`, and alert count
- `handover.ready` / `handover.error`: final item breakdown or upstream error reason

## Vercel Deployment

`vercel.json` builds the React SPA (`dist/web`) via Vite and routes `POST /handover` and `GET /health` to `api/index.ts` (`maxDuration: 120` under Fluid Compute). Set `GEMINI_API_KEY` in Vercel environment variables (optionally `GEMINI_MODELS=gemini-3.1-flash-lite,gemini-3.6-flash,gemini-3.5-flash-lite`).

See [ARCHITECTURE.md](ARCHITECTURE.md), [DECISIONS.md](DECISIONS.md), and [AGENTS.md](AGENTS.md) for engineering details.
