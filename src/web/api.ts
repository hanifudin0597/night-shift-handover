import type { HandoverPayload, HotelFeed } from "./types";

export async function fetchSampleFeed(): Promise<HotelFeed> {
  const [eventsRes, proseRes] = await Promise.all([
    fetch("/sample-data/events.json"),
    fetch("/sample-data/night-logs.md"),
  ]);

  if (!eventsRes.ok || !proseRes.ok) {
    throw new Error("Unable to load sample hotel log files.");
  }

  const eventsData = (await eventsRes.json()) as {
    hotel: HotelFeed["hotel"];
    events: HotelFeed["events"];
  };

  return {
    hotel: eventsData.hotel,
    events: eventsData.events,
    proseText: await proseRes.text(),
  };
}

export async function postHandover(
  payload: HotelFeed & { morningDate: string },
  signal?: AbortSignal,
): Promise<{ data: HandoverPayload; correlationId: string }> {
  const res = await fetch("/handover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });

  const correlationId = res.headers.get("X-Correlation-Id") ?? "";
  const parsed = (await res.json().catch(() => null)) as
    | HandoverPayload
    | {
        error?: string;
        correlationId?: string;
        fieldErrors?: Array<{ field: string; message: string }>;
      }
    | null;

  if (!res.ok || !parsed || !("items" in parsed)) {
    const err = parsed as {
      error?: string;
      correlationId?: string;
      fieldErrors?: Array<{ field: string; message: string }>;
    } | null;
    const fieldNote = err?.fieldErrors?.length
      ? ` (${err.fieldErrors.map((f) => `${f.field}: ${f.message}`).join("; ")})`
      : "";
    const msg = err?.error ? `${err.error}${fieldNote}` : `Request failed with HTTP ${res.status}.`;
    const id = err?.correlationId || correlationId;
    throw new Error(id ? `${msg} [Correlation ID: ${id}]` : msg);
  }

  return { data: parsed, correlationId: correlationId || parsed.meta?.correlationId || "" };
}
