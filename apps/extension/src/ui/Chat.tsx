import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { OriginSchema, requestOrigins, type McpRequestView } from "@enarro/shared";
import {
  VideoTemplateIdSchema,
  videoTemplateText,
  type VideoTemplateId,
} from "@enarro/shared/templates";
import type en from "../i18n/locales/en.json";
import {
  CHAT_DISMISSED_KEY,
  AiSettingsSchema,
  connectionOrigin,
  isRunActive,
  RunSchema,
  canConfirmStep,
  waitsForPerson,
  type AgentRun,
  type AiSettings,
  type ChatEntry,
} from "../shared/agent.ts";
import { McpUiStateSchema } from "../shared/mcp.ts";
import { isSignInProvider, providerKind, type ProviderId } from "../shared/providers.ts";
import { request } from "../shared/request.ts";
import { originPermission } from "../modules/browser/safety.ts";
import type { Workspace } from "./App.tsx";
import { AiSetup } from "./AiSetup.tsx";
import {
  agentErrorFix,
  agentErrorKey,
  runErrorKey,
  runLimits,
  type AgentErrorFix,
} from "./agentError.ts";
import { CopyButton } from "./CopyButton.tsx";
import { EngineMenu, ReconnectPlan, selectSavedAi } from "./EngineMenu.tsx";
import { allowSitesLabel, holdLine, requestFrom } from "./McpPanel.tsx";
import { agentStatusKeys, formatTimestamp, providerName } from "./format.ts";
import { Icon } from "./Icon.tsx";
import { Avatar, Conversation, Message } from "./Conversation.tsx";
import { ActionCard, HandoffReply, PlanCard } from "./PlanCard.tsx";
import { RecordingItem } from "./RecordingItem.tsx";
import { waitsForSave } from "./requestStage.ts";
import { GoToRunPage, PickCard } from "./RunWindow.tsx";
import { SaveButton } from "./SaveButton.tsx";
import { libraryUrl } from "./navigation.ts";
import { PlanSteps } from "./PlanSteps.tsx";
import { RunSummary, RunTrail, useJournal, WaitClock } from "./RunTrail.tsx";
import { stepDisplay } from "./stepDisplay.ts";
import { actionLog, failedAction, inSetup, planProgress, runRows, runSummary } from "./trail.ts";
import { usePreferences } from "./usePreferences.ts";
import { TemplateBrief, TemplateCards, TemplateCheck } from "./VideoTemplates.tsx";

type TranslationKey = keyof typeof en;
const DRAFT_KEY = "enarro-chat-draft";
const TEMPLATE_KEY = "enarro-chat-template";
const GOAL_DRAFT_KEY = "enarro-plan-goal-draft";
// "Near the bottom": within about three lines, so a reader scrolled up is never pulled down.
const FOLLOW_SLACK_PX = 96;

/** A card that waits for the person; the thread always brings it into view. */
function waitingCard(run: AgentRun | null): string {
  if (run?.status === "starting" && run.source === "display" && run.recordingId)
    return `${run.id}:pick`;
  return run && ["question", "approval", "action", "takeover"].includes(run.status)
    ? [run.id, run.status, run.pending?.id ?? run.handoffId ?? ""].join(":")
    : "";
}

function isUnsent(entry: ChatEntry): entry is Extract<ChatEntry, { role: "user" }> {
  return entry.role === "user" && entry.unsent === true;
}

function nearBottom(): boolean {
  return innerHeight + scrollY >= document.documentElement.scrollHeight - FOLLOW_SLACK_PX;
}

/** A card the person must answer glides in; rows that follow the reader land at once. */
function scrollToLatest(smooth: boolean, showReason = false): void {
  // A narrow panel may only fit half the card. Start with the reason, not the reply box.
  const card = showReason ? document.getElementById("handoff-heading")?.closest("article") : null;
  const bar = card && document.querySelector(".live-bar");
  window.scrollTo({
    top:
      card && bar
        ? scrollY + card.getBoundingClientRect().top - bar.getBoundingClientRect().bottom
        : document.documentElement.scrollHeight,
    behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto",
  });
}

function hostOf(url: string | undefined): string | null {
  const origin = OriginSchema.safeParse(url);
  return origin.success ? new URL(origin.data).host : null;
}

