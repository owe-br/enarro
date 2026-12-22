import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DECLINE_NOTE_MAX } from "@enarro/shared";
import type en from "../i18n/locales/en.json";
import {
  RunSchema,
  followsRunTabs,
  offersSiteTabs,
  planNeedsReview,
  planWords,
  startSource,
  type AgentRun,
} from "../shared/agent.ts";
import {
  RecordingSchema,
  TargetTabSchema,
  type Recording,
  type TargetTab,
} from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import { SITE_TAB_PERMISSION } from "../modules/browser/safety.ts";
import { agentErrorKey } from "./agentError.ts";
import { Icon } from "./Icon.tsx";
import { GoToRunPage } from "./RunWindow.tsx";
import type { PasswordRow } from "./passwords.ts";
import { PlanPasswords } from "./PlanPasswords.tsx";
import { planTab } from "./planTab.ts";
import { askPlanAccess, startPlan } from "./startPlan.ts";
import { planProgress } from "./trail.ts";
import { SiteChips } from "./SiteChips.tsx";
import { useAct } from "./useAct.ts";
import { usePermission } from "./usePermission.ts";
import { usePreferences } from "./usePreferences.ts";

type TranslationKey = keyof typeof en;

/** What the chosen source shows. */
function sourceHint(source: "tab" | "display", run: AgentRun): TranslationKey {
  if (source === "tab") return followsRunTabs(run) ? "videoTabsHint" : "tabHint";
  return run.opens === "popup" ? "opensPopupHint" : "screenHint";
}
type PanelTab = Pick<TargetTab, "id" | "title" | "url">;

function host(url: string): string {
  return new URL(url).host;
}

/** The sentence that says why Start waits. `onPage` is false on a page Enarro cannot record. */
function tabNoticeKey(notice: "elsewhere" | "away" | "recording", onPage: boolean): TranslationKey {
  switch (notice) {
    case "elsewhere":
      return onPage ? "planElsewhere" : "planNoPage";
    case "away":
      return onPage ? "planAway" : "planAwayNoPage";
    case "recording":
      return "planRecordingElsewhere";
  }
}

/**
 * One tab by its ID: null once it is closed, undefined until Chrome has answered. The panel hears
 * of a closed or moved tab here, and asks again whenever Enarro's own tab changes.
 */
function useTab(tabId: number | null, currentId: number | undefined) {
  const [known, setKnown] = useState<{ id: number; tab: PanelTab | null } | null>(null);
  const check = useCallback(async (): Promise<PanelTab | null> => {
    if (tabId === null) return null;
    const tab = await chrome.tabs.get(tabId).then(
      (open) => ({ id: tabId, title: open.title || open.url || "", url: open.url ?? "" }),
      () => null,
    );
    setKnown({ id: tabId, tab });
    return tab;
  }, [tabId]);
  useEffect(() => {
    const timer = setTimeout(() => void check(), 0);
    const changed = (id: number) => {
      if (id === tabId) void check();
    };
    chrome.tabs.onRemoved.addListener(changed);
    chrome.tabs.onUpdated.addListener(changed);
    return () => {
      clearTimeout(timer);
      chrome.tabs.onRemoved.removeListener(changed);
      chrome.tabs.onUpdated.removeListener(changed);
    };
  }, [tabId, currentId, check]);
  if (tabId === null) return { tab: null, check };
  return { tab: known?.id === tabId ? known.tab : undefined, check };
}

