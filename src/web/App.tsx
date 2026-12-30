import { useCallback, useEffect, useRef, useState } from "react";
import { fetchSampleFeed, postHandover } from "./api";
import type {
  AlertKind,
  HandoverItem,
  HandoverPayload,
  HandoverState,
  HotelFeed,
  Priority,
  SourceEvidence,
} from "./types";

const STATE_BADGES: Record<HandoverState, string> = {
  new_tonight: "New tonight",
  still_open: "Still open",
  newly_resolved: "Resolved overnight",
  resolved_earlier: "Resolved earlier",
};

const RULE_LABELS: Record<string, string> = {
  life_safety_medical: "Safety / Medical First",
  facility_safety_hazard: "Active Safety Hazard",
  guest_imminently_blocked: "Guest Blocked",
  regulatory_compliance: "Regulatory Deadline",
  time_critical_today: "Due This Morning",
  uncollected_payment: "Uncollected Payment",
  open_followup: "Pending Follow-up",
  unverified_assumption: "Assumed Resolved (Unverified)",
  minor_back_of_house: "Minor / Back-of-House",
  closed_or_informational: "Informational",
};

const ALERT_TAGS: Record<AlertKind, string> = {
  safety: "SAFETY",
  contradiction: "CONTRADICTION",
  ambiguity: "DATE AMBIGUITY",
  deadline: "DEADLINE",
  verification: "VERIFY",
  gap: "MISSING INFO",
};

const SECTIONS: Array<{ priority: Priority; heading: string }> = [
  { priority: "act", heading: "Act First" },
  { priority: "pending", heading: "Pending Follow-up & Decisions" },
  { priority: "fyi", heading: "For Information (FYI & Resolved)" },
];