/** The panel's home: describe the video, answer, approve the plan, watch it record. */
export function Chat({
  workspace,
  newVideoPending = false,
  onNewVideoHandled,
}: {
  workspace: Workspace;
  newVideoPending?: boolean;
  onNewVideoHandled?: () => void;
}) {
  const { t } = useTranslation();
  const { t: providerT } = useTranslation("providers");
  const { t: mcpT } = useTranslation("mcp");
  const regional = usePreferences();
  const { run, recordings, status, mcp, refresh } = workspace;
  const target = status.target;
  const currentOrigin = OriginSchema.safeParse(target?.url).data ?? null;
  const [text, setText] = useState("");
  const [template, setTemplate] = useState<VideoTemplateId | null>(null);
  const [goalEdit, setGoalEdit] = useState<{
    id: string;
    value: string;
    reviewedAt: number;
    handoffId?: string;
  } | null>(null);
  const [ais, setAis] = useState<AiSettings>({ active: null, saved: [] });
  const [aiKnown, setAiKnown] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const newChat = useRef<HTMLDialogElement>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const changeHintId = useId();
  // The plan whose "Change the plan" was pressed, until something is typed: an example sits above the box.
  const [changeHintFor, setChangeHintFor] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<TranslationKey | null>(null);
  // Newer content arrived below while the reader was scrolled up.
  const [behind, setBehind] = useState(false);
  const busyRef = useRef<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const composer = useRef<HTMLDivElement>(null);
  const draftLoaded = useRef(false);
  const atBottom = useRef(true);
  const cardShown = useRef("");

  const readAi = useCallback(async () => {
    try {
      setAis(await request({ target: "agent", type: "settings" }, AiSettingsSchema));
    } catch {
      /* The setup screen reads the same settings and says why it failed. */
    }
    setAiKnown(true);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void readAi(), 0);
    void chrome.storage.local
      .get([DRAFT_KEY, TEMPLATE_KEY])
      .then((saved: Record<string, unknown>) => {
        const value = saved[DRAFT_KEY];
        if (!draftLoaded.current) {
          if (typeof value === "string") setText(value);
          setTemplate(VideoTemplateIdSchema.safeParse(saved[TEMPLATE_KEY]).data ?? null);
        }
        draftLoaded.current = true;
      });
    const dismissedChanged = (value: unknown) =>
      setDismissed(typeof value === "string" ? value : null);
    const changed = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (CHAT_DISMISSED_KEY in changes) dismissedChanged(changes[CHAT_DISMISSED_KEY].newValue);
    };
    chrome.storage.session.onChanged.addListener(changed);
    void chrome.storage.session
      .get(CHAT_DISMISSED_KEY)
      .then((saved) => dismissedChanged(saved[CHAT_DISMISSED_KEY]));
    return () => {
      clearTimeout(timer);
      chrome.storage.session.onChanged.removeListener(changed);
    };
  }, [readAi]);

  // Typed words survive closing the panel and every error.
  useEffect(() => {
    if (!draftLoaded.current) return;
    const timer = setTimeout(
      () => void chrome.storage.local.set({ [DRAFT_KEY]: text, [TEMPLATE_KEY]: template }),
      300,
    );
    return () => clearTimeout(timer);
  }, [text, template]);

  // The AI new recordings use, and every one that can plan now (a plan still signed in).
  const provider = ais.saved.find((item) => item.provider === ais.active) ?? null;
  const readyAis = ais.saved.filter((item) => item.signedIn !== false);

  /** A tile in the AI popover: one of the saved AIs. */
  async function switchAi(to: ProviderId): Promise<void> {
    const saved = readyAis.find((item) => item.provider === to);
    if (!saved) throw new Error("agent-provider-required");
    await selectSavedAi(saved, activeRun?.id);
    await readAi();
  }

  const shown = run && (isRunActive(run) || run.id !== dismissed) ? run : null;
  const appEntry = mcp?.requests.find((entry) => entry.request.requestId === shown?.mcpRequestId);
  const picking = shown?.status === "starting" && shown.source === "display" && shown.recordingId;
  const recording = recordings.find((row) => row.id === shown?.recordingId);
  const needsSaveChoice =
    shown?.status === "complete" &&
    recording?.status === "complete" &&
    appEntry &&
    waitsForSave(appEntry);
  // Before Start the run has no recording yet; a recording already running is the one it uses.
  const planRecording = recording ?? recordings.find((row) => row.status === "recording");
  // A ChatGPT sign-in OpenAI stopped renewing opens the setup, where Sign in again is.
  const aiReady = provider !== null && provider.signedIn !== false;
  const requests =
    mcp?.requests.filter((entry) => entry.owned && entry.status.state === "awaiting_user") ?? [];
  // The run's logged steps, read again as the run and its video change.
  const entries = useJournal(
    shown?.recordingId ?? null,
    [shown?.updatedAt, recording?.updatedAt, recording?.status].join(":"),
  );
  const rows = runRows(shown?.setupLog ?? [], entries, t);
  const signedIn = provider !== null && providerKind(provider) === "sign-in";
  const failed = shown && failedAction(shown, entries);
  const setupCause =
    shown?.setupCause ??
    (shown?.error === "agent-setup-failed" && failed?.error === "browser-control"
      ? "browser-control"
      : undefined);
  const errorCode = shown?.modelLimit?.code ?? setupCause ?? shown?.error;
  const canReconnect =
    shown?.failedProvider === provider?.provider &&
    (errorCode === "model-unavailable" ||
      errorCode === "model-timeout" ||
      errorCode === "model-auth");
  const runError = errorCode ? runErrorKey(errorCode, signedIn) : null;
  // A plan that stopped before its video recorded anything can go again as it was approved.
  const canRetry = Boolean(
    shown &&
    (shown.status === "failed" || shown.status === "stopped") &&
    shown.recordingId === null &&
    !shown.mcpRequestId &&
    shown.title &&
    shown.plan.length,
  );
  const limitError = runError === "agentModelQuota" || runError === "agentModelRateLimited";
  const enginePopoverId = useId();

  function runErrorText(run: AgentRun, key: TranslationKey): string {
    if (run.expiredBudget) {
      const reason = t(
        run.expiredBudget === "total" ? "wallTimeExpired" : "workTimeExpired",
        runLimits(regional.language),
      );
      return run.recordingId ? reason : `${reason} ${t("agentModelLimitNoVideo")}`;
    }
    if (key === "agentModelEmpty" && recording?.bytes) return t("agentModelEmptyVideo");
    if (!limitError) {
      const description =
        key === "agentModelUnavailable" && run.failedProvider
          ? t(errorCode === "model-timeout" ? "providerTimeout" : "providerNoAnswer", {
              provider: providerName(run.failedProvider, t),
            })
          : t(key, runLimits(regional.language));
      return setupCause ? `${description} ${t("agentModelLimitNoVideo")}` : description;
    }
    const { provider, resetAtMs } = run.modelLimit ?? {};
    const reason = provider
      ? t(key === "agentModelQuota" ? "agentNamedModelQuota" : "agentNamedModelRateLimited", {
          provider: providerName(provider, t),
        })
      : t(key);
    const reset =
      resetAtMs === undefined
        ? ""
        : t("agentModelLimitReset", {
            time: formatTimestamp(resetAtMs, regional.formatLocale, regional.timeZone),
          });
    return [reason, run.recordingId === null ? t("agentModelLimitNoVideo") : "", reset]
      .filter(Boolean)
      .join(" ");
  }
  const unsent = shown && waitsForPerson(shown) ? shown.chat.find(isUnsent) : undefined;

  // Signing in to Enarro AI ends in another tab. Until the AI is ready, read it again each time
  // the worker reports a change, so Send does not keep opening a setup card that is already done.
  useEffect(() => {
    const changed = (message: unknown) => {
      const event = z.object({ target: z.literal("ui"), type: z.string() }).safeParse(message);
      if (event.success && (!aiReady || event.data.type === "ai-changed")) void readAi();
      return false;
    };
    chrome.runtime.onMessage.addListener(changed);
    return () => chrome.runtime.onMessage.removeListener(changed);
  }, [aiReady, readAi]);

  // A thread opens at its newest entry: the reader starts out following, so the first content
  // scrolls to the end. Only the reader's own scroll or a resize says they moved up.
  useEffect(() => {
    const measure = () => {
      atBottom.current = nearBottom();
      if (atBottom.current) setBehind(false);
    };
    addEventListener("scroll", measure, { passive: true });
    addEventListener("resize", measure);
    return () => {
      removeEventListener("scroll", measure);
      removeEventListener("resize", measure);
    };
  }, []);

  // The dock changes height when a phase opens. Keep the latest action visible even when
  // descriptions, validation feedback or a delayed tab title move it after the first paint.
  const hasPlan = Boolean(shown?.plan.length);
  useEffect(() => {
    const bar = composer.current;
    const thread = bar?.previousElementSibling;
    if (!hasPlan || !bar || !thread) return;
    const html = document.documentElement;
    const observer = new ResizeObserver(() => {
      html.style.setProperty("--composer-space", `${bar.offsetHeight}px`);
      if (atBottom.current && !thread.querySelector(".run-history[open]"))
        scrollToLatest(false, true);
    });
    observer.observe(bar);
    observer.observe(thread);
    return () => {
      observer.disconnect();
      html.style.removeProperty("--composer-space");
    };
  }, [hasPlan]);

  // New rows follow only a reader already near the bottom; anyone scrolled up gets Jump to latest.
  // A question, plan or approval always comes into view, so Start and Allow never wait below.
  const card = needsSaveChoice ? `${shown.id}:save` : waitingCard(shown);
  const latest = shown
    ? [
        shown.id,
        shown.chat.length,
        shown.status,
        shown.pending?.id,
        shown.error,
        shown.activity?.kind,
        shown.activity?.label,
        recording?.status,
        rows.length,
      ].join(":")
    : "";
  useEffect(() => {
    if (!latest) return;
    const frame = requestAnimationFrame(() => {
      const arrived = card !== "" && card !== cardShown.current;
      cardShown.current = card;
      // Only a scroll or resize measures the reader, so a long thread replaced by a short one
      // (a new chat) left them "above" an end that is now on screen. Nothing below, no Jump.
      if (nearBottom()) {
        atBottom.current = true;
        setBehind(false);
      }
      if (!arrived && !atBottom.current) {
        setBehind(true);
        return;
      }
      scrollToLatest(arrived && !hasPlan, arrived);
      // A pressed Start or Allow leaves with its card and drops focus on the page. Pick it up at
      // the reply box, or else at the newest card's heading, never on an action button.
      if (document.activeElement !== document.body) return;
      const headings = document.querySelectorAll<HTMLElement>('.thread h2[tabindex="-1"]');
      const next =
        input.current?.disabled === false ? input.current : headings[headings.length - 1];
      next?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [latest, card, hasPlan]);

  async function act(name: string, work: () => Promise<void>): Promise<void> {
    if (busyRef.current && name !== "stop") return;
    busyRef.current = name;
    setBusy(name);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(agentErrorKey(cause));
    } finally {
      busyRef.current = null;
      setBusy(null);
      await refresh();
    }
  }

  function serviceOrigin(): string {
    if (!provider) throw new Error("agent-provider-required");
    return connectionOrigin(provider);
  }

  function plan(goal: string, task?: McpRequestView): void {
    // A goal edited after a run keeps that run's kind of video.
    const kind = goalEdit ? shown?.template : template;
    // An AI app's request with a site is planned on that site, whatever tab the person is on, so
    // Chrome is asked for every site it names in this one click.
    const origins = task?.site ? requestOrigins(task) : currentOrigin && [currentOrigin];
    if (!origins) {
      setError("chatTabRequired");
      return;
    }
    if (!aiReady) {
      // The AI choice lives in the welcome, so a finished chat steps aside for it. The text stays.
      if (shown && !isRunActive(shown)) {
        setDismissed(shown.id);
        void chrome.storage.session.set({ [CHAT_DISMISSED_KEY]: shown.id });
      }
      setSetupOpen(true);
      return;
    }
    void act("send", async () => {
      // Permission first: the click's user gesture must reach Chrome's prompt.
      const granted = await chrome.permissions.request({
        origins: [serviceOrigin(), ...origins].map(originPermission),
      });
      if (!granted) throw new Error("browser-permission");
      if (task)
        await request(
          { target: "mcp", type: "use-request", requestId: task.requestId },
          McpUiStateSchema,
        );
      await request(
        {
          target: "agent",
          type: "plan",
          draft: {
            goal,
            instructions: task?.instructions ?? "",
            allowedOrigins: origins,
            language: regional.language,
          },
          ...(task ? { mcpRequestId: task.requestId } : {}),
          ...(!task && kind ? { template: kind } : {}),
          includeSavedInstructions: true,
        },
        RunSchema,
      );
      if (goalEdit && shown?.id === goalEdit.id) closeGoal();
      else if (!task) {
        setText("");
        setTemplate(null);
      }
      await chrome.storage.session.remove(CHAT_DISMISSED_KEY);
      setDismissed(null);
    });
  }

  /** The same plan back on its card, with the AI in use now, after the person fixed what stopped it. */
  function retry(run: AgentRun): void {
    void act("send", async () => {
      const granted = await chrome.permissions.request({
        origins: [serviceOrigin(), ...run.draft.allowedOrigins].map(originPermission),
      });
      if (!granted) throw new Error("browser-permission");
      await request(
        {
          target: "agent",
          type: "plan",
          draft: run.draft,
          includeSavedInstructions: run.includeSavedInstructions ?? true,
          retry: run.id,
        },
        RunSchema,
      );
    });
  }

  /** Asked in the click. Once Chrome allows them, the AI app's request begins again on its own. */
  function allowSites(origins: readonly string[]): void {
    void act("allow", async () => {
      const granted = await chrome.permissions.request({
        origins: origins.map(originPermission),
      });
      if (!granted) throw new Error("browser-permission");
    });
  }

  function send(): void {
    if (busyRef.current || shown?.status === "planning") return;
    if (text.trim().length > 4000) {
      setError("agentPlanTooLong");
      return;
    }
    const message = text.trim();
    if (!message) {
      input.current?.focus();
      return;
    }
    if (shown && waitsForPerson(shown)) {
      const id = shown.id;
      setChangeHintFor(null);
      void act("send", async () => {
        await request(
          { target: "agent", type: "reply", id, reviewedAt: shown.updatedAt, message },
          RunSchema,
        );
        setText("");
      });
      return;
    }
    plan(message);
  }

  /** Ends the thread and returns to the welcome. A goal goes into the box to plan it again. */
  function startOver(goal?: string): void {
    const current = shown;
    void act("stop", async () => {
      if (current && isRunActive(current))
        await request({ target: "agent", type: "stop", id: current.id }, RunSchema);
      if (current) {
        await chrome.storage.session.set({ [CHAT_DISMISSED_KEY]: current.id });
        setDismissed(current.id);
      }
      if (goal !== undefined) setText(goal);
      requestAnimationFrame(() => input.current?.focus());
    });
  }

  /** The template's words start the request, and leave with it. Words the person typed stay. */
  function pickTemplate(id: VideoTemplateId | null): void {
    const untouched =
      !text.trim() ||
      VideoTemplateIdSchema.options.some(
        (other) => videoTemplateText(other, regional.language).starter.trim() === text.trim(),
      );
    setTemplate(id);
    if (untouched) setText(id ? videoTemplateText(id, regional.language).starter : "");
    if (!id) return;
    requestAnimationFrame(() => {
      const field = input.current;
      field?.focus();
      field?.setSelectionRange(field.value.length, field.value.length);
    });
  }

  function stopRun(id: string): void {
    void act("stop", async () => {
      await request({ target: "agent", type: "stop", id }, RunSchema);
    });
  }

  /** A reply sent as it is: a choice the person picked, or a failed reply going again. */
  function answer(id: string, message: string, replaceGoal?: true): void {
    void act("send", async () => {
      await request(
        { target: "agent", type: "reply", id, reviewedAt: shown?.updatedAt, message, replaceGoal },
        RunSchema,
      );
    });
  }

  /** The goal goes back in the box; the person reads it over and sends it when ready. */
  function planAgain(goal: string): void {
    setText(goal);
    requestAnimationFrame(() => input.current?.focus());
  }

  /** The box is for changes while a plan waits: the cursor goes there, with an example to follow. */
  function changePlan(): void {
    // The example must be in the page before the cursor lands, or a screen reader skips it.
    flushSync(() => setChangeHintFor(shown?.id ?? null));
    input.current?.focus();
  }

  function editStep(part: "setup" | "plan", step: number, remove: boolean): void {
    const section = t(part === "setup" ? "planSetupHeading" : "planVideoHeading");
    const line = t(remove ? "removePlanStep" : "editPlanStep", { section, step });
    // The draft remains editable. Several changes can go to the planner in a single reply.
    setText((draft) => (draft ? `${draft}\n${line}` : line));
    setChangeHintFor(null);
    requestAnimationFrame(() => {
      const field = input.current;
      field?.focus();
      if (field) field.setSelectionRange(field.value.length, field.value.length);
    });
  }

  async function assignStep(part: "setup" | "plan", step: number, manual: boolean): Promise<void> {
    if (!shown) return;
    await act("assign", async () => {
      await request(
        {
          target: "agent",
          type: "assign-step",
          id: shown.id,
          reviewedAt: shown.updatedAt,
          part,
          step,
          manual,
        },
        RunSchema,
      );
    });
  }

  function editGoal(): void {
    if (!shown) return;
    // Do not leave the agent acting while a person is rewriting its instructions.
    void act("edit", async () => {
      const run =
        shown.status === "running" || shown.status === "action"
          ? await request({ target: "agent", type: "takeover", id: shown.id }, RunSchema)
          : shown;
      const saved = await chrome.storage.session.get(GOAL_DRAFT_KEY);
      const draft = z
        .object({ id: z.string(), value: z.string().max(4000), reviewedAt: z.number() })
        .safeParse(saved[GOAL_DRAFT_KEY]);
      const restore =
        draft.success && draft.data.id === run.id && draft.data.reviewedAt === run.updatedAt;
      setGoalEdit({
        id: run.id,
        value: restore ? draft.data.value : run.draft.goal,
        reviewedAt: run.updatedAt,
        handoffId: run.handoffId,
      });
      requestAnimationFrame(() => document.getElementById("plan-goal")?.focus());
    });
  }

  function closeGoal(): void {
    setError(null);
    setGoalEdit(null);
    atBottom.current = true;
    requestAnimationFrame(() => {
      scrollToLatest(false, true);
      document.getElementById("handoff-heading")?.focus({ preventScroll: true });
    });
    void chrome.storage.session.remove(GOAL_DRAFT_KEY);
  }

  function updateGoal(): void {
    if (!shown || !goalEdit || goalEdit.id !== shown.id) return;
    const message = goalEdit.value.trim();
    if (!message) return;
    if (!isRunActive(shown)) {
      plan(message);
      return;
    }
    void act("revise", async () => {
      const id = shown.id;
      if (shown.status === "approval") {
        await request(
          {
            target: "agent",
            type: "reply",
            id,
            reviewedAt: goalEdit.reviewedAt,
            message,
            replaceGoal: true,
          },
          RunSchema,
        );
      } else {
        if (!goalEdit.handoffId || shown.handoffId !== goalEdit.handoffId)
          throw new Error("agent-not-ready");
        // Keep the goal in its editor for the next explicit planning request. The composer
        // may still hold an unrelated, unsent draft when an app starts a recording.
        await request(
          { target: "agent", type: "stop", id, handoffId: goalEdit.handoffId },
          RunSchema,
        );
        return;
      }
      closeGoal();
    });
  }

  function fixAction(fix: AgentErrorFix, goal: string): ReactNode {
    switch (fix) {
      case "ai-settings":
        return (
          <a className="button secondary small" href="#settings/ai">
            <Icon name="settings" size={16} />
            {t("openAiSettings")}
          </a>
        );
      case "sign-in":
        return (
          <a className="button secondary small" href="#settings/ai">
            <Icon name="userRound" size={16} />
            {providerT("signInAgain")}
          </a>
        );
      case "plan-again":
        return (
          <button className="secondary small" type="button" onClick={() => planAgain(goal)}>
            <Icon name="rotateCcw" size={16} />
            {t("planAgain")}
          </button>
        );
      case null:
        return null;
    }
  }

  // An MCP client's request shows whenever nothing is running, also below a finished chat.
  const toolCards = requests.map(({ request: task, autonomous, hold }) => {
    // While Enarro is preparing a request on its own, a second press would race it.
    let next: ReactNode;
    if (autonomous && hold?.reason === "site-access") {
      const { origins } = hold;
      next = (
        <button disabled={busy !== null} onClick={() => allowSites(origins)}>
          <Icon name="globe" size={18} />
          {busy === "allow" ? mcpT("allowingSites") : allowSitesLabel(hold, mcpT)}
        </button>
      );
    } else if (hold?.reason === "no-ai" && !aiReady) {
      next = (
        <a className="button" href="#settings/ai">
          {t("openAiSettings")}
        </a>
      );
    } else if ((!autonomous || hold) && (task.site || currentOrigin)) {
      next = (
        <button
          disabled={busy !== null || planRecording?.status === "recording"}
          onClick={() => plan(task.goal, task)}
        >
          {busy === "send" ? t("pending") : t("planThis")}
        </button>
      );
    }
    return (
      <AppRequest request={task} key={task.requestId} goal={task.goal}>
        {autonomous && (
          <p className="hint" role="status">
            {hold ? holdLine(hold, mcpT) : mcpT("chatGettingReady")}
          </p>
        )}
        <div className="actions">
          {next}
          <button
            className="quiet"
            disabled={busy !== null}
            onClick={() =>
              void act("decline", async () => {
                await request(
                  { target: "mcp", type: "cancel-request", requestId: task.requestId },
                  McpUiStateSchema,
                );
              })
            }
          >
            {t("decline")}
          </button>
        </div>
      </AppRequest>
    );
  });

  // Before a first video the AI is not set up yet: the welcome is the AI choice, not the question.
  const settingUp = aiKnown && (!aiReady || setupOpen);
  const activeRun = shown && isRunActive(shown) ? shown : null;
  const finished = shown !== null && !isRunActive(shown);
  // The text box belongs to starting a new video or answering/revising a waiting plan. Once a run
  // finishes, showing "Describe the video..." under a finished result looks like a reply box for
  // that video; offer New video (and the AI chip) in the footer instead.
  const composing = !shown || waitsForPerson(shown) || shown.status === "planning";
  const showFinishedBar = finished && !needsSaveChoice;
  const locked = busy !== null || shown?.status === "planning";

  useEffect(() => {
    if (!newVideoPending) return;
    onNewVideoHandled?.();
    if (!shown) {
      input.current?.focus();
      return;
    }
    if (shown.status === "planning") return;
    if (composing || showFinishedBar || needsSaveChoice) newChat.current?.showModal();
  }, [composing, needsSaveChoice, newVideoPending, onNewVideoHandled, showFinishedBar, shown]);
  const placeholder =
    shown?.status === "question"
      ? t("answerPlaceholder")
      : shown?.status === "approval"
        ? t("changesPlaceholder")
        : t("composerPlaceholder");
  // While a plan waits, the box takes changes to it, not a start.
  const showChangeHint = shown?.status === "approval" && changeHintFor === shown.id;
  const sendLabel = shown?.status === "approval" ? t("sendChange") : t("send");
  const dock = shown?.plan.length ? shown : null;
  const editingGoal = dock && goalEdit?.id === dock.id ? goalEdit : null;
  const manual = shown?.notice?.kind === "manual-step";
  const cycle = shown?.notice?.kind === "action-cycle";
  const tabRead = shown?.notice?.kind === "tab-read" ? shown.notice : null;
  const pressIssue = shown?.notice?.pressIssue;
  const helpMessage = Boolean(
    pressIssue ||
    shown?.notice?.controlIssue ||
    (shown?.message && (!shown.notice || shown.notice.kind === "agent-help")),
  );
  let handoffHeading: TranslationKey = "youHaveControl";
  if (tabRead) handoffHeading = "tabReadFailed";
  else if (cycle) handoffHeading = "navigationBlocked";
  else if (manual) handoffHeading = "yourStep";
  const working = shown !== null && ["running", "action", "takeover"].includes(shown.status);
  const progress = finished ? planProgress(shown) : null;
  const archived = Boolean(finished && dock && !editingGoal);
  const failedClick =
    failed?.kind === "click" && failed.label && failed.error === errorCode
      ? t("actionClickLabel", { control: failed.label })
      : null;
  // A pressed button is its own retry, so a local error only links to settings.
  const errorFix = error ? agentErrorFix(error) : null;
  const localFix = errorFix === "plan-again" ? null : errorFix;

  /** The thread's one announcement. While recording, the live bar speaks for the run. */
  function announcement(current: AgentRun): string {
    switch (current.status) {
      case "planning":
        return current.mcpRequestId ? mcpT("state_planning") : t("thinking");
      case "question":
        return current.error ? "" : current.message;
      case "approval":
        return current.error ? "" : t("agentApproval");
      case "starting":
        // The sharing card announces itself, and asks for a choice, not a wait.
        return picking ? "" : t("startingHeading");
      case "action":
        return t("agentAction");
      case "running":
      case "takeover":
        return "";
      default:
        return t(agentStatusKeys[current.status]);
    }
  }

  const jump = behind && (
    <button
      className="secondary small jump-latest"
      type="button"
      onClick={() => {
        scrollToLatest(true);
        setBehind(false);
      }}
    >
      <Icon name="chevronDown" size={16} />
      {t("jumpToLatest")}
    </button>
  );

  const planCard = dock && (
    <article className="plan-card run-plan" data-status={dock.status} aria-label={t("planHeading")}>
      <h2 className="sr-only" lang={dock.draft.language}>
        {dock.title ?? t("planHeading")}
      </h2>
      {editingGoal ? (
        <GoalEditor
          run={dock}
          value={editingGoal.value}
          busy={busy}
          onUpdate={updateGoal}
          onCancel={closeGoal}
          onChange={(value) => {
            const next = { ...editingGoal, value };
            setGoalEdit(next);
            void chrome.storage.session.set({ [GOAL_DRAFT_KEY]: next });
          }}
        />
      ) : (
        <>
          <button
            className="quiet plan-goal"
            type="button"
            onClick={editGoal}
            disabled={locked || dock.status === "starting"}
            title={working && dock.status !== "takeover" ? t("takeOverAndEdit") : dock.draft.goal}
          >
            <span className="sr-only">
              {t(working && dock.status !== "takeover" ? "takeOverAndEdit" : "editGoal")}:{" "}
            </span>
            <span className="goal-text" lang={dock.draft.language}>
              {dock.draft.goal}
            </span>
            <Icon name="pencil" size={16} />
          </button>
          <PlanSteps
            key={dock.id}
            run={dock}
            busy={locked}
            onAssign={assignStep}
            onEdit={editStep}
          />
        </>
      )}
    </article>
  );
  // A single AI opens the picker too, so the person can add another from the same place.
  const enginePicker = provider ? (
    <EngineMenu
      popoverId={enginePopoverId}
      own={provider}
      ready={readyAis}
      locked={!activeRun && busy === "send"}
      duringRun={activeRun !== null}
      onChanged={readAi}
      onSwitch={switchAi}
    />
  ) : (
    <a className="button quiet ai-chip" href="#settings/ai">
      <Icon name="messageCircle" size={16} />
      <span className="ai-chip-text">{t("chooseAi")}</span>
    </a>
  );
  const lastMessage = shown?.chat.at(-1);
  const messages = shown && (
    <>
      {shown.mcpRequestId && (
        <AppRequest
          request={appEntry?.request}
          title={shown.title}
          goal={shown.draft.goal}
          archived={archived}
        >
          {mcp && waitsForPerson(shown) && !appEntry?.owned && (
            <p className="hint">{mcpT("appLeft")}</p>
          )}
        </AppRequest>
      )}
      <Conversation
        run={shown}
        requestShown={Boolean(shown.mcpRequestId)}
        planShown={Boolean(dock)}
      />
      {shown.status === "question" && lastMessage?.role === "agent" && lastMessage.choices && (
        <AnswerChoices
          choices={lastMessage.choices}
          language={shown.draft.language}
          disabled={busy !== null}
          onPick={(choice) => answer(shown.id, choice)}
        />
      )}
    </>
  );

  return (
    <div className="chat">
      {shown && (composing || showFinishedBar || needsSaveChoice) && (
        <dialog key={shown.id} ref={newChat} className="new-chat" aria-labelledby="new-chat-title">
          <h2 id="new-chat-title">{t("newChatTitle")}</h2>
          <p>{t(waitsForPerson(shown) ? "newChatStop" : "newChatSaved")}</p>
          {text.trim() && <p>{t("newChatDraft")}</p>}
          <div className="actions">
            <button type="button" className="secondary" onClick={() => newChat.current?.close()}>
              {t("cancel")}
            </button>
            <button
              type="button"
              data-action="confirm-new-chat"
              onClick={() => {
                newChat.current?.close();
                startOver("");
              }}
            >
              {t("startChat")}
            </button>
          </div>
        </dialog>
      )}
      <p
        className="sr-only"
        role="status"
        lang={shown?.status === "question" ? shown.draft.language : undefined}
      >
        {shown ? announcement(shown) : ""}
      </p>
      <div className="thread">
        {!shown && (
          <section className="welcome" aria-labelledby="chat-heading">
            {toolCards}
            <h1 id="chat-heading" tabIndex={-1}>
              {settingUp ? t("setupHeading") : t("welcomeHeading")}
            </h1>
            {settingUp ? (
              <p className="lead">{t("setupLead")}</p>
            ) : target && currentOrigin ? (
              <p className="site-chip" title={target.url}>
                <Icon name="globe" size={16} />
                <span>{hostOf(target.url)}</span>
              </p>
            ) : (
              <p className="hint">{t("chatTabRequired")}</p>
            )}
            {settingUp ? (
              <article className="card">
                <AiSetup
                  inline
                  onReady={async () => {
                    setSetupOpen(false);
                    await readAi();
                    // The kinds of video now fill the page: start at the first one.
                    input.current?.focus({ preventScroll: true });
                  }}
                />
                <a className="button quiet" href="#record">
                  <Icon name="video" size={18} />
                  {t("recordWithoutAi")}
                </a>
              </article>
            ) : (
              <>
                {template ? (
                  <TemplateBrief id={template} onClear={() => pickTemplate(null)} />
                ) : (
                  <TemplateCards onPick={pickTemplate} />
                )}
                <a className="button quiet" href="#record">
                  <Icon name="video" size={18} />
                  {t("recordWithoutAi")}
                </a>
              </>
            )}
          </section>
        )}
        {shown && (
          <>
            <h1 className="sr-only" tabIndex={-1}>
              {shown.title ?? t("chat")}
            </h1>
            {archived ? (
              <section className="run-result">
                <h2 tabIndex={-1} lang={shown.draft.language}>
                  {shown.title ?? t("planHeading")}
                </h2>
                <details className="run-history disclosure" key={shown.id}>
                  <summary>
                    <Icon name="chevronRight" size={16} />
                    {t("planHistory")}
                  </summary>
                  <div className="stack">
                    {planCard}
                    <RunSummary
                      summary={runSummary(shown.status, rows, recording, t)}
                      rows={rows}
                    />
                    {messages}
                  </div>
                </details>
              </section>
            ) : (
              messages
            )}
            {shown.status === "approval" && (
              <PlanCard
                key={shown.id}
                run={shown}
                target={target}
                recording={planRecording}
                unsentChange={text.trim() !== ""}
                editing={Boolean(editingGoal) || busy !== null}
                onChange={refresh}
                onError={setError}
                onChangePlan={changePlan}
                onReplan={startOver}
                appLogins={appEntry?.request.logins}
              />
            )}
            {unsent && runError && (
              <ErrorBlock
                text={runErrorText(shown, runError)}
                code={shown.error}
                detail={shown.errorDetail}
              >
                <button
                  className="secondary small"
                  type="button"
                  disabled={busy !== null}
                  onClick={() => answer(shown.id, unsent.text, unsent.replaceGoal)}
                >
                  <Icon name="refreshCw" size={16} />
                  {busy === "send" ? t("pending") : t("retry")}
                </button>
              </ErrorBlock>
            )}
            {shown.status === "planning" && (
              <div className="message agent">
                <Avatar />
                <div className="bubble">
                  {shown.mcpRequestId ? (
                    <span>{mcpT("state_planning")}</span>
                  ) : (
                    <span className="thinking" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                  )}
                  <WaitClock key={shown.updatedAt} since={shown.updatedAt} />
                  <span className="sr-only">{t("thinking")}</span>
                </div>
              </div>
            )}
            {shown.status === "starting" &&
              (picking ? (
                <PickCard
                  key={shown.id}
                  run={shown}
                  stopping={busy === "stop"}
                  onStop={() => stopRun(shown.id)}
                />
              ) : (
                <article className="card calm">
                  <div>
                    <h2 tabIndex={-1}>
                      {t(shown.source === "display" ? "startingWindow" : "startingHeading")}
                    </h2>
                    <p>
                      {t(
                        shown.setup.length || shown.source === "display"
                          ? "preparingNothingYet"
                          : "startingTab",
                      )}
                    </p>
                  </div>
                  {/* No recording yet, so no live bar: Stop stays here while the camera starts. */}
                  <div className="actions">
                    <button
                      className="stop"
                      data-action="stop-run"
                      disabled={busy === "stop"}
                      onClick={() => stopRun(shown.id)}
                    >
                      <Icon name="square" size={16} />
                      {busy === "stop" ? t("pending") : t("stop")}
                    </button>
                  </div>
                </article>
              ))}
            {working && <RunTrail key={shown.id} run={shown} rows={rows} />}
            {shown.status === "action" && (
              // One card per action, so a new one never opens with the last one's note.
              <ActionCard
                key={shown.pending?.id}
                run={shown}
                onChange={refresh}
                onError={setError}
              />
            )}
            {shown.status === "takeover" && (
              <article className="card attention handoff" aria-labelledby="handoff-heading">
                {helpMessage ? (
                  <HandoffMessage key={shown.handoffId} run={shown} />
                ) : (
                  <div className="card-heading">
                    <span className="dot-icon gold">
                      <Icon name={tabRead ? "appWindow" : "hand"} />
                    </span>
                    <div>
                      <h2 id="handoff-heading" tabIndex={-1}>
                        {t(handoffHeading)}
                      </h2>
                      {/* The step names the account a sign-in expects, so the person knows which one. */}
                      <HandoffStep run={shown} whole={manual} />
                      {tabRead ? (
                        <p>
                          {t(`tabRead_${tabRead.reason ?? "snapshot"}`, { site: tabRead.site })}
                        </p>
                      ) : shown.videoClock?.paused ? null : manual || cycle ? (
                        shown.preparing ? (
                          <p>{t("preparingNothingYet")}</p>
                        ) : (
                          (manual || cycle) && <p>{t("manualRecording")}</p>
                        )
                      ) : (
                        <p>{t(shown.preparing ? "takeoverHelpPreparing" : "takeoverHelp")}</p>
                      )}
                    </div>
                  </div>
                )}
                {cycle && <p>{t("navigationHelp")}</p>}
                {shown.notice?.kind === "tab-recording" && <p>{t("tabNoticeRecording")}</p>}
                {/* A sign-in on a site the run has no password for: this time the person signs
                    in, and a saved password lets the next runs do it on their own. */}
                {shown.notice?.kind === "password" && (
                  <p>
                    {t("takeoverNoPassword", { site: shown.notice.site ?? "" })}{" "}
                    <a
                      className="text-action"
                      href={libraryUrl("#settings/passwords")}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {t("takeoverSavePassword")}
                    </a>
                  </p>
                )}
                {shown.notice?.kind === "browser-dialog" && <p>{t("takeoverBrowserDialog")}</p>}
                {shown.notice?.kind === "browser-input-blocked" && (
                  <p>{t("takeoverBrowserInputBlocked")}</p>
                )}
                {shown.notice?.kind === "other-tab" && (
                  <p>
                    {shown.notice.site
                      ? t("tabNoticeOtherSite", { site: shown.notice.site })
                      : t("tabNoticeOther")}
                  </p>
                )}
                {!helpMessage && !tabRead && shown.message && (
                  <ShortMessage message={shown.message} language={shown.draft.language} />
                )}
                {shown.videoClock?.paused && <p className="hint">{t("videoPausedHelp")}</p>}
                {shown.notice?.kind !== "other-tab" && shown.notice?.kind !== "tab-recording" && (
                  <GoToRunPage tabId={shown.notice?.tabId ?? shown.controlTabId ?? shown.tabId} />
                )}
                {shown.handoffId && (
                  <HandoffReply
                    key={shown.handoffId}
                    id={shown.id}
                    handoffId={shown.handoffId}
                    notice={shown.notice}
                    canConfirm={canConfirmStep(shown)}
                    hidden={Boolean(editingGoal)}
                    checkAgain={Boolean(
                      pressIssue ||
                      shown.notice?.controlIssue ||
                      (shown.preparing && (cycle || helpMessage)),
                    )}
                    onChange={refresh}
                  />
                )}
              </article>
            )}
            {finished && (
              <>
                {!dock && (
                  <RunSummary summary={runSummary(shown.status, rows, recording, t)} rows={rows} />
                )}
                {runError && (
                  // A run the person or their AI app stopped reads as Stopped, never as an error.
                  <ErrorBlock
                    heading={
                      progress && (inSetup(shown) || errorCode === "agent-interrupted")
                        ? `${t(progress.setup ? "planSetupProgress" : "planProgress", { current: progress.current, total: progress.total })}. ${failedClick ?? stepDisplay(progress.step).title}`
                        : (failedClick ?? undefined)
                    }
                    text={runErrorText(shown, runError)}
                    code={errorCode}
                    detail={shown.errorDetail}
                    log={
                      shown.status === "failed"
                        ? actionLog(shown, entries, chrome.runtime.getManifest().version)
                        : undefined
                    }
                    calm={shown.status === "stopped"}
                  >
                    {limitError || runError === "agentModelUnavailable" || canReconnect ? (
                      <>
                        {canReconnect && provider && isSignInProvider(provider.provider) && (
                          <ReconnectPlan provider={provider.provider} />
                        )}
                        {provider ? (
                          <button
                            className="secondary small"
                            type="button"
                            popoverTarget={enginePopoverId}
                            aria-haspopup="dialog"
                          >
                            {t("agentLimitSwitchAi")}
                          </button>
                        ) : (
                          <a className="button secondary small" href="#settings/ai">
                            {t("agentLimitSwitchAi")}
                          </a>
                        )}
                        <a className="button secondary small" href="#record">
                          {t("recordWithoutAi")}
                        </a>
                      </>
                    ) : shown.mcpRequestId && agentErrorFix(runError) === "plan-again" ? (
                      <p className="hint">{mcpT("askAgain")}</p>
                    ) : canRetry && agentErrorFix(runError) === "plan-again" ? null : (
                      fixAction(agentErrorFix(runError), shown.draft.goal)
                    )}
                    {canRetry && (
                      <button
                        className="secondary small"
                        type="button"
                        disabled={busy !== null}
                        onClick={() => retry(shown)}
                      >
                        <Icon name="rotateCcw" size={16} />
                        {busy === "send" ? t("pending") : t("retry")}
                      </button>
                    )}
                    {shown.mcpRequestId &&
                      shown.recordingId === null &&
                      agentErrorFix(runError) !== "plan-again" && (
                        <p className="hint">{mcpT("askAgainAfterFix")}</p>
                      )}
                  </ErrorBlock>
                )}
                {shown.status === "complete" && shown.message && (
                  <section className="agent-report-label" aria-labelledby={`report-${shown.id}`}>
                    <h2 id={`report-${shown.id}`}>{t("exportModelReport")}</h2>
                    <Message from="agent" language={shown.draft.language}>
                      {shown.message}
                    </Message>
                    <p className="hint">{t("agentReportHelp")}</p>
                  </section>
                )}
                {recording?.status === "recording" ? (
                  // Stopped, but the last video data is still being written. The live bar says so.
                  <p className="hint">{t("savingRecording")}</p>
                ) : recording ? (
                  <article className="card">
                    <RecordingItem recording={recording} mode="result" onChange={refresh} />
                  </article>
                ) : (
                  // Also when Stop came before the camera started: the run has an ID, no video. A
                  // run that stopped in its setup steps already says so.
                  shown.status !== "failed" &&
                  !runError && <p className="hint">{t("noVideoForChat")}</p>
                )}
                {shown.status === "complete" &&
                  recording &&
                  recording.status !== "recording" &&
                  (needsSaveChoice ? (
                    <article className="card attention export-wait">
                      <h2 tabIndex={-1}>
                        {mcpT(appEntry.passwordRecorded ? "reviewVideo" : "allowSaveHeading")}
                      </h2>
                      <p>{mcpT(appEntry.passwordRecorded ? "reviewVideoHelp" : "allowSaveHelp")}</p>
                      <div className="actions">
                        {mcp && <SaveButton entry={appEntry} mcp={mcp} onChange={refresh} />}
                        <button
                          className="quiet"
                          type="button"
                          disabled={busy !== null}
                          aria-haspopup="dialog"
                          onClick={() => newChat.current?.showModal()}
                        >
                          {t("newChat")}
                        </button>
                      </div>
                    </article>
                  ) : (
                    <p className="hint">{t("checkVideo")}</p>
                  ))}
                {shown.status === "complete" && shown.template && recording && (
                  <TemplateCheck id={shown.template} />
                )}
                {toolCards}
              </>
            )}
          </>
        )}
        {error && <ErrorBlock text={t(error)}>{fixAction(localFix, "")}</ErrorBlock>}
      </div>
      {composing || showFinishedBar || dock ? (
        <div ref={composer} className={settingUp && !shown ? "composer in-flow" : "composer"}>
          {jump}
          {!archived && planCard}
          {!composing && !showFinishedBar && activeRun && !editingGoal && (
            <div className="composer-tools live-engine">
              <span className="hint">{providerT("nextAnswer")}</span>
              {enginePicker}
            </div>
          )}
          {showFinishedBar && !editingGoal && (
            <div className="composer-bar">
              {enginePicker}
              <button
                className="secondary"
                type="button"
                data-action="new-video"
                disabled={busy !== null}
                aria-haspopup="dialog"
                onClick={() => newChat.current?.showModal()}
              >
                <Icon name="plus" size={16} />
                {t("newChat")}
              </button>
            </div>
          )}
          {composing && !editingGoal && (
            <>
              {showChangeHint && (
                <p className="hint composer-hint" id={changeHintId}>
                  {t("changePlanHint")}
                </p>
              )}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  send();
                }}
              >
                <div className="composer-row">
                  <label className="sr-only" htmlFor="chat-input">
                    {t("composerLabel")}
                  </label>
                  <textarea
                    id="chat-input"
                    ref={input}
                    rows={1}
                    maxLength={4000}
                    value={text}
                    placeholder={placeholder}
                    aria-describedby={showChangeHint ? changeHintId : undefined}
                    disabled={locked && shown?.status === "planning"}
                    onChange={(event) => {
                      setText(event.target.value);
                      setChangeHintFor(null);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        send();
                      }
                    }}
                  />
                  <button
                    className="send"
                    type="submit"
                    aria-label={sendLabel}
                    title={sendLabel}
                    disabled={locked}
                  >
                    <Icon name="arrowUp" />
                  </button>
                </div>
                <div className="composer-tools">
                  {enginePicker}
                  {shown && (
                    <button
                      className="quiet ai-chip"
                      type="button"
                      disabled={busy !== null && busy !== "stop"}
                      aria-haspopup={shown.status === "planning" ? undefined : "dialog"}
                      onClick={() => {
                        if (shown.status === "planning") stopRun(shown.id);
                        else newChat.current?.showModal();
                      }}
                    >
                      <Icon name={shown.status === "planning" ? "square" : "plus"} size={16} />
                      {shown.status === "planning" ? t("stopPlanning") : t("newChat")}
                    </button>
                  )}
                </div>
              </form>
            </>
          )}
        </div>
      ) : (
        jump && <div className="jump-dock">{jump}</div>
      )}
    </div>
  );
}