/** Recording settings stay in the thread. The plan remains visible next to the composer. */
export function PlanCard({
  run,
  target,
  recording,
  unsentChange,
  editing,
  onChange,
  onError,
  onChangePlan,
  onReplan,
  appLogins,
}: {
  run: AgentRun;
  target: TargetTab | null;
  recording: Recording | undefined;
  /** The reply box holds words that were not sent. */
  unsentChange: boolean;
  editing: boolean;
  onChange: () => Promise<void>;
  onError: (key: TranslationKey | null) => void;
  /** Puts the cursor in the reply box with an example of what to say. */
  onChangePlan: () => void;
  /** Drops this plan and puts its goal back in the reply box. */
  onReplan: (goal: string) => void;
  /** The sign-ins the AI app sent with its request, without their passwords. */
  appLogins?: readonly { site: string; username: string }[];
}) {
  const { t } = useTranslation();
  const regional = usePreferences();
  // Record the video's tabs unless the AI app asked for the screen.
  const [chosenSource, setSource] = useState<"tab" | "display" | null>(null);
  const source = chosenSource ?? startSource(run);
  const [typed, setTyped] = useState<PasswordRow[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [warned, setWarned] = useState(false);
  const { busy, act } = useAct(onChange, onError);

  const languageChanged = run.draft.language !== regional.language;
  const manual = (run.manualSteps?.setup.length ?? 0) + (run.manualSteps?.plan.length ?? 0);
  const origins = run.draft.allowedOrigins;
  const setup = run.setup.length > 0;
  const review = planNeedsReview(run);
  const [navigationAllowed, refreshNavigation] = usePermission(SITE_TAB_PERMISSION);
  const [followTabs, setFollowTabs] = useState(true);
  const [tabNotice, setTabNotice] = useState<
    "siteTabsDenied" | "siteTabsRemoveFailed" | "siteTabsRemoved" | null
  >(null);
  const tabError = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    tabError.current?.scrollIntoView({ block: "center" });
  }, [tabNotice]);
  const startLabel = t(review ? "approveAndRecord" : "startRecording");
  // Enarro keeps a tab for an AI app's plan and opens it again if it closed, so the person can
  // approve from any page.
  const ownTab = run.mcpRequestId !== undefined;
  // Steps before recording stay out of the video, and an AI app gets a video of its own, so such
  // a plan never joins a running one.
  const startsOwnVideo = setup || ownTab;
  const recordingInTheWay = recording?.status === "recording" && startsOwnVideo ? recording : null;
  const usingRecording = recording?.status === "recording" && !startsOwnVideo;
  const recordedSource = usingRecording ? recording.source : source;
  const offerSiteTabs = offersSiteTabs(run) && !usingRecording;
  const followSiteTabs = offerSiteTabs && followTabs;
  // A tab recording that already runs is joined, so the run has to start in that tab.
  const recordingTabId = usingRecording && recording.source === "tab" ? recording.tabId : null;
  const { tab: home, check } = useTab(recordingTabId ?? run.tabId, target?.id);
  // Null while Chrome has not said yet whether that tab is open, so no notice flashes meanwhile.
  const tab =
    home === undefined || ownTab
      ? null
      : planTab(target, home, run.draft.allowedOrigins, recordingTabId !== null);
  // Why Start waits, when it does: the notice names it and offers the way out.
  const notice = tab === "same" || tab === "adopt" ? null : tab;
  const onPlanTab = ownTab || tab === "same" || tab === "adopt";
  const blocked = !onPlanTab || recordingInTheWay !== null;
  const recordedTab = ownTab ? home : target;
  const sites = new Intl.ListFormat(regional.language, { type: "conjunction" }).format(
    run.draft.allowedOrigins.map(host),
  );
  // A reply that failed has its own error under it; this one is about the last Start.
  const startError =
    run.error && !run.chat.some((entry) => entry.role === "user" && entry.unsent)
      ? agentErrorKey(run.error)
      : null;
  // The words in the reply box were never sent, so the first Start only says so.
  if (warned && !unsentChange) setWarned(false);

  function start(): void {
    if (unsentChange && !warned) {
      setWarned(true);
      return;
    }
    void act("start", async () => {
      setTabNotice(null);
      if (!(await askPlanAccess(run, followSiteTabs))) {
        if (!followSiteTabs || navigationAllowed) throw new Error("browser-permission");
        setTabNotice("siteTabsDenied");
        return;
      }
      await startPlan(run, { source: recordedSource, followSiteTabs, typed, picked });
      setTyped([]);
    });
  }

  function stopRunningRecording(id: string): void {
    void act("stop-recording", async () => {
      await request({ target: "background", type: "stop", recordingId: id }, RecordingSchema);
    });
  }

  function goToHomeTab(tabId: number): void {
    void act("go", async () => {
      try {
        await request({ target: "background", type: "select-tab", tabId }, TargetTabSchema);
      } catch (cause) {
        // A tab that closed meanwhile is explained by the notice; any other failure is shown.
        if (await check()) throw cause;
      }
    });
  }

  return (
    <div className="card start-panel" data-status={run.status}>
      {usingRecording ? (
        <div className="start-block">
          <p className="start-label">{t("whatToRecord")}</p>
          <p className="hint">{t("usesCurrentRecording")}</p>
        </div>
      ) : (
        <fieldset className="start-block" disabled={busy !== null}>
          <legend className="start-label">{t("whatToRecord")}</legend>
          <div className="segmented">
            <label>
              <input
                type="radio"
                name={`source-${run.id}`}
                value="tab"
                checked={source === "tab"}
                onChange={() => setSource("tab")}
              />
              <Icon name="appWindow" size={18} />
              {t(followsRunTabs(run) ? "videoTabs" : "thisTab")}
            </label>
            <label>
              <input
                type="radio"
                name={`source-${run.id}`}
                value="display"
                checked={source === "display"}
                onChange={() => setSource("display")}
              />
              <Icon name="monitor" size={18} />
              {t("screenOrWindow")}
            </label>
          </div>
          <p className="hint">
            {t(sourceHint(source, run))}
            {/* The run records a window of its own, with only its tabs in it. */}
            {source === "display" && run.opens !== "popup" && <> {t("runWindowHint")}</>}
          </p>
        </fieldset>
      )}
      <div className="start-block">
        <p className="start-label">{t("planSites")}</p>
        <SiteChips origins={run.draft.allowedOrigins} />
      </div>
      <PlanPasswords
        runId={run.id}
        origins={origins}
        said={planWords(run)}
        typed={typed}
        onType={setTyped}
        picked={picked}
        onPick={setPicked}
        appLogins={appLogins}
        busy={busy}
        act={act}
      />
      {recordingInTheWay ? (
        <div className="feedback tab-notice">
          <p role="status" id={`plan-tab-${run.id}`}>
            {t("planRecordingInTheWay")}
          </p>
          <button
            className="secondary"
            type="button"
            disabled={busy !== null}
            onClick={() => stopRunningRecording(recordingInTheWay.id)}
          >
            <Icon name="square" size={16} />
            {busy === "stop-recording" ? t("pending") : t("stopRunningRecording")}
          </button>
        </div>
      ) : notice ? (
        <div className="feedback tab-notice">
          <div role="status" id={`plan-tab-${run.id}`}>
            <p>
              {t(tabNoticeKey(notice, target !== null), {
                page: target ? host(target.url) : "",
                sites,
              })}
            </p>
          </div>
          {home && (notice === "elsewhere" || notice === "recording") && (
            <button
              className="go-to-tab"
              type="button"
              title={home.title}
              disabled={busy !== null}
              onClick={() => goToHomeTab(home.id)}
            >
              <Icon name="arrowLeft" size={18} />
              <span>{busy === "go" ? t("pending") : t("goToTab", { title: home.title })}</span>
            </button>
          )}
          {target && notice !== "recording" && (
            <button
              className="text-action"
              type="button"
              disabled={busy !== null}
              onClick={() => onReplan(run.draft.goal)}
            >
              {t("planFor", { page: host(target.url) })}
            </button>
          )}
        </div>
      ) : (
        onPlanTab &&
        recordedTab && (
          <div className="start-block">
            <p className="start-label">
              {t(
                recordedSource === "tab" && !usingRecording ? "planTabToRecord" : "planTabForAgent",
              )}
            </p>
            <div className="tab-line">
              <Icon name="appWindow" size={20} />
              <div>
                <p className="tab-title" title={recordedTab.title}>
                  {recordedTab.title}
                </p>
                <p className="hint">{host(recordedTab.url)}</p>
              </div>
            </div>
          </div>
        )
      )}
      {languageChanged && (
        <p role="alert" className="feedback error">
          {t("planLanguageChanged")}
        </p>
      )}
      {/* Nothing was recorded yet, so Start recording right below is the way to try again.
              Sites a start nobody clicked could not ask for are a step for the person, not a fault. */}
      {startError && (
        <p
          role="alert"
          className={startError === "agentSiteAccessNeeded" ? "feedback" : "feedback error"}
        >
          {t(startError, { sites, start: startLabel })}
        </p>
      )}
      {review && (
        <section className="start-block plan-review" aria-labelledby={`plan-review-${run.id}`}>
          <h3 className="start-label" id={`plan-review-${run.id}`}>
            {t("planReviewTitle")}
          </h3>
          <p className="hint" role="status">
            {manual ? t("planAssigned", { count: manual }) : t("planReviewConsent")}
          </p>
          {run.opens === "popup" && <p className="hint">{t("planReviewPopup")}</p>}
        </section>
      )}
      {run.checkAssignments && (
        <p className="feedback" role="status">
          {t("checkAssignments")}
        </p>
      )}
      <p className="hint">{t("startStops")}</p>
      {offerSiteTabs && (
        <div className="start-block">
          <label className="check">
            <input
              type="checkbox"
              id="site-tabs"
              checked={followTabs}
              disabled={busy !== null}
              aria-labelledby="site-tabs-label"
              aria-describedby="site-tabs-help"
              onChange={(event) => {
                setFollowTabs(event.target.checked);
                setTabNotice(null);
              }}
            />
            <span>
              <span id="site-tabs-label">{t("followSiteTabs")}</span>
              <span className="hint block" id="site-tabs-help">
                {followTabs ? t("followSiteTabsHelp") : t("siteTabsManual")}
                {!followTabs && navigationAllowed && <> {t("siteTabsStillAllowed")}</>}
              </span>
            </span>
          </label>
          {!followTabs && navigationAllowed && (
            <button
              className="text-action"
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void act("remove-navigation", async () => {
                  setTabNotice(null);
                  const removed = await chrome.permissions
                    .remove(SITE_TAB_PERMISSION)
                    .catch(() => false);
                  setTabNotice(removed ? "siteTabsRemoved" : "siteTabsRemoveFailed");
                  refreshNavigation();
                })
              }
            >
              {busy === "remove-navigation" ? t("pending") : t("removeSiteTabsAccess")}
            </button>
          )}
          {tabNotice === "siteTabsRemoved" ? (
            <p role="status" className="hint">
              {t(tabNotice)}
            </p>
          ) : (
            tabNotice && (
              <p role="alert" className="feedback error" ref={tabError}>
                {t(tabNotice)}
              </p>
            )
          )}
        </div>
      )}
      {warned && (
        <p role="alert" className="feedback">
          {t("planUnsentChange", { start: startLabel })}
        </p>
      )}
      <div className="start-actions">
        <button
          className="record"
          data-action="start-recording"
          aria-describedby={blocked ? `plan-tab-${run.id}` : undefined}
          disabled={busy !== null || editing || blocked || languageChanged}
          onClick={start}
        >
          <span className="state-mark" aria-hidden="true" />
          {busy === "start" ? t("starting") : startLabel}
        </button>
        <button
          className="secondary"
          data-action="change-plan"
          type="button"
          disabled={busy !== null || editing}
          onClick={onChangePlan}
        >
          <Icon name="pencil" size={18} />
          {t("changePlan")}
        </button>
      </div>
    </div>
  );
}

