import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { RecordingSchema, videoPosition, type Recording } from "../shared/protocol.ts";
import { RunSchema, isRunActive, type AgentRun } from "../shared/agent.ts";
import { request } from "../shared/request.ts";
import { agentErrorKey } from "./agentError.ts";
import { timecode } from "./format.ts";
import { Icon } from "./Icon.tsx";
import { stepDisplay } from "./stepDisplay.ts";
import { planProgress } from "./trail.ts";
import { usePreferences } from "./usePreferences.ts";

/**
 * Recording state, Take over and Stop stay in one place while anything records, and while a run
 * does its steps before recording (`recording` is null then): the same controls, no red dot and
 * no timer, because nothing records yet.
 */
export function LiveBar({
  recording,
  run,
  onChange,
  showHandoff,
}: {
  recording: Recording | null;
  run: AgentRun | null;
  onChange: () => Promise<void>;
  showHandoff?: () => void;
}) {
  const { t } = useTranslation();
  const { formatLocale, timeZone } = usePreferences();
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tabRead = run?.notice?.kind === "tab-read";
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  async function act(name: string, work: () => Promise<unknown>): Promise<void> {
    if (busy && name !== "stop") return;
    setBusy(name);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(t(name === "resume" && tabRead ? "tabReadRetryFailed" : agentErrorKey(cause)));
    } finally {
      setBusy(null);
      await onChange();
    }
  }

  const preparing = recording === null;
  // A stopped run's video is still being written. That survives a reload; a second Stop can't help.
  const saving = !preparing && (busy === "stop" || (run !== null && !isRunActive(run)));
  const manual = run?.notice?.kind === "manual-step";
  const pressIssue = run?.notice?.pressIssue;
  let resumeLabel = t("giveBack");
  if (showHandoff) resumeLabel = t("viewHandoff");
  else if (busy === "resume") resumeLabel = t("pending");
  else if (tabRead) resumeLabel = t("retryTabRead");
  else if (manual) resumeLabel = t("manualDone");
  else if (pressIssue) resumeLabel = t("checkAgain");
  const controllable = !saving && run && ["running", "action"].includes(run.status);
  // The step the agent reports, announced when it changes. The timer is never read out.
  const progress = run && controllable ? planProgress(run) : null;
  const clock = run?.videoClock;
  const state = preparing
    ? t("preparingHeading")
    : saving
      ? t("saving")
      : t(clock?.paused ? "videoPaused" : "recording");
  let line: ReactNode;
  if (saving) line = t("savingRecording");
  else if (run?.status === "takeover" && tabRead) line = t("tabReadStatus");
  else if (run?.status === "takeover" && run.notice?.kind === "action-cycle")
    line = t("navigationBlocked");
  else if (!showHandoff && run?.status === "takeover" && pressIssue) line = t("clickMayHaveWorked");
  else if (
    !showHandoff &&
    run?.status === "takeover" &&
    (!run.notice || run.notice.kind === "agent-help") &&
    run.message
  )
    line = <span lang={run.draft.language}>{run.message}</span>;
  else if (run?.status === "takeover" && run.planStep)
    line = t("planProgress", {
      current: run.planStep,
      total: preparing ? run.setup.length : run.plan.length,
    });
  else if (run?.status === "takeover") line = t(manual ? "yourStep" : "youHaveControl");
  else if (progress)
    line = (
      <>
        {t(progress.setup ? "planSetupProgress" : "planProgress", {
          current: progress.current,
          total: progress.total,
        })}
        : <span lang={run?.draft.language}>{stepDisplay(progress.step).title}</span>
      </>
    );
  else if (preparing) line = t("preparingNothingYet");
  else line = t(recording.source === "tab" ? "sourceTab" : "sourceScreen");
  if (!recording && !run) return null;

  /** A run stops as a whole; a recording without a run stops on its own. */
  async function stop(): Promise<void> {
    if (run) await request({ target: "agent", type: "stop", id: run.id }, RunSchema);
    else if (recording)
      await request(
        { target: "background", type: "stop", recordingId: recording.id },
        RecordingSchema,
      );
  }
  return (
    <section className="live-bar" aria-label={state}>
      <div className="live-state">
        {/* Before recording the mark is an empty ring: the camera's light, still off. */}
        <span
          className={
            preparing || clock?.paused ? "state standby" : saving ? "state" : "state recording"
          }
        >
          <span className="state-mark" aria-hidden="true" />
          {state}
          {run?.deadlineAt && (run.status === "takeover" || run.status === "action") && (
            <span className="hint">
              {t("resumeBy", {
                time: new Intl.DateTimeFormat(formatLocale, {
                  timeStyle: "short",
                  timeZone,
                }).format(run.deadlineAt),
              })}
            </span>
          )}
          {/* The timer is visual; the live region announces state changes, not seconds. */}
          {!saving && !preparing && (
            <span className="timer" aria-hidden="true">
              {timecode(videoPosition(recording.startedAt, clock, now)).padStart(5, "0")}
            </span>
          )}
        </span>
        <span
          className="hint"
          role="status"
          // One line in the bar; the whole step on hover.
          title={progress?.step}
        >
          {line}
        </span>
      </div>
      <div className="actions">
        {run && controllable && (
          <button
            className="secondary small"
            disabled={busy !== null}
            onClick={() =>
              void act("takeover", () =>
                request({ target: "agent", type: "takeover", id: run.id }, RunSchema),
              )
            }
          >
            <Icon name="hand" size={18} />
            {busy === "takeover" ? t("pending") : t("takeOver")}
          </button>
        )}
        {!saving &&
          run?.status === "takeover" &&
          (Boolean(showHandoff) || !run.notice?.confirmOnly) && (
            <button
              className={showHandoff ? "secondary small" : "small"}
              disabled={busy !== null}
              onClick={() => {
                if (showHandoff) showHandoff();
                else
                  void act("resume", () =>
                    request(
                      {
                        target: "agent",
                        type: "resume",
                        id: run.id,
                        handoffId: run.handoffId,
                        manualDone: manual || undefined,
                      },
                      RunSchema,
                    ),
                  );
              }}
            >
              {resumeLabel}
            </button>
          )}
        <button
          className="stop small"
          data-action="stop-run"
          disabled={saving || busy === "stop"}
          onClick={() => void act("stop", stop)}
        >
          <Icon name="square" size={16} />
          {saving ? t("saving") : busy === "stop" ? t("pending") : t("stop")}
        </button>
      </div>
      {error && (
        <p role="alert" className="feedback error">
          {error}
        </p>
      )}
    </section>
  );
}