/** Keep the reason visible without burying the controls under the agent's explanation. */
function HandoffMessage({ run }: { run: AgentRun }) {
  const { t } = useTranslation();
  const {
    message,
    draft: { language },
  } = run;
  if (run.notice?.pressIssue || run.notice?.controlIssue) {
    const { controlAttempts, controlIssue, confirmOnly } = run.notice;
    const progress = planProgress(run);
    let title = t("checkClickResult");
    let help = t(confirmOnly ? "confirmClickResult" : "clickMayHaveWorked");
    if (controlIssue) {
      title = controlAttempts
        ? t("controlAttempts", { attempts: controlAttempts })
        : t("youHaveControl");
      help = `${t(agentErrorKey(`browser-${controlIssue}`))} ${t("controlResume")}`;
    }
    return (
      <div>
        <h2
          id="handoff-heading"
          tabIndex={-1}
          className="agent-message"
          aria-describedby="click-help"
        >
          {title}
          {progress && (
            <span className="block hint" lang={language}>
              {stepDisplay(progress.step).title}
            </span>
          )}
        </h2>
        <p id="click-help">{help}</p>
      </div>
    );
  }
  const [short, rest] = splitMessage(message, language);
  return (
    <div>
      <h2 id="handoff-heading" tabIndex={-1} className="agent-message" lang={language}>
        {short}
      </h2>
      <HandoffStep run={run} whole={false} />
      {rest && <MoreText text={rest} language={language} />}
    </div>
  );
}

