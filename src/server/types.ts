export type Priority = "act" | "pending" | "fyi";

export type HandoverState =
  | "still_open"
  | "newly_resolved"
  | "new_tonight"
  | "resolved_earlier";

export type RiskLevel =
  | "life_safety_medical"
  | "facility_safety_hazard"
  | "guest_imminently_blocked"
  | "regulatory_compliance"
  | "uncollected_payment"
  | "minor_back_of_house"
  | "none";

export type LifecycleTransition =
  | "report"
  | "follow_up"
  | "confirmed_closed"
  | "unverified_assumption"
  | "disputed_reopen"
  | "context_only";

export type AlertKind =
  | "safety"
  | "contradiction"
  | "ambiguity"
  | "deadline"
  | "verification"
  | "gap";

export type AlertItem = {
  kind: AlertKind;
  message: string;
};

export type FeedRecord = {
  id: string;
  origin: "structured" | "free_text";
  /** Handover morning (YYYY-MM-DD) for the shift containing this record, or null when prose lacks a date. */
  handoverMorning: string | null;
  /** Hotel wall-clock HH:MM (structured events only). */
  clockTime: string | null;
  /** Hotel wall-clock calendar date YYYY-MM-DD (structured events only). */
  calendarDate: string | null;
  /** Epoch milliseconds used for chronological ordering. */
  epochMs: number;
  /** Verbatim text from event description or free-text excerpt. */
  text: string;
  /** True for bullet points and operational free-text paragraphs that cannot be silently discarded. */
  operationalProse?: boolean;
  eventType?: string;
  room?: string | null;
  guest?: string | null;
  recordedStatus?: string | null;
  /** Room identifiers extracted from structured room field and/or text. */
  referencedRooms: string[];
};

export type SourceEvidence = {
  text: string;
  origin: "structured" | "free_text";
  shiftDate: string | null;
  localTime: string | null;
  eventType?: string;
  room?: string | null;
  guest?: string | null;
  recordedStatus?: string | null;
};

export type HandoverItem = {
  /** Action-first briefing line required by the POST /handover contract. */
  text: string;
  /** Concrete imperative next step for the 07:00 shift (empty when resolved/FYI). */
  nextStep: string;
  /** Factual, source-grounded narrative of the thread. */
  context: string;
  priority: Priority;
  state: HandoverState;
  refs: string[];
  /** Typed operational alerts (safety verification, date ambiguities, contradictions, missing info). */
  alerts: AlertItem[];
  /** Deterministic policy rule that determined priority. */
  priorityRule: string;
};

export type ArchivedSource = {
  id: string;
  disposition: string;
};

export type HandoverPayload = {
  morningDate: string;
  items: HandoverItem[];
  sources: Record<string, SourceEvidence>;
  warnings: string[];
  archivedSources: ArchivedSource[];
  meta: {
    hotelId: string;
    hotelName: string;
    timezone: string;
    correlationId: string;
    model: string | null;
    generatedAt: string;
    visibleRecords: number;
    droppedAfterCutoff: number;
  };
};
