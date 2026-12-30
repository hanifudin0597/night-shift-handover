export type Priority = "act" | "pending" | "fyi";

export type HandoverState =
  | "still_open"
  | "newly_resolved"
  | "new_tonight"
  | "resolved_earlier";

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
  text: string;
  nextStep: string;
  context: string;
  priority: Priority;
  state: HandoverState;
  refs: string[];
  alerts: AlertItem[];
  priorityRule: string;
};

export type HandoverPayload = {
  morningDate: string;
  items: HandoverItem[];
  sources: Record<string, SourceEvidence>;
  warnings: string[];
  archivedSources: Array<{ id: string; disposition: string }>;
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

export type HotelFeed = {
  hotel: {
    id: string;
    name: string;
    timezone: string;
    rooms?: number;
  };
  events: Array<{
    id: string;
    timestamp: string;
    type: string;
    room?: string | null;
    guest?: string | null;
    description?: string | null;
    status?: string | null;
  }>;
  proseText: string;
};
