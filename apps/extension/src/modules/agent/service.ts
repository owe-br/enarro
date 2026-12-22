import {
  DECLINE_NOTE_MAX,
  PLAN_CAPTION_MAX,
  PLAN_MESSAGE_MAX,
  planCaptions,
  planningRequest,
  planTitle,
  planMarks,
  planOrigins,
  RunDraftSchema,
  type AgentAction,
  type ClickAction,
  type Language,
  type PageSnapshot,
  type Plan,
  type PlanOpens,
  type RunDraft,
} from "@enarro/shared";
import { VIDEO_TEMPLATES, type VideoTemplateId } from "@enarro/shared/templates";
import type { AgentMessage } from "@providerkit/agents";
import type { ChatMessage, Provider, TokenUsage } from "@providerkit/core";
import { z } from "zod";
import {
  CHAT_DISMISSED_KEY,
  canConfirmStep,
  connectionOrigin,
  ERROR_DETAIL_MAX,
  ModelLimitSchema,
  followsRunTabs,
  offersSiteTabs,
  isRunActive,
  MAX_SETUP_LOG,
  planNeedsReview,
  planWords,
  RunSchema,
  waitsForPerson,
  type AgentRequest,
  type AgentRun,
  type ChatEntry,
  type Connection,
  type RunActivity,
  type RunNotice,
  type RunPassword,
  type StepSet,
} from "../../shared/agent.ts";
import {
  videoPosition,
  type JournalEntry,
  type Recording,
  type TargetTab,
  type VideoClock,
} from "../../shared/protocol.ts";
import {
  createBrowserDriver,
  PausedTabsSchema,
  type ConversationTabs,
  prepareBrowser,
  readPage,
  releaseBrowser,
  type AgentBrowserDriver,
} from "../browser/driver.ts";
import { MAX_CREDENTIAL_MS, RunCredentials, type CredentialRef } from "../browser/credentials.ts";
import { createJournal } from "../browser/journal.ts";
import {
  explain,
  originPermission,
  ProofError,
  requireHostPermission,
  SITE_TAB_PERMISSION,
} from "../browser/safety.ts";
import {
  appendJournal,
  getRecording,
  recentTitles,
  recordingLanguage,
  saveAgentRun,
} from "../recording/store.ts";
import {
  aiSettings,
  connectionSettings,
  forgetConnection,
  getConnection,
  nameSavedModel,
  saveConnection,
  savedConnection,
  savedSecrets,
  updateConnection,
  switchConnection,
} from "./connection.ts";
import { storedVoiceSecrets } from "../voice/connection.ts";
import {
  forgetPassword,
  savedPasswords,
  savedPasswordSecrets,
  savedLogins,
  savePassword,
} from "./passwords.ts";
import { keepAwake } from "../../lib/keepalive.ts";
import { editableAddress, needsKey, seesImages, validEndpoint } from "../../shared/providers.ts";
import { SignInModelSchema, type SignInModel } from "../../shared/sign-in.ts";
import { createModelProvider, listKeyModels, ModelError, modelErrorCode } from "./model.ts";
import { onSignInTokens } from "./sign-in.ts";
import { ownKeyLoop, planOwnKey, PLANNING_MS, type RunStage } from "./byok.ts";
import { RunError, SetupStop, type PlanningOutcome } from "./decision.ts";
import { runGoal, type ApprovalAnswer } from "./loop.ts";
import {
  activeClock,
  MAX_RUN_TOKENS,
  MAX_RUN_TURNS,
  redactSecrets,
  RUN_ACTIVE_MS,
  RUN_WALL_MS,
  scrubPage,
  type ActiveClock,
} from "./budget.ts";

const STATE_KEY = "enarro-agent-run";
const PAUSE_KEY = "enarro-agent-pause";
const PauseSchema = z
  .object({
    id: z.uuid(),
    handoffId: z.uuid(),
    tabs: PausedTabsSchema,
    followSiteTabs: z.boolean(),
    remaining: z.number().positive().max(RUN_ACTIVE_MS),
    pressedTargets: z
      .array(z.hash("sha256"))
      .max(2 * MAX_RUN_TURNS)
      .optional(),
  })
  .strict();
// Own-key planning history, so a reply still works after the extension's worker restarts.
const PLANNING_KEY = "enarro-agent-planning";
/**
 * The run while it waits for the person, on this device. Chrome empties session storage when
 * Enarro reloads or updates and when the browser restarts; a plan must not vanish with it.
 */
const WAITING_KEY = "enarro-agent-waiting";
const PlanningStateSchema = z.object({
  runId: z.uuid(),
  // The conversation so far, without the system prompt. The next reply is added to it.
  messages: z.array(z.custom<AgentMessage>((value) => typeof value === "object" && value !== null)),
  // The sites the person started with. Each plan adds its own sites to these, so a site
  // dropped from a revised plan is no longer allowed.
  baseOrigins: z.array(z.string()),
});
type PlanningState = z.infer<typeof PlanningStateSchema>;
/** Failures that say nothing about the reply itself, so the same reply may work a moment later. */
const PASSING_FAILURES = new Set([
  "model-rate-limited",
  "model-unavailable",
  "model-timeout",
  "model-failed",
]);
/** A recording run waits for the person: to approve an action, or to give control back. */
function waitingInRun(status: AgentRun["status"]): boolean {
  return status === "action" || status === "takeover";
}
function activity(kind: RunActivity["kind"], label = "", url = ""): RunActivity {
  return { kind, label: label.slice(0, 160), url: url.slice(0, 2000), since: Date.now() };
}
/** The capture choice, starting site, tab and kind of video a run was asked with. */
export type RunRequest = Pick<AgentRun, "capture" | "site" | "template"> & { tabId?: number };
/** A kind of video brings its own capture: a review may need the address bar on screen. */
function templateRequest(template: VideoTemplateId | undefined): RunRequest {
  if (!template) return {};
  const { capture } = VIDEO_TEMPLATES[template];
  return { template, ...(capture ? { capture } : {}) };
}
/** The window a screen or window recording gets, with only the run's tabs in its tab strip. */
export interface RunWindow {
  /** Its first tab: the page the run starts on. */
  tab: TargetTab;
  tabs?: ConversationTabs;
  focus: () => Promise<void>;
}
interface Host {
  /** The tab with this ID. An AI app's request opens its page again when that tab was closed. */
  target: (tabId?: number, mcpRequestId?: string) => Promise<TargetTab | null>;
  /** Finds or opens the conversation's window on the page of `from`. */
  openRunWindow?: (run: AgentRun, from: TargetTab, source: "tab" | "display") => Promise<RunWindow>;
  /**
   * The sign-ins an AI app sent with its request, such as a demo account: one per site, for this
   * run only. Never stored with the run, shown to a page or sent to a model.
   */
  appLogins?: (mcpRequestId: string) => Promise<readonly RunPassword[]>;
  activeRecording: () => Promise<Recording | undefined>;
  /** opens: what else the plan opens, so the screen picker can suggest the window or screen. */
  startCapture: (
    id: string,
    source: "tab" | "display",
    target: TargetTab,
    title: string,
    language: Language,
    opens?: PlanOpens,
    screencast?: boolean,
  ) => Promise<Recording | null>;
  setCapturePaused: (recording: Recording, paused: boolean) => Promise<VideoClock>;
  /** Tells the person the run's tab is hidden (its tab), or that it shows again (null). */
  windowHidden?: (runId: string, tabId: number | null) => void;
  stopCapture: (id: string) => Promise<Recording>;
  cancelCapture: (id: string) => Promise<void>;
  notify: () => void;
  getSavedInstructions?: () => Promise<string>;
  assertMcpConsent?: (requestId: string, runId: string) => Promise<void>;
}
/** A turn the person had in control, from the agent's handoff or their own Take over. */
interface ControlTurn {
  startedBy: "agent" | "person";
  startedAt: number;
  endedAt?: number;
  paused?: true;
  reason: string;
}
/** The run's model use so far, planning included, as the run record shows it. */
type Usage = Pick<AgentRun, "turns" | "inputTokens" | "outputTokens" | "usageUnknown">;
interface RuntimeBase {
  id: string;
  controller: AbortController;
  usage: Usage;
  secrets: string[];
  controlVersion: number;
  changingCapture?: boolean;
  restored?: z.infer<typeof PausedTabsSchema>;
  protectedSteps?: Set<number>;
  pressedTargets?: Set<string>;
  driver?: AgentBrowserDriver;
  journal?: ReturnType<typeof createJournal>;
  /** In order. The last one stays open until the person gives control back. */
  control?: ControlTurn[];
  recording?: Recording;
  screencast?: boolean;
  followSiteTabs?: boolean;
  /**
   * The passwords the person typed or saved, by site, with the account each is for and the saved
   * login it came from. Each fills once, then it is gone.
   */
  passwords?: Map<
    string,
    {
      credentials: RunCredentials;
      ref: CredentialRef;
      account?: string;
      login?: string;
      /** The AI app sent it: the app knows it already, so typing it on camera holds nothing back. */
      fromApp?: true;
    }
  >;
  /** The sites the run took a password for at Start, filled or not. */
  passwordSites?: readonly string[];
  /** The window Enarro opened for a screen or window recording. */
  window?: RunWindow & { from: number };
  /** What the agent reported when the setup steps ended, and the model turns they took. */
  setupReport?: string;
  setupTurns?: number;
  gate?: (answer: ApprovalAnswer) => void;
  resume?: () => void;
  takeoverNote?: string;
  capture?: (recording: Recording) => void;
  /** A planning reply's deadline, or the recording's wall-time limit. */
  timer?: ReturnType<typeof setTimeout>;
  /** The recording's working time, which stops while it waits for the person. */
  clock?: ActiveClock;
}