/** The step the run stopped on: whole for a step the person does, else its short title. */
function HandoffStep({ run, whole }: { run: AgentRun; whole: boolean }) {
  const progress = planProgress(run);
  if (!progress) return null;
  return (
    <p className={whole ? undefined : "hint"} lang={run.draft.language}>
      {whole ? progress.step : stepDisplay(progress.step).title}
    </p>
  );
}

/**
 * A long message keeps its first sentence in view and the rest behind Details, so the button
 * that answers it stays on screen.
 */
function splitMessage(message: string, language: string): [string, string] {
  const first = new Intl.Segmenter(language, { granularity: "sentence" })
    .segment(message)
    .containing(0)?.segment;
  if (!first || message.length <= 180 || first.length + 40 >= message.length)
    return [message.trim(), ""];
  return [first.trim(), message.slice(first.length).trim()];
}

function ShortMessage({ message, language }: { message: string; language: string }) {
  const [short, rest] = splitMessage(message, language);
  return (
    <div>
      <p className="agent-message" lang={language}>
        {short}
      </p>
      {rest && <MoreText text={rest} language={language} />}
    </div>
  );
}

function MoreText({ text, language }: { text: string; language: string }) {
  const { t } = useTranslation();
  return (
    <details className="disclosure">
      <summary>
        <Icon name="chevronRight" size={16} />
        {t("errorDetails")}
      </summary>
      <p className="agent-message" lang={language}>
        {text}
      </p>
    </details>
  );
}