/**
 * A click that may pay, send, delete or grant access on a step the plan did not mark, in words.
 * Allowed, it becomes the next row in place. Not this skips it, with an optional line for the
 * agent about what to do instead.
 */
export function ActionCard({
  run,
  onChange,
  onError,
}: {
  run: AgentRun;
  onChange: () => Promise<void>;
  onError: (key: TranslationKey | null) => void;
}) {
  const { t } = useTranslation();
  const { busy, act } = useAct(onChange, onError);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // Opening the note puts the cursor in it, ready to type.
  useEffect(() => {
    if (declining) field.current?.focus();
  }, [declining]);
  const pending = run.pending;
  if (!pending) return null;
  const progress = planProgress(run);
  const noteId = `decline-note-${pending.id}`;

  function decline(actionId: string): void {
    void act("decline", async () => {
      const trimmed = note.trim();
      await request(
        {
          target: "agent",
          type: "decline-action",
          id: run.id,
          actionId,
          ...(trimmed ? { note: trimmed } : {}),
        },
        RunSchema,
      );
    });
  }
  return (
    <article
      className="card attention"
      aria-labelledby={`action-${pending.id}`}
      data-action-id={pending.id}
    >
      <div className="card-heading">
        <span className="dot-icon gold">
          <Icon name="mousePointerClick" />
        </span>
        <div>
          <h2 id={`action-${pending.id}`} tabIndex={-1}>
            {t("allowClick")}
          </h2>
          {progress && (
            <p className="hint">
              {t(progress.setup ? "planSetupStepAt" : "planStepAt", { current: progress.current })}:{" "}
              <span lang={run.draft.language}>{progress.step}</span>
            </p>
          )}
          <p className="hint">{t("allowHelp")}</p>
        </div>
      </div>
      <dl className="action-summary">
        {pending.control && (
          <div>
            <dt>{t("actionWhere")}</dt>
            <dd>{pending.control}</dd>
          </div>
        )}
        <div>
          <dt>{t("actionPage")}</dt>
          <dd className="target-url">{pending.url}</dd>
        </div>
      </dl>
      <GoToRunPage tabId={run.controlTabId ?? run.tabId} />
      <div className="actions stretch">
        <button
          data-action="allow"
          disabled={busy !== null}
          onClick={() =>
            void act("approve", async () => {
              await request(
                { target: "agent", type: "approve-action", id: run.id, actionId: pending.id },
                RunSchema,
              );
            })
          }
        >
          <Icon name="check" size={18} />
          {busy === "approve" ? t("pending") : t("allow")}
        </button>
        <button
          className="secondary"
          disabled={busy !== null}
          onClick={() =>
            void act("takeover", async () => {
              await request({ target: "agent", type: "takeover", id: run.id }, RunSchema);
            })
          }
        >
          <Icon name="hand" size={18} />
          {busy === "takeover" ? t("pending") : t("takeOver")}
        </button>
      </div>
      <button
        ref={toggle}
        className="text-action decline-toggle"
        type="button"
        aria-expanded={declining}
        aria-controls={noteId}
        disabled={busy !== null}
        onClick={() => setDeclining((open) => !open)}
      >
        {t("notThis")}
      </button>
      {declining && (
        <form
          id={noteId}
          className="decline-note"
          onSubmit={(event) => {
            event.preventDefault();
            decline(pending.id);
          }}
        >
          <label htmlFor={`${noteId}-text`}>{t("declineNoteLabel")}</label>
          <div className="decline-row">
            <input
              ref={field}
              id={`${noteId}-text`}
              type="text"
              autoComplete="off"
              maxLength={DECLINE_NOTE_MAX}
              value={note}
              disabled={busy !== null}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                setDeclining(false);
                toggle.current?.focus();
              }}
            />
            <button className="secondary" type="submit" disabled={busy !== null}>
              {busy === "decline" ? t("pending") : t("skipAction")}
            </button>
          </div>
        </form>
      )}
    </article>
  );
}