interface Runtime extends RuntimeBase {
  provider: Connection["provider"];
  model: Provider;
  planning: PlanningState;
}

function safeCode(error: unknown): string {
  if (error instanceof RunError) return error.code;
  if (
    error instanceof Error &&
    /^(agent|browser|model|capture|recording|mcp)-[a-z-]+$/.test(error.message)
  )
    return error.message;
  return "agent-failed";
}

function failureReason(error: unknown, code: string): string {
  if (error instanceof ProofError) return explain(error);
  const message = error instanceof Error ? error.message.trim() : "";
  return (
    (error instanceof RunError ? error.detail?.trim() : undefined) ||
    message ||
    (code === "agent-failed" ? "No error message was available." : code)
  );
}

/** A failure as the run keeps it: its code, and its detail scrubbed of secrets and cut to size. */
function failure(
  error: unknown,
  secrets: readonly string[],
): { error: string; errorDetail: string; modelLimit: AgentRun["modelLimit"] } {
  const code = safeCode(error);
  const cause = error instanceof RunError ? (error.cause ?? error) : error;
  const limit = cause instanceof ModelError ? cause.limit : undefined;
  return {
    error: code,
    modelLimit: limit ?? ModelLimitSchema.safeParse({ code: safeCode(cause) }).data,
    // Scrubbed before it is cut, so a cut never leaves part of a secret behind.
    errorDetail: redactSecrets(failureReason(error, code), secrets).slice(0, ERROR_DETAIL_MAX),
  };
}
const NO_ERROR = { error: null, errorDetail: null, modelLimit: undefined } as const;

/** A plan an AI app wrote, as the planning model reads it. */
function givenPlanText(plan: Plan): string {
  const numbered = (list: readonly string[]) =>
    list.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const marks = planMarks(plan);
  // Named as the plan tool names them, so Enarro AI submits the same marks, setup and captions.
  const setup = plan.setup?.length
    ? `\nBefore the recording starts (setup):\n${numbered(plan.setup)}\nSteps:`
    : "";
  const marked = marks.length
    ? `\nSteps that act for the user (consequentialSteps): ${marks.join(", ")}`
    : "";
  const captions = planCaptions(plan);
  const captioned = captions.length
    ? `\nCaptions, one per step (captions): ${JSON.stringify(captions)}`
    : "";
  const sites = plan.sites.length ? `\nSites: ${plan.sites.join(", ")}` : "";
  return `${plan.title}${setup}\n${numbered(plan.steps)}${marked}${captioned}${sites}`;
}

/**
 * The planning conversation as the chat shows it, for a run that outlived the model's own history.
 * The page it read is gone; a new plan is checked against the live page when it runs.
 */
function planningTalk(run: AgentRun, draft: RunDraft): AgentMessage[] {
  const lastPlan = run.chat.findLast((entry) => entry.role === "plan");
  return [
    { role: "user", content: planningRequest(draft, null) },
    ...run.chat.slice(1).flatMap((entry): AgentMessage[] => {
      if (entry.role === "agent") return [{ role: "assistant", content: entry.text }];
      if (entry.role === "user") return entry.unsent ? [] : [{ role: "user", content: entry.text }];
      const plan: Plan = {
        title: entry.title,
        steps: entry.steps,
        ...(entry.setup ? { setup: entry.setup } : {}),
        // The chat keeps only the words of a plan. The run still holds the rest of the last one.
        ...(entry === lastPlan && run.plan.length
          ? { captions: run.captions, consequentialSteps: run.consequentialSteps }
          : {}),
        sites: draft.allowedOrigins,
      };
      return [{ role: "assistant", content: givenPlanText(plan) }];
    }),
  ];
}

/**
 * Why a run ended before its recording started: stopped or failed during its setup steps, which
 * the video never shows. The cause stays in the detail.
 */
function setupEnd(run: AgentRun, status: "failed" | "stopped", error: unknown): RunError {
  const at = run.planStep ? `Setup step ${run.planStep} of ${run.setup.length}` : "The setup";
  if (status === "stopped")
    return new RunError(
      "agent-setup-stopped",
      error instanceof SetupStop ? error.detail : `${at} was stopped. Nothing was recorded.`,
    );
  const code = safeCode(error);
  const reason = failureReason(error, code);
  return new RunError(
    "agent-setup-failed",
    `${at} failed, so nothing was recorded. ${code}${reason === code ? "" : `: ${reason}`}`,
    { cause: error },
  );
}

/**
 * What a run must never show a model or write down: the keys and tokens of every saved AI, the one
 * in use or not, the voice key and every saved site password.
 *
 * ponytail: every saved password is scrubbed from every run's pages, not only its own sites'. A
 * page can then show guesses and learn from the model's next step which one came back
 * "[redacted]": a weak guessing oracle, one guess list per page read, for a page that can also
 * steer the model. Scrubbing only the run's own sites' passwords closes it, but then another
 * site's password that a page shows would reach the model. Keeping them out of the model wins.
 */
async function runSecrets(): Promise<string[]> {
  const [ai, voice, passwords] = await Promise.all([
    savedSecrets(),
    storedVoiceSecrets(),
    savedPasswordSecrets(),
  ]);
  return [...ai, ...voice, ...passwords];
}

function withStep(
  set: StepSet | undefined,
  part: keyof StepSet,
  step: number,
  include: boolean,
): StepSet {
  const next = set ?? { setup: [], plan: [] };
  const numbers = next[part].filter((n) => n !== step);
  if (include) numbers.push(step);
  return { ...next, [part]: numbers.sort((a, b) => a - b) };
}

/** A revision can move, remove or rewrite a step. Never attach a person's choice to a new action by position. */
function revisedAssignments(run: AgentRun, setup: string[], steps: string[]) {
  const prior = run.chat.findLast((entry) => entry.role === "plan");
  if (!prior || !run.manualSteps) return {};
  const manualSteps = run.manualSteps;
  let checkAssignments = run.checkAssignments;
  function remap(part: keyof StepSet, before: string[], after: string[]) {
    const kept: number[] = [];
    for (const n of manualSteps[part]) {
      const text = before[n - 1];
      const index = text ? after.indexOf(text) : -1;
      if (
        text &&
        index >= 0 &&
        after.lastIndexOf(text) === index &&
        before.indexOf(text) === before.lastIndexOf(text)
      )
        kept.push(index + 1);
      else checkAssignments = true;
    }
    return kept.sort((a, b) => a - b);
  }
  const next = {
    setup: remap("setup", prior.setup ?? [], setup),
    plan: remap("plan", prior.steps, steps),
  };
  return { manualSteps: next, checkAssignments };
}