/** An approved run is never silently replaced or replayed. Only a proposal can be revised in place. */
function GoalEditor({
  run,
  value,
  busy,
  onChange,
  onUpdate,
  onCancel,
}: {
  run: AgentRun;
  value: string;
  busy: string | null;
  onChange: (value: string) => void;
  onUpdate: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const proposal = run.status === "approval";
  const restarting = !proposal && isRunActive(run);
  let hint = t("reuseGoalHint");
  let action = t("reuseGoal");
  if (proposal) {
    hint = t("reviseGoalHint");
    action = t("reviseGoal");
  } else if (restarting) {
    hint = t(run.recordingId ? "restartVideoHint" : "restartSetupHint");
    action = t("stopAndReview");
  }
  return (
    <div className="goal-editor">
      <label htmlFor="plan-goal">{t("videoGoal")}</label>
      <textarea
        id="plan-goal"
        maxLength={4000}
        rows={3}
        disabled={busy !== null}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-describedby="goal-help"
      />
      <p className="hint" id="goal-help">
        {hint}
      </p>
      {restarting && run.mcpRequestId && <p className="hint">{t("restartAppHint")}</p>}
      <div className="actions">
        <button
          className="small"
          type="button"
          disabled={busy !== null || !value.trim() || (proposal && value.trim() === run.draft.goal)}
          onClick={onUpdate}
        >
          {busy !== null ? t("pending") : action}
        </button>
        <button className="small quiet" type="button" disabled={busy !== null} onClick={onCancel}>
          {t("cancel")}
        </button>
      </div>
    </div>
  );
}

/** An AI app's request is not a message from the person. Its full prompt opens on demand. */
function AppRequest({
  request: task,
  goal,
  title,
  archived,
  children,
}: {
  archived?: boolean;
  request?: McpRequestView;
  goal: string;
  title?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { t: mcpT } = useTranslation("mcp");
  const from = requestFrom(task, mcpT);
  const site = hostOf(task?.site);
  const name = task?.title ?? title;
  return (
    <article className="card app-request" data-request-id={task?.requestId}>
      {!archived && (
        <div className="card-heading">
          <span className="dot-icon blue">
            <Icon name="terminal" />
          </span>
          <div>
            <h2 tabIndex={-1}>{name ?? from}</h2>
            {name && <p className="hint">{from}</p>}
            {site && <p className="hint">{site}</p>}
          </div>
        </div>
      )}
      <details className="disclosure request-details">
        <summary>
          <Icon name="chevronRight" size={16} />
          {archived ? from : t("errorDetails")}
        </summary>
        {archived && site && <p className="hint">{site}</p>}
        <p className="agent-message quote request-brief">{goal}</p>
        {task?.instructions && <p className="agent-message quote">{task.instructions}</p>}
      </details>
      {children}
    </article>
  );
}

/**
 * The answers the agent offered, on the person's side under its question. A tap sends the same
 * reply as typing it; what the person already typed stays in the box.
 */
function AnswerChoices({
  choices,
  language,
  disabled,
  onPick,
}: {
  choices: readonly string[];
  language: string;
  disabled: boolean;
  onPick: (choice: string) => void;
}) {
  const { t } = useTranslation();
  const hint = useId();
  return (
    <div className="answer-choices">
      <ul className="chip-list" aria-labelledby={hint}>
        {choices.map((choice, index) => (
          <li key={index}>
            <button
              className="answer-chip"
              type="button"
              lang={language}
              disabled={disabled}
              onClick={() => onPick(choice)}
            >
              {choice}
            </button>
          </li>
        ))}
      </ul>
      <p className="hint" id={hint}>
        {t("answerChoicesHint")}
      </p>
    </div>
  );
}

/** What failed and why, with its one fix beside it. */
function ErrorBlock({
  heading,
  text,
  code,
  detail,
  log,
  calm = false,
  children,
}: {
  heading?: string;
  text: string;
  /** For a bug report, under Details: the error's code and what exactly went wrong. */
  code?: string | null;
  detail?: string | null;
  log?: string;
  /** A stop, not a failure: the neutral note, told without an alert or Details. */
  calm?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  // A stop needs no bug report.
  const report = calm ? "" : [code, detail].filter(Boolean).join("\n");
  // Browser errors already have the same code in the action log.
  const logOnly = log && (code === "agent-interrupted" || code?.startsWith("browser-"));
  return (
    <div className={calm ? "feedback" : "feedback error"}>
      {heading && <h2>{heading}</h2>}
      <p role={calm ? "status" : "alert"}>{text}</p>
      {children && <div className="actions">{children}</div>}
      {report && (
        <details
          className="disclosure error-details"
          onToggle={({ currentTarget }) => {
            if (currentTarget.open) currentTarget.scrollIntoView({ block: "nearest" });
          }}
        >
          <summary>
            <Icon name="chevronRight" size={18} />
            {t(logOnly ? "diagnosticLog" : "errorDetails")}
          </summary>
          <div className="stack">
            {!logOnly && <code className="quote">{report}</code>}
            {log ? (
              <>
                {!logOnly && <strong>{t("diagnosticLog")}</strong>}
                <p className="hint">{t("diagnosticPrivacy")}</p>
                <code className="quote">{log}</code>
                <CopyButton text={log} label={t("diagnosticLog")} />
              </>
            ) : (
              <CopyButton text={report} label={t("errorDetails")} />
            )}
          </div>
        </details>
      )}
    </div>
  );
}
