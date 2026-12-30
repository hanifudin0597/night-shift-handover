import crypto from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { buildLogger, type LogWriter } from "./logger.js";
import { handoverRequestSchema } from "./ingest.js";
import { buildMorningHandover } from "./engine.js";
import { callGemini, GenerationError, getConfiguredModels, type ModelCompleteFn } from "./gemini.js";
import type { HandoverPayload } from "./types.js";

const PAYLOAD_LIMIT_BYTES = 1_000_000;
const MEMORY_CACHE_LIMIT = 100;
const MEMORY_CACHE_TTL_MS = 10 * 60_000;

type CachedHandover = {
  payload: HandoverPayload;
  expiresAt: number;
};

export type ServerConfig = {
  complete?: ModelCompleteFn;
  models?: string[];
  logWriter?: LogWriter;
  disableCache?: boolean;
};

export function createHandoverApp(config: ServerConfig = {}) {
  const app = new Hono();
  const completeFn = config.complete ?? callGemini;
  const responseCache = new Map<string, CachedHandover>();

  const lookupCache = (digest: string): HandoverPayload | null => {
    if (config.disableCache) return null;
    const hit = responseCache.get(digest);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      responseCache.delete(digest);
      return null;
    }
    return hit.payload;
  };

  const storeCache = (digest: string, payload: HandoverPayload) => {
    if (config.disableCache) return;
    if (responseCache.size >= MEMORY_CACHE_LIMIT) {
      const oldest = responseCache.keys().next().value;
      if (oldest) responseCache.delete(oldest);
    }
    responseCache.set(digest, { payload, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
  };

  app.get("/health", (c) =>
    c.json({
      ok: true,
      models: config.models ?? getConfiguredModels(),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    }),
  );

  app.post(
    "/handover",
    bodyLimit({
      maxSize: PAYLOAD_LIMIT_BYTES,
      onError: (c) => {
        const correlationId = crypto.randomUUID();
        c.header("X-Correlation-Id", correlationId);
        return c.json(
          {
            code: "PAYLOAD_TOO_LARGE",
            error: "Request payload exceeds the 1 MB limit.",
            correlationId,
          },
          413,
        );
      },
    }),
    async (c) => {
      const correlationId = crypto.randomUUID();
      c.header("X-Correlation-Id", correlationId);

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(await c.req.text());
      } catch {
        buildLogger({ correlationId }, config.logWriter)(
          "request.invalid",
          { code: "INVALID_JSON" },
          "warn",
        );
        return c.json(
          {
            code: "INVALID_JSON",
            error: "Request body could not be parsed as JSON.",
            correlationId,
          },
          400,
        );
      }

      const validation = handoverRequestSchema.safeParse(parsedJson);
      if (!validation.success) {
        const fieldErrors = validation.error.issues.slice(0, 20).map((issue) => ({
          field: issue.path.join(".") || "(root)",
          message: issue.message,
        }));
        buildLogger({ correlationId }, config.logWriter)(
          "request.invalid",
          { code: "VALIDATION_ERROR", fields: fieldErrors.map((f) => f.field) },
          "warn",
        );
        return c.json(
          {
            code: "VALIDATION_ERROR",
            error: "One or more handover request fields are invalid.",
            fieldErrors,
            correlationId,
          },
          422,
        );
      }

      const req = validation.data;
      const logger = buildLogger(
        { correlationId, hotelId: req.hotel.id, morningDate: req.morningDate },
        config.logWriter,
      );

      const digest = crypto.createHash("sha256").update(JSON.stringify(req)).digest("hex");
      const cached = lookupCache(digest);
      if (cached) {
        logger("cache.served", { digest: digest.slice(0, 12) });
        return c.json({
          ...cached,
          meta: { ...cached.meta, correlationId },
        });
      }

      try {
        logger("request.started", { digest: digest.slice(0, 12) });
        const modelChain = config.models ?? getConfiguredModels();
        const payload = await buildMorningHandover(req, correlationId, logger, completeFn, modelChain);
        storeCache(digest, payload);
        return c.json(payload, 200);
      } catch (err) {
        const known = err instanceof GenerationError;
        const status = known ? (err.statusCode as 502 | 503) : 500;
        logger(
          "handover.error",
          {
            code: known ? "UPSTREAM_LLM_FAILURE" : "INTERNAL_ERROR",
            reason: err instanceof Error ? err.message : String(err),
          },
          "error",
        );
        return c.json(
          {
            code: known ? "UPSTREAM_LLM_FAILURE" : "INTERNAL_ERROR",
            error:
              "Handover generation failed — do not treat this as a clear shift. Retry or inspect the raw logs.",
            correlationId,
          },
          status,
        );
      }
    },
  );

  return app;
}

export const app = createHandoverApp();
export default app;