export function createAgentService(host: Host) {
  let current: AgentRun | null = null;
  let runtime: Runtime | null = null;
  let setup: { id: string; controller: AbortController } | null = null;
  let jobs = 0;
  let writes: Promise<void> = Promise.resolve();

  function publish(run: AgentRun): Promise<void> {
    // Two panels may change and approve the same plan within one millisecond.
    const next = RunSchema.parse({ ...run, updatedAt: Math.max(Date.now(), run.updatedAt + 1) });
    const waited = waitsForPerson(current);
    current = next;
    const work = writes
      .catch(() => undefined)
      .then(async () => {
        await chrome.storage.session.set({ [STATE_KEY]: next });
        if (waitsForPerson(next)) await chrome.storage.local.set({ [WAITING_KEY]: next });
        else if (waited) await chrome.storage.local.remove(WAITING_KEY);
        if (next.recordingId !== null || !isRunActive(next)) await saveAgentRun(next);
        host.notify();
      });
    writes = work;
    return work;
  }

  // A confirmed pause is a quiet boundary: no model stream, browser action or pending approval.
  // Keep only the original tabs and the time left. Never restore credentials or an in-flight turn.
  async function restorePause(run: AgentRun): Promise<boolean> {
    if (
      run.status !== "takeover" ||
      !run.videoClock?.paused ||
      !run.handoffId ||
      !run.planStep ||
      run.notice?.kind !== "agent-help" ||
      !run.deadlineAt ||
      run.deadlineAt <= Date.now() ||
      run.recordingId !== run.id ||
      run.usageUnknown ||
      run.turns >= MAX_RUN_TURNS
    )
      return false;
    const stored: Record<string, unknown> = await chrome.storage.session.get(PAUSE_KEY);
    const saved = PauseSchema.safeParse(stored[PAUSE_KEY]).data;
    if (
      saved?.id !== run.id ||
      saved.handoffId !== run.handoffId ||
      (run.notice.pressIssue && !saved.pressedTargets?.length) ||
      saved.tabs.tabs[0]?.tabId !== run.tabId ||
      saved.tabs.current !== run.controlTabId
    )
      return false;
    const recording = await host.activeRecording();
    if (
      recording?.id !== run.id ||
      recording.status !== "recording" ||
      recording.source !== run.source ||
      recording.startedAt < run.startedAt
    )
      return false;
    const { active } = await revive(run.id, true);
    active.recording = recording;
    active.restored = saved.tabs;
    active.pressedTargets = new Set(saved.pressedTargets);
    active.followSiteTabs = saved.followSiteTabs;
    active.screencast = run.source === "tab" && followsRunTabs(run);
    active.setupTurns = run.turns;
    active.control = [
      { startedBy: "agent", startedAt: run.videoClock.at, paused: true, reason: run.message },
    ];
    active.protectedSteps = new Set(run.completedSteps?.plan);
    for (let n = 1; n <= run.planStep; n++) active.protectedSteps.add(n);
    // A new worker no longer has launch()'s keepalive while the person reads the card.
    active.resume = keepAwake();
    armTimers(active, run.deadlineAt, saved.remaining);
    // A new worker has no in-flight call or old DOM ref to check. Keep the camera
    // paused until the person confirms the step, never resume on a plain reread.
    if (run.notice.pressIssue) current = { ...run, notice: { ...run.notice, confirmOnly: true } };
    return true;
  }

  async function reconnect(active: Runtime, run: AgentRun) {
    const paused = active.restored;
    if (!paused) return;
    const { signal } = active.controller;
    await consentCheck(run.id, run.mcpRequestId, signal)();
    if (active.followSiteTabs && !(await chrome.permissions.contains(SITE_TAB_PERMISSION)))
      throw new Error("browser-permission");
    for (const { tabId } of paused.tabs) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.windowId !== paused.windowId || tab.pendingUrl) throw new Error("browser-tab-site");
      signal.throwIfAborted();
      await prepareBrowser(run.id, tabId, run.draft.allowedOrigins, "resume");
      signal.throwIfAborted();
    }
    if (active.screencast)
      await chrome.debugger.sendCommand({ tabId: paused.current }, "Page.stopScreencast");
    runDriver(active, run.source === "display" || active.screencast === true);
    active.takeoverNote = `The video was paused on step ${run.planStep}. The user had control. Inspect the fresh page and verify the result before continuing. Do not repeat any earlier action, message or login. Use only observe or switch_tab for steps through ${run.planStep}.`;
  }

  let initialized: Promise<void> | undefined;
  function ready(): Promise<void> {
    initialized ??= (async () => {
      const values: Record<string, unknown> = await chrome.storage.session.get(STATE_KEY);
      const saved = RunSchema.safeParse(values[STATE_KEY]);
      if (!saved.success) {
        const kept: Record<string, unknown> = await chrome.storage.local.get(WAITING_KEY);
        const waiting = RunSchema.safeParse(kept[WAITING_KEY]);
        if (waiting.success && waitsForPerson(waiting.data)) await publish(waiting.data);
        return;
      }
      current = saved.data;
      // A question or a proposed plan waits for the person; it is revived when they answer.
      if (isRunActive(current) && !waitsForPerson(current)) {
        const interrupted = current;
        if (await restorePause(interrupted).catch(() => false)) return;
        await publish({
          ...current,
          status: "failed",
          pending: null,
          error: "agent-interrupted",
          errorDetail: `Enarro lost the active session (${current.status}${current.planStep ? `, ${current.preparing ? "setup" : "video"} step ${current.planStep}` : ""}). Check what changed before repeating any action.`,
          message: "",
        });
        await releaseBrowser(current.id).catch(() => undefined);
        // The recorder outlives the worker. Save the run's video instead of leaving it recording.
        if (interrupted.recordingId)
          await host.stopCapture(interrupted.recordingId).catch(() => undefined);
      }
    })();
    return initialized;
  }

  function requireRun(id: string): { run: AgentRun; active: Runtime } {
    if (current?.id !== id || runtime?.id !== id || !isRunActive(current))
      throw new Error("agent-not-active");
    return { run: current, active: runtime };
  }

  async function update(active: Runtime, patch: Partial<AgentRun>): Promise<void> {
    active.controller.signal.throwIfAborted();
    if (runtime !== active || current?.id !== active.id) throw new Error("agent-not-active");
    if (patch.status && active.clock) {
      if (waitingInRun(patch.status)) active.clock.pause();
      else active.clock.run();
    }
    await publish({ ...current, ...patch });
  }

  function usage(active: Runtime): Promise<void> {
    if (current?.id !== active.id) return Promise.resolve();
    return publish({ ...current, ...active.usage });
  }

  async function finish(
    active: Runtime,
    status: "complete" | "failed" | "stopped",
    message = "",
    error: unknown = null,
    expiredBudget?: AgentRun["expiredBudget"],
  ): Promise<void> {
    if (runtime !== active || current?.id !== active.id || !isRunActive(current)) return;
    active.controller.abort();
    clearTimeout(active.timer);
    active.clock?.stop();
    active.gate?.({ approved: false });
    active.resume?.();
    clearPasswords(active);
    // A run that ends during its setup recorded nothing, and says so whatever ended it.
    const ended =
      current.preparing && status !== "complete" ? setupEnd(current, status, error) : error;
    try {
      await publish({
        ...current,
        status,
        pending: null,
        preparing: undefined,
        handoffId: undefined,
        expiredBudget,
        failedProvider: status === "failed" ? active.provider : undefined,
        setupCause:
          current.preparing && (status === "failed" || error instanceof SetupStop)
            ? RunSchema.shape.setupCause.safeParse(safeCode(error)).data
            : undefined,
        message: redactSecrets(message, active.secrets),
        ...(ended === null && status !== "failed" ? NO_ERROR : failure(ended, active.secrets)),
      });
    } finally {
      try {
        // A run stopped while the person is in control still logs that turn.
        closeControl(active);
        await logControl(active).catch(() => undefined);
        if (active.recording) await host.stopCapture(active.recording.id);
        else await host.cancelCapture(active.id);
      } finally {
        await releaseBrowser(active.id).catch(() => undefined);
        // Stopping a restored pause before Resume has no driver yet. Release only the
        // extension's existing debugger connections for the exact checkpoint tabs.
        if (active.restored) {
          for (const { tabId } of active.restored.tabs)
            await chrome.debugger.detach({ tabId }).catch(() => undefined);
        }
        active.secrets.length = 0;
        if (runtime === active) runtime = null;
        await chrome.storage.session.remove(PLANNING_KEY).catch(() => undefined);
      }
    }
  }

  function launch(active: Runtime, work: () => Promise<void>): void {
    jobs += 1;
    // A planning answer or a run outlasts Chrome's 30 s idle limit, which would end the worker.
    const stopAwake = keepAwake();
    void work()
      .catch(async (error: unknown) => {
        if (runtime !== active || !isRunActive(current)) return;
        await finish(active, "failed", "", error);
      })
      .catch(() => {
        // No raw provider/browser error reaches logs. Stored media remains recoverable.
        host.notify();
      })
      // finally() waits for the promise its callback returns. typescript-eslint allows this, tsgolint does not.
      // oxlint-disable-next-line typescript/no-misused-promises
      .finally(async () => {
        try {
          if (!active.controller.signal.aborted) return;
          if (active.recording) await host.stopCapture(active.recording.id).catch(() => undefined);
          await releaseBrowser(active.id).catch(() => undefined);
        } finally {
          stopAwake();
          jobs -= 1;
        }
      });
  }

  function openControl(
    active: Runtime,
    startedBy: ControlTurn["startedBy"],
    reason = "",
    paused?: true,
  ): void {
    (active.control ??= []).push({ startedBy, startedAt: Date.now(), reason, paused });
  }

  function closeControl(active: Runtime): void {
    const open = active.control?.at(-1);
    if (open && open.endedAt === undefined) open.endedAt = Date.now();
  }

  /** Logs each finished turn in control. The agent's own steps then follow it in the log. */
  async function logControl(active: Runtime): Promise<void> {
    const journal = active.journal;
    if (!journal || !active.control) return;
    const ended = active.control.filter((turn) => turn.endedAt !== undefined);
    active.control = active.control.filter((turn) => turn.endedAt === undefined);
    for (const turn of ended)
      await journal.note(
        {
          kind: "handoff",
          label: turn.reason,
          outcome: "ok",
          startedBy: turn.startedBy,
          paused: turn.paused,
        },
        turn.startedAt,
        turn.endedAt,
      );
  }

  async function waitForControl(active: Runtime): Promise<void> {
    active.controller.signal.throwIfAborted();
    while (current?.status === "takeover") {
      await new Promise<void>((resolve) => {
        active.resume = resolve;
      });
      active.resume = undefined;
      active.controller.signal.throwIfAborted();
    }
    await logControl(active);
  }

  async function approve(
    active: Runtime,
    action: ClickAction,
    control: string,
    url: string,
  ): Promise<ApprovalAnswer> {
    await waitForControl(active);
    const pending = { id: crypto.randomUUID(), action, control: control.slice(0, 240), url };
    let settle: (answer: ApprovalAnswer) => void = () => undefined;
    const answer = new Promise<ApprovalAnswer>((resolve) => {
      settle = resolve;
    });
    active.gate = settle;
    await update(active, {
      status: "action",
      pending,
      message: "",
      controlTabId: active.driver?.currentTabId,
    });
    const given = await answer;
    active.gate = undefined;
    active.controller.signal.throwIfAborted();
    await waitForControl(active);
    // The allowed action is what the agent does next, in the same spot as its card.
    if (current?.status === "action")
      await update(active, {
        status: "running",
        controlTabId: undefined,
        pending: null,
        activity: given.approved ? activity(action.kind, control, url) : activity("model"),
      });
    return given;
  }

  /** The run's one browser driver, for its setup steps and its steps alike. */
  function runDriver(active: Runtime, followTabs: boolean): AgentBrowserDriver {
    active.driver ??= createBrowserDriver(
      active.id,
      current?.tabId ?? -1,
      active.controller.signal,
      followTabs,
      active.window?.tabs,
      active.followSiteTabs === true,
      active.restored,
    );
    return active.driver;
  }

  /** The passwords for the plan's sites, one per site. Only the local fill reads them. */
  function takePasswords(
    active: Runtime,
    run: AgentRun,
    given: readonly (RunPassword & { id?: string; fromApp?: true })[],
  ): void {
    if (given.some(({ origin }) => !run.draft.allowedOrigins.includes(origin)))
      throw new Error("browser-credential");
    active.secrets.push(...given.map(({ password }) => password));
    active.passwordSites = given.map(({ origin }) => origin);
    active.passwords = new Map(
      given.map(({ origin, username, password, id, fromApp }) => {
        const credentials = new RunCredentials(active.id, origin);
        const ref = credentials.add(password, MAX_CREDENTIAL_MS);
        return [origin, { credentials, ref, account: username, login: id, fromApp }];
      }),
    );
  }

  /** A login removed from Enarro leaves the active run too: its sign-in goes to the person. */
  function dropPassword(active: Runtime, origin: string, login: string): void {
    const passwords = active.passwords;
    if (passwords?.get(origin)?.login !== login) return;
    passwords.get(origin)?.credentials.clear();
    passwords.delete(origin);
    active.passwordSites = active.passwordSites?.filter((site) => site !== origin);
  }

  function clearPasswords(active: Runtime): void {
    for (const { credentials } of active.passwords?.values() ?? []) credentials.clear();
    active.passwords = undefined;
  }

  /**
   * Fills the password the person added for the page's site. One fill per site, left only when
   * nothing was typed.
   */
  async function fillPassword(
    active: Runtime,
    driver: AgentBrowserDriver,
    ref: string,
    origin: string,
  ): Promise<void> {
    const saved = active.passwords?.get(origin);
    if (!saved) throw new Error("browser-credential");
    try {
      await driver.fillCredential(ref, saved.credentials, saved.ref, saved.account);
    } finally {
      if (!saved.credentials.has(saved.ref)) active.passwords?.delete(origin);
    }
  }

  /**
   * What the executor borrows from this run. `video` is the recording and its log; the setup steps
   * come before the recording, so they have none and nothing of them is logged.
   */
  function executorOptions(
    active: Runtime,
    driver: AgentBrowserDriver,
    draft: RunDraft,
    /** The recording's journal, or during setup the run's own log, with no recording yet. */
    log: { journal: ReturnType<typeof createJournal>; recording: Recording | null },
    marks: readonly number[],
    length: number,
  ) {
    const part = log.recording ? "plan" : "setup";
    const manualSteps = current?.manualSteps?.[part] ?? [];
    // Only a screencast needs Chrome to draw the tab; setup records nothing.
    const screencastRecording = active.screencast ? log.recording : null;
    async function requireRecording(): Promise<void> {
      if (!log.recording) return;
      const saved = await getRecording(log.recording.id);
      if (saved?.status !== "recording") throw new Error("agent-recording-ended");
    }
    return {
      driver,
      draft,
      signal: driver.signal,
      secrets: active.secrets,
      hasPassword: (origin: string) => active.passwords?.has(origin) ?? false,
      hadPassword: (origin: string) => active.passwordSites?.includes(origin) ?? false,
      fillCredential: async (ref: string, origin: string) => {
        // Marked before the fill: a fill that fails halfway may still have typed it.
        const password = active.passwords?.get(origin);
        if (log.recording && password && !password.fromApp)
          await update(active, { passwordRecorded: true });
        await fillPassword(active, driver, ref, origin);
      },
      step: async <T>(
        kind: JournalEntry["kind"],
        label: string,
        action: () => Promise<T>,
        onError?: (error: ProofError) => JournalEntry["outcome"],
      ): Promise<T> => {
        await requireRecording();
        // Actions were announced by approve() or acting(). A page read is part of choosing.
        if (kind === "inspect") await update(active, { activity: activity("model") });
        if (kind === "scroll") await update(active, { activity: activity("scroll", label) });
        if (kind === "switch") await update(active, { activity: activity("switch", label) });
        return log.journal.step(kind, label, action, { onError });
      },
      declined: async (
        kind: AgentAction["kind"],
        label: string,
        askedAt: number,
        note?: string,
      ) => {
        await requireRecording();
        await log.journal.note(
          { kind, label, outcome: "declined", ...(note ? { note } : {}) },
          askedAt,
        );
      },
      consequentialSteps: marks.filter((step) => !manualSteps.includes(step)),
      preparing: part === "setup",
      manualSteps,
      protectedSteps: () => active.protectedSteps,
      pressedTargets: (active.pressedTargets ??= new Set<string>()),
      stepCount: length,
      completed: async (step: number) => {
        if (
          !current ||
          step < 1 ||
          step > length ||
          manualSteps.includes(step) ||
          current.completedSteps?.[part].includes(step)
        )
          return;
        await update(active, {
          completedSteps: withStep(current.completedSteps, part, step, true),
        });
      },
      approve: (action: ClickAction, control: string, url: string) =>
        approve(active, action, control, url),
      acting: async (action: AgentAction, control: string, url: string) => {
        await update(active, {
          activity: activity(action.kind, action.kind === "credential" ? "" : control, url),
        });
      },
      // Like a help pause, the video and the working time stop while the tab is hidden, and the
      // person is told why.
      ...(screencastRecording
        ? {
            hidden: async (hidden: boolean) => {
              host.windowHidden?.(active.id, hidden ? driver.currentTabId : null);
              // A stop while it waited ends the recording; there is nothing to resume.
              if (!hidden && active.controller.signal.aborted) return;
              if (hidden) active.clock?.pause();
              else active.clock?.run();
              active.changingCapture = true;
              try {
                await update(active, {
                  videoClock: await host.setCapturePaused(screencastRecording, hidden),
                });
              } finally {
                active.changingCapture = false;
              }
            },
          }
        : {}),
      handoff: async (reason: string, notice?: RunNotice) => {
        // Only a blocker in the agent's own work stops the camera. Approvals, reserved
        // steps and the person's Take over are part of the video.
        active.controlVersion += 1;
        let videoClock = current?.videoClock;
        if (log.recording && notice?.kind !== "manual-step" && notice?.blocker !== "approval") {
          active.changingCapture = true;
          videoClock = await host.setCapturePaused(log.recording, true);
          active.controller.signal.throwIfAborted();
        }
        const handoffId = crypto.randomUUID();
        if (
          videoClock?.paused &&
          notice?.kind === "agent-help" &&
          !active.passwordSites?.length &&
          !manualSteps.length &&
          active.clock &&
          !driver.pendingTab
        ) {
          const tabs = await driver.pausedTabs?.().catch(() => undefined);
          if (tabs)
            await chrome.storage.session
              .set({
                [PAUSE_KEY]: {
                  id: active.id,
                  handoffId,
                  tabs,
                  followSiteTabs: active.followSiteTabs === true,
                  remaining: active.clock.remaining(),
                  ...(active.pressedTargets?.size
                    ? { pressedTargets: [...active.pressedTargets] }
                    : {}),
                },
              })
              .catch(() => undefined);
        }
        active.changingCapture = false;
        openControl(active, "agent", reason, videoClock?.paused ? true : undefined);
        await update(active, {
          status: "takeover",
          videoClock,
          controlTabId: notice?.tabId ?? driver.currentTabId,
          pending: null,
          message: reason,
          notice,
          handoffId,
        });
        await waitForControl(active);
      },
      waitForControl: () => waitForControl(active),
      takeControlNote: () => {
        const note = active.takeoverNote;
        active.takeoverNote = undefined;
        return note;
      },
      controlVersion: () => active.controlVersion,
      progress: async (step: number) => {
        // Only a step of the list the run works on moves the cursor, and only when it changes.
        if (step >= 1 && step <= length && current?.planStep !== step)
          await update(active, { planStep: step });
      },
    };
  }

  /** The decisions for one part of the run, made by the person's own AI. */
  function decisions(active: Runtime, run: AgentRun, draft: RunDraft, stage: RunStage) {
    return ownKeyLoop({
      provider: active.model,
      // ponytail: fixed at the start. Switching to a text-only provider mid-run still sends it
      // the newest screenshot.
      seesImages: seesImages(active.provider),
      draft,
      plan: run.plan,
      consequentialSteps: run.consequentialSteps,
      setup: run.setup,
      stage,
      conversation: run.chat,
      logins: [...(active.passwords ?? [])].map(([site, { account }]) => ({
        site,
        ...(account ? { account } : {}),
      })),
      runId: active.id,
      // The setup and the steps share one run's turns.
      turns: Math.max(1, MAX_RUN_TURNS - (active.setupTurns ?? 0)),
    });
  }

  /**
   * The plan's setup steps, before anything records: the same executor, tools and rules as the
   * steps, in the tab or window the run records later. A setup step may sign in or accept a
   * consent screen as planned, so each counts as marked. The video starts after them.
   */
  async function prepare(active: Runtime, run: AgentRun, followTabs: boolean): Promise<void> {
    await update(active, { status: "running", preparing: true, activity: activity("model") });
    const driver = runDriver(active, followTabs);
    const draft = effective(run);
    // The setup's actions and turns in control go to the run, for the chat, never to the video's
    // journal. Their times count from the setup's start.
    const journal = createJournal(
      { id: active.id, startedAt: Date.now() },
      async (entry) => {
        // Keep failed reads for diagnostics. Successful reads would bury the actions.
        if (entry.kind === "inspect" && entry.outcome === "ok") return;
        const logged = { ...entry, ...(current?.planStep ? { planStep: current.planStep } : {}) };
        // ponytail: keeps the newest MAX_SETUP_LOG; a longer setup drops its oldest rows.
        await update(active, {
          setupLog: [...(current?.setupLog ?? []), logged].slice(-MAX_SETUP_LOG),
        });
      },
      () => redactSecrets(driver.url, active.secrets),
    );
    active.journal = journal;
    const turns = active.usage.turns;
    active.setupReport = await runGoal({
      ...executorOptions(
        active,
        driver,
        draft,
        { journal, recording: null },
        run.setup.map((_, index) => index + 1),
        run.setup.length,
      ),
      decide: decisions(active, run, draft, { kind: "setup" }),
    });
    active.setupTurns = active.usage.turns - turns;
    active.journal = undefined;
    active.control = undefined;
    // Video step numbers start at one again. Setup confirmations apply only to setup.
    active.protectedSteps = undefined;
    active.takeoverNote = undefined;
    await update(active, {
      status: "starting",
      preparing: undefined,
      planStep: undefined,
      activity: undefined,
    });
  }

  async function execute(active: Runtime, recording: Recording): Promise<void> {
    active.recording = recording;
    await update(active, {
      recordingId: recording.id,
      status: "running",
      activity: activity("model"),
    });
    const driver = runDriver(active, recording.source === "display" || active.screencast === true);
    const journal = createJournal(
      recording,
      async (entry) => {
        // The step the agent worked on when this entry ended; only the loop moves it.
        // The handoff keeps its wall duration. Its start and all later cues use media time.
        await appendJournal({
          ...entry,
          atMs: videoPosition(
            recording.startedAt,
            current?.videoClock,
            recording.startedAt + entry.atMs,
          ),
          ...(current?.planStep ? { planStep: current.planStep } : {}),
        });
        host.notify();
      },
      () => redactSecrets(driver.url, active.secrets),
    );
    active.journal = journal;
    await logControl(active);
    const run = current;
    if (!run) throw new Error("agent-not-active");
    const draft = effective(run);
    const message = await runGoal({
      ...executorOptions(
        active,
        driver,
        draft,
        { recording, journal },
        run.consequentialSteps,
        run.plan.length,
      ),
      decide: decisions(active, run, draft, {
        kind: "steps",
        ...(active.setupReport === undefined ? {} : { setupReport: active.setupReport }),
      }),
    });
    await finish(active, "complete", message);
  }

  // Keep browser receipts and tool IDs across a switch, not the previous model's private
  // reasoning or signatures. Leave the original history intact for the agent loop.
  function portableTurn(message: ChatMessage): ChatMessage {
    if (message.role !== "assistant") return message;
    return {
      role: "assistant",
      content: message.content,
      toolCalls: message.toolCalls?.map(({ id, name, arguments: args }) => ({
        id,
        name,
        arguments: args,
      })),
    };
  }

  /**
   * The model behind own-key runs. Before each call it checks permission, consent and the run's
   * token limit; after it, it counts the usage the provider reported. A provider that reports none
   * stops the run, because the limit can no longer be kept.
   */
  function guardedModel(
    connection: Connection,
    id: string,
    assertConsent: () => Promise<void>,
  ): Provider {
    let model = createModelProvider(connection);
    // A revived conversation can include another model's turns from before the worker restarted.
    let portableBefore: number | undefined;
    async function count(reported: TokenUsage | undefined): Promise<void> {
      const active = runtime;
      if (active?.id !== id) return;
      active.usage.turns += 1;
      if (reported && reported.inputTokens > 0 && reported.outputTokens > 0) {
        active.usage.inputTokens += reported.inputTokens;
        active.usage.outputTokens += reported.outputTokens;
      } else active.usage.usageUnknown = true;
      await usage(active);
    }
    return {
      get id() {
        return model.id;
      },
      get model() {
        return model.model;
      },
      async *createStream(messages, tools, options) {
        const signal = options?.signal ?? new AbortController().signal;
        // Snapshot once at the call boundary. Saving a selection never touches a live stream.
        const selected = await getConnection();
        signal.throwIfAborted();
        if (!selected) throw new RunError("agent-provider-required");
        const switched =
          selected.provider !== connection.provider || selected.model !== connection.model;
        if (portableBefore === undefined || switched) portableBefore = messages.length;
        if (!messages.some(({ role }) => role === "assistant")) portableBefore = 0;
        if (switched || selected.effort !== connection.effort) {
          model = createModelProvider(selected);
          connection = selected;
        }
        if (runtime?.id === id) runtime.provider = selected.provider;
        await requireHostPermission(connectionOrigin(selected), signal);
        await assertConsent();
        signal.throwIfAborted();
        const spent = runtime?.id === id ? runtime.usage : undefined;
        if (spent && spent.inputTokens + spent.outputTokens >= MAX_RUN_TOKENS)
          throw new RunError(
            "agent-token-limit",
            `${(spent.inputTokens + spent.outputTokens).toLocaleString("en-US")} tokens, limit ${MAX_RUN_TOKENS.toLocaleString("en-US")}.`,
          );
        let reported: TokenUsage | undefined;
        try {
          const boundary = portableBefore;
          const history = boundary
            ? messages.map((message, index) => (index < boundary ? portableTurn(message) : message))
            : messages;
          for await (const chunk of model.createStream(history, tools, options)) {
            if (chunk.usage) reported = chunk.usage;
            yield chunk;
          }
        } finally {
          await count(reported);
        }
        if (!reported?.inputTokens || !reported.outputTokens)
          throw new RunError(
            "agent-usage-unknown",
            `${model.id} ${model.model} sent no token counts for this answer.`,
          );
      },
    };
  }

  function consentCheck(id: string, mcpRequestId: string | undefined, signal: AbortSignal) {
    return async (): Promise<void> => {
      signal.throwIfAborted();
      if (mcpRequestId) {
        if (!host.assertMcpConsent) throw new Error("mcp-request-not-found");
        await host.assertMcpConsent(mcpRequestId, id);
      }
      signal.throwIfAborted();
    };
  }

  /** Show the agent's answer: a question, or a plan with its title, steps and sites. */
  async function settlePlanning(active: Runtime, outcome: PlanningOutcome): Promise<void> {
    clearTimeout(active.timer);
    const run = current;
    if (run?.id !== active.id) throw new Error("agent-not-active");
    const message = redactSecrets(outcome.message, active.secrets);
    if (outcome.kind === "question") {
      // A redaction can make a choice longer than the chat keeps.
      const choices = outcome.choices.map((choice) =>
        redactSecrets(choice, active.secrets).slice(0, 80),
      );
      const said: ChatEntry[] = message
        ? [{ role: "agent", text: message, ...(choices.length ? { choices } : {}) }]
        : [];
      await savePlanning(active);
      await update(active, { status: "question", message, chat: [...run.chat, ...said] });
      return;
    }
    const said: ChatEntry[] = message ? [{ role: "agent", text: message }] : [];
    const steps = outcome.steps.map((step) => redactSecrets(step, active.secrets));
    const setup = (outcome.setup ?? []).map((step) => redactSecrets(step, active.secrets));
    // A redaction can make a caption longer than a plan keeps.
    const captions = (outcome.captions ?? []).map((caption) =>
      redactSecrets(caption, active.secrets).slice(0, PLAN_CAPTION_MAX),
    );
    const title = planTitle(redactSecrets(outcome.title, active.secrets), await recentTitles());
    await savePlanning(active);
    await update(active, {
      status: "approval",
      title,
      plan: steps,
      setup,
      ...revisedAssignments(run, setup, steps),
      captions,
      consequentialSteps: outcome.consequentialSteps,
      opens: outcome.opens,
      message,
      draft: RunDraftSchema.parse({ ...run.draft, allowedOrigins: outcome.origins }),
      chat: [
        ...run.chat,
        ...said,
        { role: "plan", title, ...(setup.length ? { setup } : {}), steps },
      ],
    });
  }

  async function savePlanning(active: Runtime): Promise<void> {
    await chrome.storage.session.set({ [PLANNING_KEY]: active.planning });
  }

  /**
   * One planning turn in the background; the panel follows the run's status. `recover` may put
   * the run back the way it was after a failed turn; otherwise the failure ends the run.
   */
  function launchPlanning(
    active: Runtime,
    turn: () => Promise<PlanningOutcome>,
    recover?: (error: unknown) => Promise<boolean>,
  ): void {
    active.timer = setTimeout(() => {
      // The AI never answered this turn. That says nothing about the video's length.
      const waited = `No answer within ${PLANNING_MS / 1000} s.`;
      void finish(active, "failed", "", new RunError("model-timeout", waited)).catch(host.notify);
    }, PLANNING_MS);
    launch(active, async () => {
      let outcome: PlanningOutcome;
      try {
        outcome = await turn();
      } catch (error) {
        if (active.controller.signal.aborted || !(await recover?.(error))) throw error;
        return;
      }
      await settlePlanning(active, outcome);
    });
  }

  /** The draft as the model sees it: saved instructions, the kind of video, then the task's own. */
  function effective(run: AgentRun): RunDraft {
    return RunDraftSchema.parse({
      ...run.draft,
      instructions: [
        run.savedInstructions ?? "",
        run.template ? VIDEO_TEMPLATES[run.template].rules : "",
        run.draft.instructions,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  }

  /**
   * given: a plan an AI app wrote. It skips planning and shows for Start; the conversation still
   * holds it, so the person can change it.
   */
  async function plan(
    draft: RunDraft,
    mcpRequestId?: string,
    includeSavedInstructions = true,
    given?: Plan,
    asked: RunRequest = {},
  ): Promise<AgentRun> {
    draft = RunDraftSchema.parse(draft);
    await ready();
    if (isRunActive(current) || runtime !== null || setup !== null || jobs !== 0)
      throw new Error("agent-already-active");
    // Reserve synchronously before the first read so two panels cannot start two model calls.
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const pendingSetup = { id, controller };
    setup = pendingSetup;
    const assertConsent = consentCheck(id, mcpRequestId, controller.signal);
    const previous = current;
    const dismissed: unknown = await chrome.storage.session
      .get(CHAT_DISMISSED_KEY)
      .then((items) => items[CHAT_DISMISSED_KEY])
      .catch(() => undefined);
    const conversationId =
      previous && !previous.mcpRequestId && previous.id !== dismissed
        ? (previous.conversationId ?? previous.id)
        : id;
    current = {
      id,
      recordingId: null,
      tabId: 0,
      draft,
      ...(mcpRequestId ? { mcpRequestId } : { conversationId }),
      ...asked,
      includeSavedInstructions,
      plan: [],
      setup: [],
      captions: [],
      consequentialSteps: [],
      chat: [],
      status: "planning",
      source: null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      usageUnknown: false,
      pending: null,
      message: "",
      ...NO_ERROR,
    };
    try {
      const connection = await getConnection();
      controller.signal.throwIfAborted();
      if (
        connection &&
        !(await chrome.permissions.contains({
          origins: [originPermission(connectionOrigin(connection))],
        }))
      )
        throw new Error("browser-permission");
      controller.signal.throwIfAborted();
      const target = await host.target(asked.tabId);
      controller.signal.throwIfAborted();
      const targetOrigin = target ? new URL(target.url).origin : null;
      if (!target || !targetOrigin || !draft.allowedOrigins.includes(targetOrigin))
        throw new Error("browser-origin");
      const savedInstructions =
        includeSavedInstructions && host.getSavedInstructions
          ? await host.getSavedInstructions().catch(() => {
              throw new Error("agent-instructions-unavailable");
            })
          : "";
      await assertConsent();
      const secrets = await runSecrets();
      const cleanDraft = RunDraftSchema.parse({
        ...draft,
        goal: redactSecrets(draft.goal, secrets),
        instructions: redactSecrets(draft.instructions, secrets),
      });
      // Planning reads the page once, without the debugger, so the plan names real things.
      const read: PageSnapshot | null = await readPage(target.id, targetOrigin).catch(() => null);
      const page = read && scrubPage(read, secrets);
      controller.signal.throwIfAborted();
      const base: RuntimeBase = {
        id,
        controller,
        usage: { turns: 0, inputTokens: 0, outputTokens: 0, usageUnknown: false },
        secrets,
        controlVersion: 0,
      };
      if (!connection) throw new Error("agent-provider-required");
      const active: Runtime = {
        ...base,
        provider: connection.provider,
        model: guardedModel(connection, id, assertConsent),
        planning: { runId: id, messages: [], baseOrigins: cleanDraft.allowedOrigins },
      };
      runtime = active;
      await publish({
        ...current,
        tabId: target.id,
        draft: cleanDraft,
        savedInstructions: redactSecrets(savedInstructions, secrets),
        chat: [{ role: "user", text: cleanDraft.goal }],
      });
      await assertConsent();
      const run = current;
      const effectiveDraft = effective(run);
      if (given) {
        // No model call: the plan is shown as the agent's own answer. A change the person asks
        // for continues this conversation, which already holds the plan.
        active.planning.messages = [
          { role: "user", content: planningRequest(effectiveDraft, page) },
          { role: "assistant", content: givenPlanText(given) },
        ];
        await settlePlanning(active, {
          kind: "plan",
          title: given.title,
          steps: given.steps,
          setup: given.setup ?? [],
          captions: planCaptions(given),
          consequentialSteps: planMarks(given),
          origins: planOrigins(cleanDraft, given.sites),
          ...(given.opens ? { opens: given.opens } : {}),
          message: "",
        });
        return current;
      }
      launchPlanning(active, async () => {
        const planned = await planOwnKey({
          provider: active.model,
          draft: effectiveDraft,
          history: [],
          message: planningRequest(effectiveDraft, page, await recentTitles()),
          runId: id,
          signal: active.controller.signal,
        });
        active.planning.messages = planned.history;
        return planned.outcome;
      });
      return run;
    } catch (error) {
      const failed = controller.signal.aborted
        ? { error: "agent-stopped", errorDetail: "The run was stopped before planning finished." }
        : failure(error, runtime?.id === id ? runtime.secrets : []);
      if (current.id === id && isRunActive(current))
        await publish({ ...current, status: "failed", ...failed });
      if (runtime?.id === id) {
        runtime.controller.abort();
        runtime = null;
      }
      throw new Error(failed.error);
    } finally {
      if (setup === pendingSetup) setup = null;
    }
  }

  /**
   * Rebuild the runtime of a run that waits for the person after the worker restarted.
   * Nothing is replayed: the planning history comes from session storage.
   */
  async function revive(id: string, paused = false): Promise<{ run: AgentRun; active: Runtime }> {
    const run = current;
    if (run?.id !== id || (!paused && !waitsForPerson(run))) throw new Error("agent-not-active");
    if (runtime?.id === id) return { run, active: runtime };
    if (runtime !== null || setup !== null || jobs !== 0) throw new Error("agent-already-active");
    const controller = new AbortController();
    const pendingSetup = { id, controller };
    setup = pendingSetup;
    try {
      const assertConsent = consentCheck(id, run.mcpRequestId, controller.signal);
      const { turns, inputTokens, outputTokens, usageUnknown } = run;
      const base: RuntimeBase = {
        id,
        controller,
        usage: { turns, inputTokens, outputTokens, usageUnknown },
        secrets: [],
        controlVersion: 0,
      };
      const connection = await getConnection();
      if (!connection) throw new Error("agent-provider-required");
      const stored: Record<string, unknown> = await chrome.storage.session.get(PLANNING_KEY);
      const saved = PlanningStateSchema.safeParse(stored[PLANNING_KEY]);
      const active: Runtime = {
        ...base,
        secrets: await runSecrets(),
        provider: connection.provider,
        model: guardedModel(connection, id, assertConsent),
        planning:
          saved.success && saved.data.runId === id
            ? saved.data
            : {
                runId: id,
                messages: planningTalk(run, effective(run)),
                baseOrigins: run.draft.allowedOrigins,
              },
      };
      // A stop while this was restoring owns the run; never install a runtime after it.
      controller.signal.throwIfAborted();
      runtime = active;
      return { run, active };
    } catch (error) {
      if (runtime?.id === id) runtime = null;
      throw new Error(controller.signal.aborted ? "agent-stopped" : safeCode(error));
    } finally {
      if (setup === pendingSetup) setup = null;
    }
  }

  async function activeOrRevived(id: string): Promise<{ run: AgentRun; active: Runtime }> {
    if (runtime?.id === id && current?.id === id && isRunActive(current))
      return { run: current, active: runtime };
    return revive(id);
  }

  async function reply({
    id,
    message: raw,
    reviewedAt,
    replaceGoal,
  }: Extract<AgentRequest, { type: "reply" }>): Promise<AgentRun> {
    const { active } = await activeOrRevived(id);
    // Read the run after the await: a reply from another panel may have taken this turn.
    const run = current;
    if (
      run?.id !== id ||
      !waitsForPerson(run) ||
      (reviewedAt !== undefined && reviewedAt !== run.updatedAt) ||
      (replaceGoal && (run.status !== "approval" || reviewedAt === undefined))
    )
      throw new Error("agent-not-ready");
    const text = redactSecrets(raw.trim(), active.secrets);
    const message = replaceGoal
      ? `Replace the video goal and revise the plan for review:\n${text}`
      : text;
    if (message.length > PLAN_MESSAGE_MAX) throw new Error("agent-plan-too-long");
    // A reply that failed never reached the agent; this one takes its place.
    const said = run.chat.filter((entry) => !(entry.role === "user" && entry.unsent));
    const sent: ChatEntry = { role: "user", text, ...(replaceGoal ? { replaceGoal } : {}) };
    const revisedDraft = replaceGoal ? { ...run.draft, goal: text } : run.draft;
    await update(active, {
      status: "planning",
      draft: revisedDraft,
      plan: [],
      setup: [],
      captions: [],
      consequentialSteps: [],
      message: "",
      ...NO_ERROR,
      chat: [...said, sent],
    });
    launchPlanning(
      active,
      async () => {
        // Each plan's sites join the starting sites, not the previous plan's.
        const draft = RunDraftSchema.parse({
          ...effective(run),
          goal: revisedDraft.goal,
          allowedOrigins: active.planning.baseOrigins,
        });
        const planned = await planOwnKey({
          provider: active.model,
          draft,
          history: active.planning.messages,
          message,
          runId: id,
          signal: active.controller.signal,
        });
        active.planning.messages = planned.history;
        return planned.outcome;
      },
      async (error) => {
        // The history keeps only replies that got an answer, so a reply that failed for a passing
        // reason can be sent again.
        if (!PASSING_FAILURES.has(safeCode(error))) return false;
        clearTimeout(active.timer);
        await update(active, {
          status: run.status,
          draft: run.draft,
          plan: run.plan,
          setup: run.setup,
          captions: run.captions,
          consequentialSteps: run.consequentialSteps,
          message: run.message,
          ...failure(error, active.secrets),
          chat: [...said, { ...sent, unsent: true }],
        });
        return true;
      },
    );
    if (!current) throw new Error("agent-not-active");
    return current;
  }

  async function stop(id: string): Promise<void> {
    if (setup?.id === id && current?.id === id && runtime === null && isRunActive(current)) {
      const stopping = current;
      setup.controller.abort();
      setup = null;
      await publish({ ...stopping, status: "stopped", pending: null });
      // The setup may be a waiting run being revived; its planning history ends with it.
      await chrome.storage.session.remove(PLANNING_KEY).catch(() => undefined);
      return;
    }
    if (current?.id === id && runtime === null && waitsForPerson(current)) {
      // Waiting after a worker restart: nothing local runs.
      await publish({ ...current, status: "stopped", pending: null });
      await chrome.storage.session.remove(PLANNING_KEY).catch(() => undefined);
      return;
    }
    const { active } = requireRun(id);
    await finish(active, "stopped");
  }

  async function cancelMcpPlan(requestId: string): Promise<void> {
    await ready();
    if (current?.mcpRequestId === requestId && isRunActive(current)) await stop(current.id);
  }

  function armTimers(active: Runtime, deadlineAt: number, remaining: number): ActiveClock {
    const outOfTime = (budget: "total" | "work") => () => {
      const detail =
        budget === "total"
          ? `${RUN_WALL_MS / 60_000} minutes in all.`
          : `${RUN_ACTIVE_MS / 60_000} minutes of agent work, not counting waits for the person.`;
      void finish(active, "failed", "", new RunError("agent-time-limit", detail), budget).catch(
        host.notify,
      );
    };
    active.timer = setTimeout(outOfTime("total"), deadlineAt - Date.now());
    active.clock = activeClock(remaining, outOfTime("work"));
    return active.clock;
  }

  async function start(message: Extract<AgentRequest, { type: "start" }>): Promise<AgentRun> {
    const { active } = await activeOrRevived(message.id);
    // Read the run after the await, so two start requests cannot both start it.
    const run = current;
    if (
      run?.id !== message.id ||
      run.status !== "approval" ||
      (message.unattended && planNeedsReview(run)) ||
      (message.reviewedAt !== undefined && message.reviewedAt !== run.updatedAt)
    )
      throw new Error("agent-not-ready");
    const deadlineAt = Date.now() + RUN_WALL_MS;
    await update(active, { status: "starting", source: message.source, deadlineAt, ...NO_ERROR });
    armTimers(active, deadlineAt, RUN_ACTIVE_MS).run();
    launch(active, async () => {
      let recording: Recording;
      try {
        recording = await openCapture(active, run, message);
      } catch (error) {
        if (error instanceof SetupStop) return finish(active, "stopped", "", error);
        if (!(await backToApproval(active, error))) throw error;
        return;
      }
      await execute(active, recording);
    });
    if (!current) throw new Error("agent-not-active");
    return current;
  }

  /**
   * Checks the tab, sites and browser, runs the plan's setup steps if it has any, then starts the
   * camera or adopts the running video. A plan is about its sites, not one tab: any tab on a site
   * of the plan can start it, and the run then belongs to that tab, or to the window Enarro opens
   * for a screen or window recording.
   */
  async function openCapture(
    active: Runtime,
    run: AgentRun,
    message: Extract<AgentRequest, { type: "start" }>,
  ): Promise<Recording> {
    const target = await (run.mcpRequestId
      ? host.target(run.tabId, run.mcpRequestId)
      : host.target());
    if (!target || !run.draft.allowedOrigins.includes(new URL(target.url).origin))
      throw new Error("browser-tab-site");
    // Start in the panel asks Chrome in the click. A start nobody clicked (an AI app's request)
    // cannot ask, so a site Chrome has not allowed waits for the person's Start.
    const missing: string[] = [];
    for (const origin of run.draft.allowedOrigins)
      if (!(await chrome.permissions.contains({ origins: [originPermission(origin)] })))
        missing.push(new URL(origin).host);
    if (missing.length)
      throw new RunError(
        "browser-site-access",
        `Chrome has not let Enarro open ${missing.join(", ")} yet.`,
      );
    const existing = await host.activeRecording();
    active.controller.signal.throwIfAborted();
    if (run.mcpRequestId && existing) throw new Error("agent-mcp-recording-active");
    // Setup steps stay out of the video, so they never run inside a video that already records.
    if (existing && run.setup.length) throw new Error("agent-setup-recording");
    if (existing?.source === "tab" && existing.tabId !== target.id)
      throw new Error("agent-wrong-recording");
    if (existing && (await recordingLanguage(existing.id)) !== run.draft.language)
      throw new Error("agent-wrong-recording");
    active.controller.signal.throwIfAborted();
    active.followSiteTabs = Boolean(
      !existing &&
      message.followSiteTabs &&
      !message.unattended &&
      message.reviewedAt === run.updatedAt &&
      offersSiteTabs(run),
    );
    if (active.followSiteTabs && !(await chrome.permissions.contains(SITE_TAB_PERMISSION)))
      throw new RunError(
        "browser-permission",
        "Allow navigation access before recording to follow the site's new tab.",
      );
    if (existing) await releaseBrowser(existing.id, target.id);
    active.controller.signal.throwIfAborted();
    // Screen recordings and AI app requests work in the conversation's own window, never in a
    // tab of the person's that was only read for planning.
    let home = target;
    if (!existing && (message.source === "display" || run.mcpRequestId) && host.openRunWindow) {
      const opened = await host.openRunWindow(run, target, message.source);
      active.window = { ...opened, from: target.id };
      home = opened.tab;
      active.controller.signal.throwIfAborted();
      if (!run.draft.allowedOrigins.includes(new URL(home.url).origin))
        throw new Error("browser-tab-site");
    }
    await prepareBrowser(active.id, home.id, run.draft.allowedOrigins);
    // One password per site: the one the person typed, else the AI app's, else a login saved
    // for it (the one they picked on the plan, else the one the plan names, else the newest).
    const typed = message.passwords ?? [];
    const fromApp = (run.mcpRequestId && (await host.appLogins?.(run.mcpRequestId))) || [];
    const given = [
      ...typed,
      ...fromApp
        .filter(
          ({ origin }) =>
            run.draft.allowedOrigins.includes(origin) &&
            !typed.some((item) => item.origin === origin),
        )
        .map((login) => ({ ...login, fromApp: true as const })),
    ];
    const saved = await savedPasswords(
      run.draft.allowedOrigins.filter((origin) => !given.some((item) => item.origin === origin)),
      message.logins,
      planWords(run),
    );
    active.controller.signal.throwIfAborted();
    takePasswords(active, run, [...given, ...saved]);
    // The person's own video: the run joins it only once nothing else can fail first.
    if (existing) {
      active.recording = existing;
      await update(active, { recordingId: existing.id, source: existing.source, tabId: target.id });
      return existing;
    }
    active.screencast = message.source === "tab" && followsRunTabs(run);
    await update(active, { tabId: home.id });
    if (run.setup.length)
      await prepare(active, run, message.source === "display" || active.screencast);
    await update(active, { recordingId: active.id });
    const capture = await host.startCapture(
      active.id,
      message.source,
      home,
      run.title ?? run.draft.goal.slice(0, 160),
      run.draft.language,
      run.opens,
      active.screencast,
    );
    if (capture) {
      active.recording = capture;
    } else {
      // Screen capture: its own page records once the person picks what to share. Only the
      // wall clock counts while it waits; the setup and the work after the picker still count.
      active.clock?.pause();
      active.recording = await new Promise<Recording>((resolve, reject) => {
        const stop = () => reject(new Error("agent-stopped"));
        active.capture = (saved) => {
          active.controller.signal.removeEventListener("abort", stop);
          active.recording = saved;
          resolve(saved);
        };
        active.controller.signal.addEventListener("abort", stop, { once: true });
        if (active.controller.signal.aborted) stop();
        else
          void getRecording(active.id).then((saved) => {
            if (saved?.status === "recording") active.capture?.(saved);
          }, reject);
      });
      active.capture = undefined;
      // The person picked what to share on Enarro's page; the run's window comes back to the front.
      await active.window?.focus().catch(() => undefined);
    }
    active.controller.signal.throwIfAborted();
    return active.recording;
  }

  /**
   * A start that failed before anything was recorded or done leaves the plan waiting, with the
   * reason, so Start recording works again. Once a recording exists, or the agent could act in
   * its setup steps, the run ends as any failure does.
   */
  async function backToApproval(active: Runtime, error: unknown): Promise<boolean> {
    if (active.controller.signal.aborted || active.recording || active.driver) return false;
    // A camera that began may have saved a recording under the run's ID before it failed.
    if (
      current?.recordingId === active.id &&
      (await getRecording(active.id).then(
        (saved) => saved !== undefined,
        () => true,
      ))
    )
      return false;
    clearTimeout(active.timer);
    active.clock?.stop();
    active.clock = undefined;
    active.capture = undefined;
    clearPasswords(active);
    await releaseBrowser(active.id).catch(() => undefined);
    await host.cancelCapture(active.id).catch(() => undefined);
    // The next Start can reuse the conversation window. Never close a whole window on failure.
    const opened = active.window;
    active.window = undefined;
    await update(active, {
      status: "approval",
      deadlineAt: undefined,
      recordingId: null,
      source: null,
      pending: null,
      ...(opened ? { tabId: opened.from } : {}),
      ...failure(error, active.secrets),
    });
    return true;
  }

  async function listSavedOrDraftModels(
    message: Extract<AgentRequest, { type: "models" }>,
  ): Promise<SignInModel[]> {
    const { provider } = message;
    const saved = await savedConnection(provider);
    const savedKey = saved && !("credential" in saved) ? saved : null;
    const rawBase = editableAddress(provider) ? message.baseUrl?.trim() || undefined : undefined;
    if (rawBase !== undefined && !validEndpoint(rawBase)) throw new Error("agent-invalid-endpoint");
    if (provider === "custom" && !rawBase) throw new Error("agent-invalid-endpoint");
    const sameSaved =
      savedKey !== null && (!editableAddress(provider) || savedKey.baseUrl === rawBase);
    const apiKey = message.apiKey?.trim() || (sameSaved ? savedKey.apiKey : "");
    if (needsKey(provider) && !apiKey) throw new Error("agent-key-required");
    const origin = connectionOrigin({
      provider,
      ...(rawBase === undefined ? {} : { baseUrl: rawBase }),
    });
    if (!(await chrome.permissions.contains({ origins: [originPermission(origin)] })))
      throw new Error("agent-permission");
    try {
      const models = await listKeyModels({
        provider,
        apiKey,
        ...(rawBase === undefined ? {} : { baseUrl: rawBase }),
      });
      const listed = z.array(SignInModelSchema).parse(models);
      // The saved connection's own list names its model for the pages.
      if (sameSaved && (await nameSavedModel(provider, listed).catch(() => false))) host.notify();
      return listed;
    } catch (error) {
      const code = modelErrorCode(error);
      if (code === "model-auth") throw new Error("model-auth");
      if (code === "model-unavailable" || code === "model-timeout")
        throw new Error("model-unavailable");
      throw new Error("agent-models-failed");
    }
  }

  function ownRunId(): string | undefined {
    return isRunActive(current) ? current?.id : undefined;
  }

  async function handle(message: AgentRequest): Promise<unknown> {
    await ready();
    switch (message.type) {
      case "status":
        return current;
      case "settings":
        return { ...(await aiSettings()), ownRunId: ownRunId() };
      case "models":
        return listSavedOrDraftModels(message);
      // Credentials and endpoints stay fixed. The user can pick another saved AI between calls.
      case "save-connection":
        if (isRunActive(current)) throw new Error("agent-already-active");
        await saveConnection(message.connection, message.remember);
        return connectionSettings(message.connection.provider);
      case "forget-connection":
        if (isRunActive(current)) throw new Error("agent-already-active");
        await forgetConnection(message.provider);
        return null;
      case "switch-connection": {
        if (message.runId !== ownRunId()) throw new Error("agent-not-ready");
        const switched = await switchConnection(message.provider, async (selected) => {
          if (message.runId)
            await requireHostPermission(connectionOrigin(selected), new AbortController().signal);
          if (message.runId !== ownRunId()) throw new Error("agent-not-ready");
        });
        if (!switched) throw new Error("agent-provider-required");
        return null;
      }
      case "choose-model":
      case "choose-effort": {
        const { provider } = message;
        const patch =
          message.type === "choose-model"
            ? { model: message.model, modelName: message.modelName }
            : { effort: message.effort };
        if (!(await updateConnection(provider, patch))) throw new Error("agent-provider-required");
        return connectionSettings(provider);
      }
      case "passwords":
        return savedLogins();
      case "save-password":
        await savePassword(message.origin, message.username, message.password, message.remember);
        // A password saved while a run is active is hidden from that run too.
        hide(runtime, [message.password]);
        host.notify();
        return savedLogins();
      case "forget-password": {
        const origin = await forgetPassword(message.id);
        if (runtime && origin) dropPassword(runtime, origin, message.id);
        host.notify();
        return savedLogins();
      }
      case "plan": {
        const again = message.retry === undefined ? undefined : retryPlan(message.retry);
        return plan(
          message.draft,
          message.mcpRequestId,
          message.includeSavedInstructions,
          again?.plan,
          again?.asked ?? templateRequest(message.template),
        );
      }
      case "assign-step": {
        const { active } = await activeOrRevived(message.id);
        const run = current;
        if (
          run?.id !== message.id ||
          run.status !== "approval" ||
          message.reviewedAt !== run.updatedAt ||
          !run[message.part][message.step - 1]
        )
          throw new Error("agent-not-ready");
        await update(active, {
          manualSteps: withStep(run.manualSteps, message.part, message.step, message.manual),
        });
        return current;
      }
      case "reply":
        return reply(message);
      case "start":
        return start(message);
      case "stop": {
        if (
          message.handoffId &&
          (current?.status !== "takeover" || message.handoffId !== current.handoffId)
        )
          throw new Error("agent-not-ready");
        await stop(message.id);
        return current;
      }
      case "approve-action":
      case "decline-action": {
        const { run, active } = requireRun(message.id);
        if (run.status !== "action" || run.pending?.id !== message.actionId || !active.gate)
          throw new Error("agent-action-expired");
        // A skip keeps control with the agent: it reads the note, if any, and picks again.
        active.gate(
          message.type === "approve-action"
            ? { approved: true }
            : { approved: false, ...(message.note ? { note: message.note } : {}) },
        );
        active.gate = undefined;
        return current;
      }
      case "takeover": {
        const { run, active } = requireRun(message.id);
        if (active.changingCapture || !["running", "action"].includes(run.status))
          throw new Error("agent-not-ready");
        active.controlVersion += 1;
        active.driver?.interrupt();
        openControl(active, "person");
        await update(active, {
          status: "takeover",
          controlTabId: active.driver?.currentTabId,
          pending: null,
          message: "",
          notice: undefined,
          handoffId: crypto.randomUUID(),
        });
        active.gate?.({ approved: false });
        return current;
      }
      case "resume": {
        const { run, active } = requireRun(message.id);
        if (
          run.status !== "takeover" ||
          active.changingCapture ||
          (run.notice?.confirmOnly && !message.manualDone) ||
          ((run.notice?.kind === "manual-step") !== Boolean(message.manualDone) &&
            !canConfirmStep(run)) ||
          (run.notice?.terminal && message.note) ||
          ((message.note || message.manualDone) && !message.handoffId) ||
          (message.handoffId && message.handoffId !== run.handoffId)
        )
          throw new Error("agent-not-ready");
        let videoClock = run.videoClock;
        if (videoClock?.paused) {
          if (!active.recording || message.handoffId !== run.handoffId)
            throw new Error("agent-not-ready");
          active.changingCapture = true;
          try {
            // Consume the checkpoint before the recorder can unpause, even across a second restart.
            await chrome.storage.session.remove(PAUSE_KEY);
            await reconnect(active, run);
            videoClock = await host.setCapturePaused(active.recording, false);
            active.controller.signal.throwIfAborted();
          } catch (error) {
            // Never continue acting when the recorder did not acknowledge resuming.
            await finish(active, "failed", "", error);
            throw error;
          } finally {
            active.changingCapture = false;
          }
        }
        if (message.manualDone && run.planStep && canConfirmStep(run)) {
          (active.protectedSteps ??= new Set()).add(run.planStep);
          active.takeoverNote = `The user completed step ${run.planStep}. Do not repeat it. Verify the result and continue from the next unfinished step.`;
        }
        if (message.note) {
          active.takeoverNote = redactSecrets(
            [active.takeoverNote, message.note].filter(Boolean).join("\n"),
            active.secrets,
          )
            .slice(-DECLINE_NOTE_MAX)
            .trim();
        }
        active.driver?.invalidateSnapshot();
        closeControl(active);
        // The agent reads the page again before its next step.
        await update(active, {
          status: "running",
          videoClock,
          controlTabId: undefined,
          ...(message.manualDone && run.planStep
            ? {
                completedSteps: withStep(
                  run.completedSteps,
                  run.preparing ? "setup" : "plan",
                  run.planStep,
                  true,
                ),
              }
            : {}),
          pending: null,
          message: "",
          notice: undefined,
          handoffId: undefined,
          activity: activity("model"),
        });
        if (active.restored && active.recording) {
          const recording = active.recording;
          active.restored = undefined;
          active.resume?.();
          active.resume = undefined;
          launch(active, () => execute(active, recording));
        } else active.resume?.();
        return current;
      }
    }
  }

  async function recordingChanged(recording: Recording): Promise<void> {
    await ready();
    const active = runtime;
    if (!active || !isRunActive(current)) return;
    if (recording.id === active.id && recording.status === "recording" && active.capture)
      active.capture(recording);
    if (active.recording?.id === recording.id && recording.status !== "recording")
      await finish(active, "failed", "", new RunError("agent-recording-ended"));
  }

  async function stopForRecording(id: string): Promise<void> {
    await ready();
    const active = runtime;
    if (active && (active.recording?.id === id || active.id === id) && isRunActive(current))
      await finish(active, "stopped");
  }

  async function canStartCapture(id: string): Promise<boolean> {
    await ready();
    return (
      current?.id === id &&
      current.status === "starting" &&
      runtime?.id === id &&
      !runtime.controller.signal.aborted
    );
  }

  /**
   * Adds secrets to the run's own list, so the loop, the journal, the chat and its error all scrub
   * with them from the next word on. Nothing when that run has ended meanwhile.
   */
  function hide(active: Runtime | null, secrets: readonly string[]): void {
    if (!active || runtime !== active) return;
    for (const secret of secrets) if (!active.secrets.includes(secret)) active.secrets.push(secret);
  }

  // A plan token renewed mid-run is a new secret, so the run hides each token it is about to send.
  onSignInTokens((tokens) => hide(runtime, tokens));

  /** A voice key saved while a run is active joins what the run hides, with every saved AI's. */
  async function refreshSecrets(): Promise<void> {
    const active = runtime;
    if (active) hide(active, await runSecrets());
  }

  /** Plans a request an AI app sent. Its own plan, when it has one, comes from the MCP inbox. */
  /**
   * The plan of a run that ended before its video recorded anything, to approve again after the
   * person fixed what stopped it. An AI app's request ends with its run, so the app asks again.
   */
  function retryPlan(id: string): { plan: Plan; asked: RunRequest } {
    const run = current;
    if (
      run?.id !== id ||
      (run.status !== "failed" && run.status !== "stopped") ||
      run.recordingId !== null ||
      run.mcpRequestId ||
      !run.title ||
      !run.plan.length
    )
      throw new Error("agent-not-ready");
    return {
      plan: {
        title: run.title,
        steps: run.plan,
        ...(run.setup.length ? { setup: run.setup } : {}),
        ...(run.captions.length ? { captions: run.captions } : {}),
        consequentialSteps: run.consequentialSteps,
        sites: run.draft.allowedOrigins,
        ...(run.opens ? { opens: run.opens } : {}),
      },
      asked: {
        tabId: run.tabId,
        ...(run.site ? { site: run.site } : {}),
        ...(run.capture ? { capture: run.capture } : {}),
        ...(run.template ? { template: run.template } : {}),
      },
    };
  }

  async function planRequest(
    message: Extract<AgentRequest, { type: "plan" }>,
    given?: Plan,
    asked?: RunRequest,
  ): Promise<AgentRun> {
    await ready();
    return plan(
      message.draft,
      message.mcpRequestId,
      message.includeSavedInstructions,
      given,
      asked,
    );
  }

  return {
    handle,
    planRequest,
    recordingChanged,
    stopForRecording,
    canStartCapture,
    cancelMcpPlan,
    refreshSecrets,
  };
}
