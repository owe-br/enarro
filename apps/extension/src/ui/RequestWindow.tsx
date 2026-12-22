import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { McpHold } from "@enarro/shared";
import { z } from "zod";
import type en from "../i18n/locales/en.json";
import {
  offersSiteTabs,
  planWords,
  RunSchema,
  startSource,
  type AgentRun,
} from "../shared/agent.ts";
import { McpUiStateSchema, type McpUiState } from "../shared/mcp.ts";
import type { Recording } from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import { originPermission, SITE_TAB_PERMISSION } from "../modules/browser/safety.ts";
import { getRecording } from "../modules/recording/store.ts";
import { agentErrorKey } from "./agentError.ts";
import { Mark } from "./Brand.tsx";
import { Icon } from "./Icon.tsx";
import { allowSitesLabel, holdLine, holdSites, requestFrom } from "./McpPanel.tsx";
import { libraryUrl } from "./navigation.ts";
import type { PasswordRow } from "./passwords.ts";
import { PlanPasswords } from "./PlanPasswords.tsx";
import { RecordingItem } from "./RecordingItem.tsx";
import { requestStage, type RequestEntry } from "./requestStage.ts";
import { FoldedSteps } from "./RunTrail.tsx";
import { SaveButton } from "./SaveButton.tsx";
import { SiteChips } from "./SiteChips.tsx";
import { askPlanAccess, startPlan } from "./startPlan.ts";
import { stepDisplay } from "./stepDisplay.ts";
import { useAct } from "./useAct.ts";
import { usePermission } from "./usePermission.ts";

type ErrorKey = keyof typeof en;

interface View {
  mcp: McpUiState;
  entry?: RequestEntry;
  run: AgentRun | null;
  recording?: Recording;
}

/**
 * One AI app's request in a window of its own, over whatever the person is doing: the one decision
 * it waits for, and nothing else. It closes by itself once Enarro can go on.
 */
export function RequestWindow({ requestId }: { requestId: string | undefined }) {
  const { t } = useTranslation("mcp");
  const [view, setView] = useState<View | null>(null);
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const decided = useRef(false);

  const refresh = useCallback(async () => {
    const current = ++version.current;
    try {
      const [mcp, run] = await Promise.all([
        request({ target: "mcp", type: "status" }, McpUiStateSchema),
        request({ target: "agent", type: "status" }, RunSchema.nullable()),
      ]);
      const entry = mcp.requests.find((item) => item.request.requestId === requestId);
      const recordingId = entry?.status.recordingId;
      const recording = recordingId ? await getRecording(recordingId) : undefined;
      if (current !== version.current) return;
      setView({ mcp, entry, run: run?.mcpRequestId === requestId ? run : null, recording });
      setFailed(false);
    } catch {
      if (current === version.current) setFailed(true);
    }
  }, [requestId]);

  useEffect(() => {
    const initial = setTimeout(() => void refresh(), 0);
    const changed = (message: unknown) => {
      if (z.object({ target: z.literal("ui") }).safeParse(message).success) void refresh();
      return false;
    };
    chrome.runtime.onMessage.addListener(changed);
    return () => {
      clearTimeout(initial);
      chrome.runtime.onMessage.removeListener(changed);
    };
  }, [refresh]);

  const stage = view && requestStage(view.entry, view.run);
  useEffect(() => {
    if (!stage) return;
    if (stage === "site" || stage === "plan" || stage === "save") decided.current = true;
    // Once the person decided here, the work goes on elsewhere.
    else if (decided.current && (stage === "working" || stage === "over")) window.close();
    // Focus the question, never a button: this window can open while the person is typing.
    document.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }, [stage]);

  if (failed)
    return (
      <Frame
        heading={t("loadFailed")}
        actions={
          <button type="button" onClick={() => void refresh()}>
            {t("retry")}
          </button>
        }
      />
    );
  if (!view || !stage) return <Frame heading={t("state_getting_ready")} />;
  const { entry, run, mcp, recording } = view;
  if (!entry || stage === "gone") {
    if (entry && mcp.connection !== "connected")
      return (
        <Frame entry={entry} heading={t("appOffline")} actions={<CloseButton />}>
          <p>{t("statusWaiting")}</p>
        </Frame>
      );
    return (
      <Frame entry={entry} heading={t("requestGone")} actions={<CloseButton />}>
        <p>{t(entry ? "notOwned" : "requestMissing")}</p>
      </Frame>
    );
  }
  if (stage === "site" && entry.hold?.reason === "site-access")
    return <AllowSites entry={entry} hold={entry.hold} onChange={refresh} />;
  if (stage === "plan" && run)
    return <ApprovePlan key={run.id} entry={entry} run={run} onChange={refresh} />;
  if (stage === "save" && recording)
    return <AllowSave entry={entry} mcp={mcp} recording={recording} onChange={refresh} />;
  if (stage === "wait")
    return (
      <Frame
        entry={entry}
        heading={t("state_getting_ready")}
        actions={<Decline entry={entry} onChange={refresh} />}
      />
    );
  if (stage === "over")
    return (
      <Frame entry={entry} heading={t(`state_${entry.status.state}`)} actions={<CloseButton />} />
    );
  return <FinishInChat entry={entry} run={run} onChange={refresh} />;
}