/** A note goes with this specific return of control, not the next handoff or a planning reply. */
export function HandoffReply({
  id,
  handoffId,
  canConfirm,
  notice,
  hidden,
  checkAgain,
  onChange,
}: {
  id: string;
  handoffId: string;
  canConfirm: boolean;
  notice?: AgentRun["notice"];
  hidden: boolean;
  checkAgain: boolean;
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const manual = notice?.kind === "manual-step";
  const tabRead = notice?.kind === "tab-read";
  const resumeFailed = tabRead ? "tabReadRetryFailed" : "takeoverResumeFailed";
  const [error, setError] = useState<TranslationKey | null>(null);
  const { busy, act } = useAct(onChange, (key) => setError(key ? resumeFailed : null));
  const [note, setNote] = useState("");
  // A failed attempt adds a message above Retry. Keep the button clear of the plan dock.
  const submit = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (error) submit.current?.scrollIntoView({ block: "end" });
  }, [error]);
  if (hidden) return null;
  let label: TranslationKey = "giveBack";
  if (busy === "resume") label = "pending";
  else if (tabRead) label = "retryTabRead";
  else if (manual) label = "manualDone";
  else if (checkAgain) label = "checkAgain";
  return (
    <form
      className="decline-note"
      onSubmit={(event) => {
        event.preventDefault();
        const submitter =
          event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
        const done = manual || (canConfirm && submitter?.id === "handoff-complete");
        void act("resume", async () => {
          await request(
            {
              target: "agent",
              type: "resume",
              id,
              handoffId,
              manualDone: done || undefined,
              note: note.trim() || undefined,
            },
            RunSchema,
          );
        });
      }}
    >
      {error && (
        <p role="alert" className="feedback error">
          {t(error)}
        </p>
      )}
      <div className="actions">
        {!notice?.confirmOnly && (
          <button id="handoff-submit" ref={submit} type="submit" disabled={busy !== null}>
            {t(label)}
          </button>
        )}
        {canConfirm && (
          <button
            type="submit"
            id="handoff-complete"
            ref={notice?.confirmOnly ? submit : undefined}
            className={notice?.confirmOnly ? undefined : "secondary"}
            disabled={busy !== null}
          >
            {t(busy === "resume" && notice?.confirmOnly ? "pending" : "manualDone")}
          </button>
        )}
      </div>
      {/* The answer comes first. A note for the agent is optional, below it. */}
      {!tabRead && !notice?.terminal && (
        <details
          className="disclosure"
          open={Boolean(note)}
          onToggle={(event) => {
            if (event.currentTarget.open)
              submit.current?.form?.scrollIntoView({ block: "nearest" });
          }}
        >
          <summary id="takeover-note-label">
            <Icon name="chevronRight" size={16} />
            {t("takeoverNoteLabel")}
          </summary>
          <textarea
            id="takeover-note"
            aria-labelledby="takeover-note-label"
            aria-describedby="takeover-note-help"
            rows={2}
            autoComplete="off"
            maxLength={DECLINE_NOTE_MAX}
            value={note}
            disabled={busy !== null}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t("takeoverNoteExample")}
          />
          <p id="takeover-note-help" className="hint">
            {t("takeoverNoteHelp")}
          </p>
        </details>
      )}
    </form>
  );
}