function formatShortDate(iso: string): string {
  const dt = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleDateString("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

function deriveShiftMornings(feed: HotelFeed): string[] {
  if (feed.events.length === 0) return [];
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(feed.hotel.timezone);
  const offsetMs = match
    ? (match[1] === "-" ? -1 : 1) *
      (Number(match[2]) * 3_600_000 + Number(match[3]) * 60_000)
    : 0;

  const dates = feed.events.map((ev) => {
    const wall = new Date(Date.parse(ev.timestamp) + offsetMs);
    const localDate = wall.toISOString().slice(0, 10);
    const beforeCutoff =
      wall.getUTCHours() < 7 ||
      (wall.getUTCHours() === 7 &&
        wall.getUTCMinutes() === 0 &&
        wall.getUTCSeconds() === 0 &&
        wall.getUTCMilliseconds() === 0);
    if (beforeCutoff) return localDate;
    return new Date(Date.parse(`${localDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  });

  const sorted = [...new Set(dates)].sort();
  const minMs = Date.parse(`${sorted[0]!}T00:00:00Z`);
  const maxMs = Date.parse(`${sorted[sorted.length - 1]!}T00:00:00Z`);
  const list: string[] = [];
  for (let ms = minMs; ms <= maxMs && list.length < 10; ms += 86_400_000) {
    list.push(new Date(ms).toISOString().slice(0, 10));
  }
  return list;
}

function EvidenceTimeline({
  refs,
  sources,
}: {
  refs: string[];
  sources: Record<string, SourceEvidence>;
}) {
  return (
    <ol className="source-timeline">
      {refs.map((id) => {
        const src = sources[id];
        if (!src) return null;
        const meta = [
          src.origin === "free_text" ? "Free-text log" : "System event",
          src.shiftDate ? `Shift ending ${formatShortDate(src.shiftDate)}` : "Undated section",
          src.localTime ?? null,
          src.room ? `Room ${src.room}` : null,
          src.guest ?? null,
          src.recordedStatus ? `status: ${src.recordedStatus}` : null,
        ].filter(Boolean);

        return (
          <li key={id} className="source-entry">
            <div className="source-meta">
              <strong>{id}</strong> · {meta.join(" · ")}
            </div>
            {/* Always rendered as plain React text node so embedded HTML/scripts never execute */}
            <blockquote className="source-quote">{src.text || "(empty description)"}</blockquote>
          </li>
        );
      })}
    </ol>
  );
}

function BriefingCard({
  item,
  sources,
}: {
  item: HandoverItem;
  sources: Record<string, SourceEvidence>;
}) {
  const [open, setOpen] = useState(false);
  const isLifeSafety = item.priorityRule === "life_safety_medical";

  const pillStyle = isLifeSafety
    ? "badge badge-safety"
    : item.priority === "act"
      ? "badge badge-act"
      : item.priority === "pending"
        ? "badge badge-pending"
        : "badge badge-fyi";

  const titleLine = item.nextStep || item.context || item.text;
  const detailLine =
    item.nextStep && item.context && item.context !== item.nextStep ? item.context : null;

  return (
    <li className={`item-card ${isLifeSafety ? "safety" : ""}`}>
      <div className="item-main">
        <div className="item-badges">
          <span className={pillStyle}>{RULE_LABELS[item.priorityRule] ?? item.priorityRule}</span>
          <span className="badge badge-state">{STATE_BADGES[item.state]}</span>
        </div>

        <p className="item-action">{titleLine}</p>
        {detailLine && <p className="item-summary">{detailLine}</p>}

        {item.alerts.length > 0 && (
          <ul className="flag-list">
            {item.alerts.map((alert, idx) => (
              <li key={idx}>
                <strong className={`alert-tag alert-${alert.kind}`}>
                  {ALERT_TAGS[alert.kind]}
                </strong>{" "}
                {alert.message}
              </li>
            ))}
          </ul>
        )}

        <div className="item-footer">
          <button
            type="button"
            className="evidence-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open
              ? "Hide source evidence"
              : `Inspect evidence (${item.refs.length} ${item.refs.length === 1 ? "source" : "sources"})`}
          </button>
          <span className="ref-chips">{item.refs.join(", ")}</span>
        </div>
      </div>

      {open && (
        <div className="evidence-drawer">
          <h4 className="evidence-heading">Verbatim source entries</h4>
          <EvidenceTimeline refs={item.refs} sources={sources} />
          <p className="why-line">
            Policy rule: <code>{item.priority}</code> / <code>{item.state}</code> /{" "}
            <code>{item.priorityRule}</code>
          </p>
        </div>
      )}
    </li>
  );
}

export function App() {
  const [feed, setFeed] = useState<HotelFeed | null>(null);
  const [availableMornings, setAvailableMornings] = useState<string[]>([]);
  const [selectedDate, setSelectedDate] = useState<string>("2026-05-30");

  const [loading, setLoading] = useState<boolean>(true);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [payload, setPayload] = useState<HandoverPayload | null>(null);
  const [correlationId, setCorrelationId] = useState<string>("");
  const [showFyi, setShowFyi] = useState<boolean>(false);

  const [testerOpen, setTesterOpen] = useState<boolean>(false);
  const [draftEvents, setDraftEvents] = useState<string>("");
  const [draftProse, setDraftProse] = useState<string>("");
  const [draftError, setDraftError] = useState<string | null>(null);

  const inflightRef = useRef<AbortController | null>(null);

  const loadBriefing = useCallback(async (sourceFeed: HotelFeed, morning: string) => {
    inflightRef.current?.abort();
    const ctrl = new AbortController();
    inflightRef.current = ctrl;

    setLoading(true);
    setErrorMsg(null);
    setElapsedSec(0);

    const startTs = Date.now();
    const tick = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startTs) / 1000));
    }, 1000);

    try {
      const { data, correlationId: corrId } = await postHandover(
        {
          hotel: sourceFeed.hotel,
          events: sourceFeed.events,
          proseText: sourceFeed.proseText,
          morningDate: morning,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      setPayload(data);
      setCorrelationId(corrId);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setPayload(null);
      setErrorMsg(err instanceof Error ? err.message : "Failed to generate handover.");
    } finally {
      window.clearInterval(tick);
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetchSampleFeed()
      .then((loaded) => {
        if (!active) return;
        const dates = deriveShiftMornings(loaded);
        const latest = dates[dates.length - 1] ?? "2026-05-30";
        setFeed(loaded);
        setAvailableMornings(dates);
        setSelectedDate(latest);
        setDraftEvents(JSON.stringify(loaded.events, null, 2));
        setDraftProse(loaded.proseText);
        void loadBriefing(loaded, latest);
      })
      .catch((err) => {
        if (!active) return;
        setLoading(false);
        setErrorMsg(err instanceof Error ? err.message : "Unable to load sample data.");
      });
    return () => {
      active = false;
      inflightRef.current?.abort();
    };
  }, [loadBriefing]);

  const selectMorning = (next: string) => {
    if (!next || !feed) return;
    setSelectedDate(next);
    void loadBriefing(feed, next);
  };

  const applyCustomFeed = () => {
    if (!feed) return;
    setDraftError(null);
    try {
      const parsed = JSON.parse(draftEvents);
      if (!Array.isArray(parsed)) {
        setDraftError("Structured events must be a JSON array.");
        return;
      }
      const nextFeed: HotelFeed = {
        hotel: feed.hotel,
        events: parsed,
        proseText: draftProse,
      };
      setFeed(nextFeed);
      setAvailableMornings(deriveShiftMornings(nextFeed));
      setTesterOpen(false);
      void loadBriefing(nextFeed, selectedDate);
    } catch {
      setDraftError("Structured events field does not contain valid JSON.");
    }
  };

  const resetSample = async () => {
    setDraftError(null);
    const loaded = await fetchSampleFeed();
    const dates = deriveShiftMornings(loaded);
    const latest = dates[dates.length - 1] ?? "2026-05-30";
    setFeed(loaded);
    setAvailableMornings(dates);
    setSelectedDate(latest);
    setDraftEvents(JSON.stringify(loaded.events, null, 2));
    setDraftProse(loaded.proseText);
    setTesterOpen(false);
    void loadBriefing(loaded, latest);
  };

  const actCount = payload?.items.filter((i) => i.priority === "act").length ?? 0;
  const pendingCount = payload?.items.filter((i) => i.priority === "pending").length ?? 0;
  const fyiCount = payload?.items.filter((i) => i.priority === "fyi").length ?? 0;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-head">
          <div>
            <h1 className="hotel-title">{feed?.hotel.name ?? "07:00 Morning Handover"}</h1>
            <p className="shift-subtitle">
              Shift ending <strong>{formatShortDate(selectedDate)}</strong> at 07:00 (
              {feed?.hotel.timezone ?? "+08:00"})
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setTesterOpen((v) => !v)}
          >
            {testerOpen ? "Close Custom Input" : "Test Custom Input"}
          </button>
        </div>

        <div className="controls-row">
          <div className="morning-pills" role="group" aria-label="Select handover morning">
            {availableMornings.map((dateStr) => (
              <button
                key={dateStr}
                type="button"
                className={`pill-btn ${dateStr === selectedDate ? "active" : ""}`}
                aria-pressed={dateStr === selectedDate}
                onClick={() => selectMorning(dateStr)}
              >
                {formatShortDate(dateStr)}
              </button>
            ))}
          </div>

          <label className="date-control">
            Any date
            <input
              type="date"
              value={selectedDate}
              onChange={(e) => selectMorning(e.target.value)}
            />
          </label>
        </div>

        {testerOpen && (
          <div className="custom-panel">
            <div className="custom-grid">
              <div>
                <label className="field-label" htmlFor="custom-events">
                  Structured Events (JSON array)
                </label>
                <textarea
                  id="custom-events"
                  className="textarea"
                  value={draftEvents}
                  onChange={(e) => setDraftEvents(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label" htmlFor="custom-prose">
                  Free-Text Night Log (any language)
                </label>
                <textarea
                  id="custom-prose"
                  className="textarea"
                  value={draftProse}
                  onChange={(e) => setDraftProse(e.target.value)}
                />
              </div>
            </div>
            {draftError && <p className="warning-banner">{draftError}</p>}
            <div className="custom-actions">
              <button type="button" className="btn" onClick={applyCustomFeed}>
                Run Handover on Custom Input
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => void resetSample()}>
                Restore Sample Data
              </button>
            </div>
          </div>
        )}
      </header>

      <main aria-live="polite">
        {loading && (
          <div className="loading-box" role="status">
            <strong>Building 07:00 briefing for {formatShortDate(selectedDate)}…</strong>
            <p className="shift-subtitle">
              Reconciling structured events and free-text shift logs
              {elapsedSec >= 2 ? ` (${elapsedSec}s elapsed)` : ""}
            </p>
            <div className="skeleton-line" style={{ width: "85%" }} />
            <div className="skeleton-line" style={{ width: "70%" }} />
            <div className="skeleton-line" style={{ width: "58%" }} />
          </div>
        )}

        {!loading && errorMsg && (
          <div className="error-box" role="alert">
            <h2>Handover generation failed — do not treat as a clear shift</h2>
            <p>{errorMsg}</p>
            <button
              type="button"
              className="btn"
              onClick={() => feed && void loadBriefing(feed, selectedDate)}
            >
              Retry Request
            </button>
          </div>
        )}

        {!loading && !errorMsg && payload && (
          <>
            <div className="kpi-strip">
              <div className="kpi-card act">
                <div className="kpi-num">{actCount}</div>
                <div className="kpi-label">Act First (Safety & Urgent)</div>
              </div>
              <div className="kpi-card pending">
                <div className="kpi-num">{pendingCount}</div>
                <div className="kpi-label">Pending Decisions</div>
              </div>
              <div className="kpi-card fyi">
                <div className="kpi-num">{fyiCount}</div>
                <div className="kpi-label">FYI & Resolved</div>
              </div>
            </div>

            {payload.warnings.map((w, i) => (
              <div key={i} className="warning-banner" role="alert">
                <strong>Feed Warning:</strong> {w}
              </div>
            ))}

            {payload.items.length === 0 ? (
              <div className="loading-box">
                <strong>No handover items generated.</strong>
                <p className="shift-subtitle">
                  Check the feed warnings above before assuming nothing occurred overnight.
                </p>
              </div>
            ) : (
              SECTIONS.map((sec) => {
                const sectionItems = payload.items.filter((i) => i.priority === sec.priority);
                if (sectionItems.length === 0) return null;

                const collapsed = sec.priority === "fyi" && !showFyi;
                return (
                  <section key={sec.priority} className="group-section">
                    <div className="group-header">
                      <h2 className={`group-title ${sec.priority}`}>
                        {sec.heading}
                        <span className="count-pill">{sectionItems.length}</span>
                      </h2>
                      {sec.priority === "fyi" && (
                        <button
                          type="button"
                          className="evidence-toggle"
                          onClick={() => setShowFyi((v) => !v)}
                        >
                          {showFyi ? "Hide FYI" : `Show ${sectionItems.length} FYI items`}
                        </button>
                      )}
                    </div>

                    {!collapsed && (
                      <ul className="item-list">
                        {sectionItems.map((item, idx) => (
                          <BriefingCard
                            key={`${item.refs.join("-")}-${idx}`}
                            item={item}
                            sources={payload.sources}
                          />
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })
            )}

            {payload.archivedSources.length > 0 && (
              <details className="disclosure">
                <summary>
                  Archived routine/earlier-shift entries ({payload.archivedSources.length})
                </summary>
                <div style={{ marginTop: 12 }}>
                  <EvidenceTimeline
                    refs={payload.archivedSources.map((a) => a.id)}
                    sources={payload.sources}
                  />
                </div>
              </details>
            )}

            <details className="disclosure">
              <summary>Audit & debugging metadata</summary>
              <dl className="meta-grid">
                <dt>Hotel ID</dt>
                <dd>{payload.meta.hotelId}</dd>
                <dt>Morning Date</dt>
                <dd>
                  {payload.morningDate} (07:00 {payload.meta.timezone})
                </dd>
                <dt>Correlation ID</dt>
                <dd>{correlationId || payload.meta.correlationId}</dd>
                <dt>Model</dt>
                <dd>{payload.meta.model ?? "None (empty feed)"}</dd>
                <dt>Records Processed</dt>
                <dd>
                  {payload.meta.visibleRecords} visible ({payload.meta.droppedAfterCutoff} excluded
                  after 07:00 cutoff)
                </dd>
                <dt>API Endpoint</dt>
                <dd>POST {window.location.origin}/handover</dd>
              </dl>
            </details>
          </>
        )}
      </main>
    </div>
  );
}
