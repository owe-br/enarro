import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AgentRun } from "../shared/agent.ts";
import type { JournalEntry } from "../shared/protocol.ts";
import { listJournal } from "../modules/recording/store.ts";
import { actionLabel } from "../modules/recording/exports.ts";
import { agentErrorKey, runLimits } from "./agentError.ts";
import { formatDuration, timecode } from "./format.ts";
import { foldTrail, type TrailRow } from "./trail.ts";
import { Icon } from "./Icon.tsx";
import { StepDetails } from "./PlanSteps.tsx";
import { stepDisplay } from "./stepDisplay.ts";
import { usePreferences } from "./usePreferences.ts";

/** The recording's logged steps, read again each time `version` changes. */
export function useJournal(recordingId: string | null, version: string): JournalEntry[] {
  const [read, setRead] = useState<{ id: string; entries: JournalEntry[] } | null>(null);
  useEffect(() => {
    if (!recordingId) return;
    let alive = true;
    void listJournal(recordingId).then(
      (entries) => {
        if (alive) setRead({ id: recordingId, entries });
      },
      // A failed read keeps the rows already on screen; the next change reads again.
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [recordingId, version]);
  return read?.id === recordingId ? read.entries : [];
}

/** Logged steps as flat rows: the video time, then what happened. The chat and full page share it. */
function JournalRows({
  rows,
  detail = false,
  live,
}: {
  rows: readonly TrailRow[];
  /** The full page also says "Done" under each step that returned. */
  detail?: boolean;
  live?: ReactNode;
}) {
  const { t } = useTranslation();
  const regional = usePreferences();
  return (
    <ol className="journal">
      {rows.map(({ entry, label, setup }) => (
        <li key={entry.id} className={entry.outcome}>
          {/* A setup step happened before the video, so it has no time in it. */}
          <span className="journal-time">
            {!setup && (
              <>
                <span aria-hidden="true">{timecode(entry.atMs)}</span>
                <span className="sr-only">{formatDuration(entry.atMs, regional.formatLocale)}</span>
              </>
            )}
          </span>
          <span className="journal-step">
            {entry.error === "browser-stale" && !entry.label ? t("actionNoControl") : label}
            {entry.kind === "handoff" ? (
              <small>
                {t("stepControlTime", {
                  duration: formatDuration(entry.durationMs, regional.formatLocale),
                })}
              </small>
            ) : entry.pressIssue ||
              (!detail &&
                entry.outcome === "declined" &&
                entry.error === "browser-stale") ? null : entry.error?.startsWith("browser-") &&
              agentErrorKey(entry.error) !== "agentRequestFailed" ? (
              <small>
                <Icon name="circleAlert" size={14} />
                {t(agentErrorKey(entry.error), runLimits(regional.language))}
              </small>
            ) : entry.outcome === "unknown" || entry.outcome === "failed" ? (
              <small>
                <Icon name="circleAlert" size={14} />
                {entry.outcome === "failed"
                  ? t(setup ? "operationFailedSetup" : "operationFailed")
                  : t(setup ? "operationUnsureSetup" : "operationUnsure")}
              </small>
            ) : entry.outcome === "declined" && entry.note ? (
              // The person's own words, as they typed them, so no language is set.
              <small>{t("stepNote", { note: entry.note })}</small>
            ) : (
              detail && entry.outcome === "ok" && <small>{t("operationReturned")}</small>
            )}
          </span>
        </li>
      ))}
      {live}
    </ol>
  );
}

/** "6 sec" once a wait passes 3 seconds. Visual only: screen readers hear changes, not seconds. */
export function WaitClock({ since }: { since: number }) {
  const regional = usePreferences();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const waited = now - since;
  if (waited < 3000) return null;
  return (
    <span className="wait-clock" aria-hidden="true">
      {formatDuration(waited, regional.formatLocale)}
    </span>
  );
}

/** What the agent does now, below its finished steps. It never pulses; the clock shows it works. */
function LiveRow({ run }: { run: AgentRun }) {
  const { t } = useTranslation();
  const { activity } = run;
  const label =
    activity && activity.kind !== "model"
      ? actionLabel(
          { kind: activity.kind, label: activity.label, url: activity.url, outcome: "ok" },
          "live",
          t,
        )
      : null;
  return (
    <li className="live">
      <span className="journal-time" />
      <span className="journal-step">
        <span>
          {label ?? t("runChoosing")}
          <WaitClock key={activity?.since} since={activity?.since ?? run.updatedAt} />
        </span>
      </span>
    </li>
  );
}

/**
 * The trail's rows. Once the run did setup steps, those come first under "Before recording",
 * then the video's under "In the video". `live` follows the part the agent works on.
 */
export function TrailParts({
  rows,
  detail,
  live,
  liveInSetup = false,
}: {
  rows: readonly TrailRow[];
  live?: ReactNode;
  liveInSetup?: boolean;
  detail?: boolean;
}) {
  const { t } = useTranslation();
  const setup = rows.filter((row) => row.setup);
  const video = rows.filter((row) => !row.setup);
  if (!setup.length) return <JournalRows rows={video} live={live} detail={detail} />;
  return (
    <>
      <p className="folded-part">{t("planSetupHeading")}</p>
      <JournalRows rows={setup} live={liveInSetup && live} detail={detail} />
      {(video.length > 0 || (!liveInSetup && live)) && (
        <>
          <p className="folded-part">{t("planVideoHeading")}</p>
          <JournalRows rows={video} live={!liveInSetup && live} detail={detail} />
        </>
      )}
    </>
  );
}

/** While recording: the newest steps, earlier ones folded, then what the agent does now. */
export function RunTrail({ run, rows }: { run: AgentRun; rows: readonly TrailRow[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { earlier, shown } = foldTrail(rows, expanded);
  const live = run.status === "running";
  if (!shown.length && !live) return null;
  return (
    <section className="trail" aria-label={t("loggedActions")}>
      {earlier > 0 && (
        <button
          className="quiet small trail-earlier"
          aria-expanded={expanded}
          onClick={() => setExpanded((open) => !open)}
        >
          <Icon name="chevronRight" size={16} />
          {expanded ? t("trailHideEarlier") : t("trailEarlier", { count: earlier })}
        </button>
      )}
      <TrailParts
        rows={shown}
        live={live && <LiveRow run={run} />}
        liveInSetup={run.preparing === true}
      />
    </section>
  );
}

/**
 * A folded plan's steps. With setup steps, those come first, each list under its own label and
 * counted from 1, as the plan card shows them.
 */
export function FoldedSteps({
  setup,
  steps,
  language,
}: {
  setup: readonly string[];
  steps: readonly string[];
  language: string;
}) {
  const { t } = useTranslation();
  const list = (items: readonly string[]) => (
    <ol>
      {items.map((step, index) => {
        const { title, detail } = stepDisplay(step);
        return (
          <li key={index} lang={language}>
            <StepDetails detail={detail} language={language}>
              {title}
            </StepDetails>
          </li>
        );
      })}
    </ol>
  );
  if (!setup.length) return list(steps);
  return (
    <>
      <p className="folded-part">{t("planSetupHeading")}</p>
      {list(setup)}
      <p className="folded-part">{t("planVideoHeading")}</p>
      {list(steps)}
    </>
  );
}

/** After a run: its summary line, folded over every logged step. */
export function RunSummary({ summary, rows }: { summary: string; rows: readonly TrailRow[] }) {
  if (!rows.length) return <p className="run-summary">{summary}</p>;
  return (
    <details className="trail trail-fold">
      <summary>
        <Icon name="chevronRight" size={16} />
        {summary}
      </summary>
      <TrailParts rows={rows} />
    </details>
  );
}