function Frame({
  entry,
  heading,
  actions,
  children,
}: {
  entry?: RequestEntry;
  heading: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation("mcp");
  const title = entry?.request.title;
  return (
    <main className="request-window" data-request-id={entry?.request.requestId}>
      <div className="request-body">
        <p className="request-from">
          <Mark />
          {entry ? requestFrom(entry.request, t) : "Enarro"}
        </p>
        <div className="stack-tight">
          <h1 tabIndex={-1}>{heading}</h1>
          {title && <p className="request-title">{title}</p>}
        </div>
        {children}
      </div>
      {actions && <footer className="request-actions">{actions}</footer>}
    </main>
  );
}

function CloseButton() {
  const { t } = useTranslation("mcp");
  return (
    <button className="secondary" type="button" onClick={() => window.close()}>
      {t("closeWindow")}
    </button>
  );
}

/** Retires the request. The AI app hears that the person said no, and nothing is recorded. */
function Decline({ entry, onChange }: { entry: RequestEntry; onChange: () => Promise<void> }) {
  const { t } = useTranslation("mcp");
  const [failed, setFailed] = useState(false);
  const { busy, act } = useAct(onChange, (key) => setFailed(key !== null));
  return (
    <>
      <button
        className="secondary"
        type="button"
        data-action="decline-request"
        disabled={busy !== null}
        onClick={() =>
          void act("decline", async () => {
            const { requestId } = entry.request;
            await request({ target: "mcp", type: "cancel-request", requestId }, McpUiStateSchema);
            window.close();
          })
        }
      >
        {t(busy ? "stopping" : "cancelRequest")}
      </button>
      {failed && (
        <p role="alert" className="feedback error">
          {t("actionFailed")}
        </p>
      )}
    </>
  );
}

function AllowSites({
  entry,
  hold,
  onChange,
}: {
  entry: RequestEntry;
  hold: Extract<McpHold, { reason: "site-access" }>;
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation("mcp");
  const { origins } = hold;
  const [asking, setAsking] = useState(false);
  const [denied, setDenied] = useState(false);
  return (
    <Frame
      entry={entry}
      heading={t("allowSitesHeading", { count: origins.length, site: holdSites(hold) })}
      actions={
        <>
          <button
            type="button"
            data-action="allow-site"
            disabled={asking}
            onClick={() => {
              setAsking(true);
              // The request goes on by itself when Chrome reports the new access.
              void chrome.permissions
                .request({ origins: origins.map(originPermission) })
                .then(
                  (granted) => setDenied(!granted),
                  () => setDenied(true),
                )
                .finally(() => setAsking(false));
            }}
          >
            <Icon name="globe" size={18} />
            {asking ? t("allowingSites") : allowSitesLabel(hold, t)}
          </button>
          <Decline entry={entry} onChange={onChange} />
        </>
      }
    >
      {origins.length > 1 && <SiteChips origins={origins} />}
      <p>{t("noticeSiteBody")}</p>
      {denied && (
        <p role="alert" className="feedback error">
          {t("siteRefused")}
        </p>
      )}
    </Frame>
  );
}

function ApprovePlan({
  entry,
  run,
  onChange,
}: {
  entry: RequestEntry;
  run: AgentRun;
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation("mcp");
  const { t: appT } = useTranslation();
  const [typed, setTyped] = useState<PasswordRow[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [refused, setRefused] = useState<"planAccessRefused" | "siteTabsRefused" | null>(null);
  const { busy, act } = useAct(onChange, setError);
  const [navigationAllowed] = usePermission(SITE_TAB_PERMISSION);
  const { language, allowedOrigins } = run.draft;
  const manual = run.manualSteps;
  const mine = (manual?.setup.length ?? 0) + (manual?.plan.length ?? 0);
  const before = run.setup.filter((_, index) => !manual?.setup.includes(index + 1));
  const during = run.plan.filter(
    (_, index) => run.consequentialSteps.includes(index + 1) && !manual?.plan.includes(index + 1),
  );
  // A refusal leaves the new tabs to the person, so the next press can still start the video.
  const followSiteTabs = offersSiteTabs(run) && refused !== "siteTabsRefused";
  const starting = busy === "start" || run.status === "starting";
  const approve = t("approvePlan");
  const problem = error ?? (run.error ? agentErrorKey(run.error) : null);

  function start(): void {
    void act("start", async () => {
      setRefused(null);
      if (!(await askPlanAccess(run, followSiteTabs))) {
        const sites = await chrome.permissions.contains({
          origins: allowedOrigins.map(originPermission),
        });
        setRefused(followSiteTabs && sites ? "siteTabsRefused" : "planAccessRefused");
        return;
      }
      await startPlan(run, { source: startSource(run), followSiteTabs, typed, picked });
    });
  }

  return (
    <Frame
      entry={entry}
      heading={t("approveHeading")}
      actions={
        <>
          <button
            className="record"
            type="button"
            data-action="approve-plan"
            disabled={busy !== null || starting}
            onClick={start}
          >
            <span className="state-mark" aria-hidden="true" />
            {starting ? appT("starting") : approve}
          </button>
          <Decline entry={entry} onChange={onChange} />
        </>
      }
    >
      {!entry.owned && <p>{t("appLeft")}</p>}
      {before.length + during.length > 0 && (
        <section className="request-acts">
          <h2>{t("approveActs")}</h2>
          <ActList label={appT("planSetupHeading")} steps={before} language={language} />
          <ActList label={appT("planVideoHeading")} steps={during} language={language} />
        </section>
      )}
      {mine > 0 && <p>{appT("planAssigned", { count: mine })}</p>}
      {run.opens === "popup" && <p>{appT("planReviewPopup")}</p>}
      <div className="stack-tight">
        <p className="start-label">{appT("planSites")}</p>
        <SiteChips origins={allowedOrigins} />
      </div>
      <details className="earlier-plan">
        <summary>
          <Icon name="chevronRight" size={16} />
          {t("seePlan", { count: run.setup.length + run.plan.length })}
        </summary>
        <FoldedSteps setup={run.setup} steps={run.plan} language={language} />
      </details>
      <PlanPasswords
        runId={run.id}
        origins={allowedOrigins}
        said={planWords(run)}
        typed={typed}
        onType={setTyped}
        picked={picked}
        onPick={setPicked}
        appLogins={entry.request.logins}
        busy={busy}
        act={act}
      />
      {followSiteTabs && navigationAllowed === false && <p className="hint">{t("siteTabsAsk")}</p>}
      {refused && (
        <p role="alert" className="feedback error">
          {t(refused, { approve })}
        </p>
      )}
      {problem && (
        <p role="alert" className="feedback error">
          {appT(problem, {
            sites: allowedOrigins.map((origin) => new URL(origin).host).join(", "),
            start: approve,
          })}
        </p>
      )}
      <OpenChat entry={entry} run={run} quiet label={t("changeInChat")} />
    </Frame>
  );
}

/** The steps that act as the person, by their short titles. The full text is in the plan below. */
function ActList({
  label,
  steps,
  language,
}: {
  label: string;
  steps: readonly string[];
  language: string;
}) {
  if (!steps.length) return null;
  return (
    <div className="stack-tight">
      <p className="hint">{label}</p>
      <ul lang={language}>
        {steps.map((step, index) => (
          <li key={index}>{stepDisplay(step).title}</li>
        ))}
      </ul>
    </div>
  );
}

/** The video may show a password Enarro typed, or the person never let AI apps save on their own. */
function AllowSave({
  entry,
  mcp,
  recording,
  onChange,
}: {
  entry: RequestEntry;
  mcp: McpUiState;
  recording: Recording;
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation("mcp");
  return (
    <Frame
      entry={entry}
      heading={t(entry.passwordRecorded ? "reviewVideo" : "allowSaveHeading")}
      actions={
        <>
          <SaveButton entry={entry} mcp={mcp} onChange={onChange} />
          <button className="secondary" type="button" onClick={() => window.close()}>
            {t("notNow")}
          </button>
        </>
      }
    >
      <p>{t(entry.passwordRecorded ? "reviewVideoHelp" : "allowSaveHelp")}</p>
      <RecordingItem recording={recording} mode="review" onChange={onChange} />
    </Frame>
  );
}

/** What only the chat can do: answer the agent, change the plan, or help a run that is going on. */
function FinishInChat({
  entry,
  run,
  onChange,
}: {
  entry: RequestEntry;
  run: AgentRun | null;
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation("mcp");
  const { t: appT } = useTranslation();
  const { hold, status } = entry;
  const question =
    status.state === "question"
      ? run?.chat.findLast((item) => item.role === "agent")?.text
      : undefined;
  const heading = status.state === "awaiting_user" ? t("needsYou") : t(`state_${status.state}`);
  return (
    <Frame
      entry={entry}
      heading={heading}
      actions={
        <>
          {hold?.reason === "no-ai" ? (
            <a
              className="button"
              href={libraryUrl("#settings/ai")}
              target="_blank"
              rel="noreferrer"
            >
              {appT("openAiSettings")}
            </a>
          ) : (
            <OpenChat entry={entry} run={run} label={t("openChat")} />
          )}
          <Decline entry={entry} onChange={onChange} />
        </>
      }
    >
      {hold && <p>{holdLine(hold, t)}</p>}
      {question && (
        <p className="agent-message" lang={run?.draft.language}>
          {question}
        </p>
      )}
    </Frame>
  );
}

/** Opens the side panel in the browser window the request works in. This window has no panel. */
function OpenChat({
  entry,
  run,
  label,
  quiet = false,
}: {
  entry: RequestEntry;
  run: AgentRun | null;
  label: string;
  quiet?: boolean;
}) {
  const tabId = run?.tabId;
  const [windowId, setWindowId] = useState<number>();
  // Known before the press, because Chrome opens the panel only inside it.
  useEffect(() => {
    void (async () => {
      const tab = tabId === undefined ? null : await chrome.tabs.get(tabId).catch(() => null);
      const id =
        tab?.windowId ?? (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id;
      setWindowId(id);
    })().catch(() => undefined);
  }, [tabId]);

  async function open(id: number): Promise<void> {
    await chrome.sidePanel.open({ windowId: id });
    await chrome.windows.update(id, { focused: true });
    const { requestId } = entry.request;
    if (entry.status.state === "awaiting_user")
      await request({ target: "mcp", type: "use-request", requestId }, McpUiStateSchema);
    window.close();
  }

  return (
    <button
      className={quiet ? "text-action" : undefined}
      type="button"
      data-action="open-chat"
      disabled={windowId === undefined}
      onClick={() => {
        if (windowId !== undefined) void open(windowId).catch(() => undefined);
      }}
    >
      <Icon name="messageCircle" size={18} />
      {label}
    </button>
  );
}
