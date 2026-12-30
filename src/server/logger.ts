export type LogSeverity = "info" | "warn" | "error";

export type StructuredLogger = (
  event: string,
  details?: Record<string, unknown>,
  severity?: LogSeverity,
) => void;

export type LogWriter = (serializedLine: string) => void;

const stdoutWriter: LogWriter = (line) => {
  process.stdout.write(`${line}\n`);
};

/**
 * Emits single-line JSON diagnostics tagged with correlationId, hotelId, and morningDate.
 * Callers must log entry IDs, counts, and policy rule names only — never guest names or raw text.
 */
export function buildLogger(
  scope: { correlationId: string; hotelId?: string; morningDate?: string },
  writer: LogWriter = stdoutWriter,
): StructuredLogger {
  return (event, details = {}, severity = "info") => {
    writer(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        severity,
        event,
        ...scope,
        ...details,
      }),
    );
  };
}
