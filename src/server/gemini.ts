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

const DEFAULT_PRIMARY_MODEL = "gemini-2.5-flash";
const DEFAULT_FALLBACK_MODEL = "gemini-2.5-flash-lite";
const REQUEST_TIMEOUT_MS = 45_000;

export function getConfiguredModels(): string[] {
  const primary = process.env.GEMINI_MODEL?.trim() || DEFAULT_PRIMARY_MODEL;
  const fallback = process.env.GEMINI_FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL;
  return [...new Set([primary, fallback].filter(Boolean))];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Native Google Gemini API REST client with strict JSON Schema output (`responseJsonSchema`),
 * temperature 0 for repeatability, timeout guards, and transient 429/503 backoff.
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
      maxOutputTokens: 8192,
      responseMimeType: "application/json",
      responseJsonSchema,
      // Keep thinking budget bounded so Vercel 60s serverless timeouts are never hit
      ...(model.startsWith("gemini-2.5") ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  };

  const maxAttempts = 3;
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
      const msg = err instanceof Error ? err.message : String(err);
      lastError = `Network/timeout error calling ${model}: ${msg}`;
      if (attempt < maxAttempts) {
        await sleep(attempt * 1500);
        continue;
      }
      throw new GenerationError(lastError, 502);
    }

    if (res.status === 429 || res.status === 503 || res.status === 500) {
      const errText = await res.text().catch(() => "");
      lastError = `Gemini ${model} returned HTTP ${res.status}`;
      // Daily quota exhaustion will not recover in seconds — fail fast to fallback model
      if (/quota|daily|exceeded/i.test(errText) && res.status === 429) {
        throw new GenerationError(`Gemini ${model} quota exceeded.`, 502);
      }
      if (attempt < maxAttempts) {
        await sleep(attempt * 2000);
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
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts?.map((p) => p.text ?? "").join("").trim();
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
