export class GenerationError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = "GenerationError";
    this.statusCode = statusCode;
  }
}

export type ChatMessage = {
  role: "user" | "model";
  text: string;
};

export type ModelCompleteFn = (params: {
  systemInstruction: string;
  messages: ChatMessage[];
  model: string;
  responseJsonSchema: Record<string, unknown>;
}) => Promise<string>;

const DEFAULT_MODEL_CHAIN = [
  "gemini-3.1-flash-lite",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
];
const REQUEST_TIMEOUT_MS = 45_000;

export function getConfiguredModels(): string[] {
  const listEnv = process.env.GEMINI_MODELS?.trim();
  if (listEnv) {
    const parsed = listEnv.split(",").map((m) => m.trim()).filter(Boolean);
    if (parsed.length > 0) return [...new Set(parsed)];
  }
  const primary = process.env.GEMINI_MODEL?.trim();
  const fallback = process.env.GEMINI_FALLBACK_MODEL?.trim();
  if (primary || fallback) {
    return [...new Set([primary, fallback].filter((m): m is string => Boolean(m)))];
  }
  return [...DEFAULT_MODEL_CHAIN];
}

function buildThinkingConfig(model: string): Record<string, unknown> | undefined {
  if (model.startsWith("gemini-2.5")) {
    return { thinkingBudget: 0 };
  }
  if (/^gemini-(?:3|4)/.test(model)) {
    return { thinkingLevel: "low" };
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Native Google Gemini API REST client with strict JSON Schema output (`responseJsonSchema`),
 * temperature 0 for repeatability, bounded thinking for serverless latency, and transient backoff.
 */
export const callGemini: ModelCompleteFn = async ({
  systemInstruction,
  messages,
  model,
  responseJsonSchema,
}) => {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new GenerationError("GEMINI_API_KEY is not configured on the server.", 503);
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const thinkingConfig = buildThinkingConfig(model);

  const payload = {
    systemInstruction: {
      parts: [{ text: systemInstruction }],
    },
    contents: messages.map((m) => ({
      role: m.role,
      parts: [{ text: m.text }],
    })),
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 32_768,
      responseMimeType: "application/json",
      responseJsonSchema,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  };

  const maxAttempts = 2;
  let lastError = "Unknown provider error";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const msg = err instanceof Error ? err.message : String(err);
      lastError = `Network/timeout error calling ${model}: ${msg}`;
      if (!isTimeout && attempt < maxAttempts) {
        await sleep(1500);
        continue;
      }
      throw new GenerationError(lastError, 502);
    }

    if (res.status === 429 || res.status === 503 || res.status === 500) {
      const errText = await res.text().catch(() => "");
      lastError = `Gemini ${model} returned HTTP ${res.status}`;
      if (/quota|daily|exceeded/i.test(errText) && res.status === 429) {
        throw new GenerationError(`Gemini ${model} quota exceeded.`, 502);
      }
      if (attempt < maxAttempts) {
        await sleep(2000);
        continue;
      }
      throw new GenerationError(lastError, 502);
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new GenerationError(
        `Gemini ${model} rejected request with HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
        502,
      );
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        finishReason?: string;
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>;
    };

    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts
      ?.filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join("")
      .trim();

    if (!text) {
      throw new GenerationError(
        `Gemini ${model} returned empty content (finishReason=${candidate?.finishReason ?? "none"}).`,
        502,
      );
    }
    if (candidate?.finishReason === "MAX_TOKENS") {
      throw new GenerationError(`Gemini ${model} truncated output at MAX_TOKENS.`, 502);
    }

    return text;
  }

  throw new GenerationError(lastError, 502);
};
