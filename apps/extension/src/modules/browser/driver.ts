import { z } from "zod";
import { PROOF_ORIGIN } from "../../shared/protocol";
import type { CredentialRef, RunCredentials } from "./credentials";
import { keyEvents, type KeySpec, type Modifier } from "./keys";
import {
  EvaluationSchema,
  HOLDS_PASSWORD,
  SCRIPT_MAX,
  SCRIPT_TIMEOUT_MS,
  scriptError,
  scriptText,
  type ScriptOutcome,
} from "./script";
import { browserPage, PointSchema } from "./snapshot-script";
import { showTab } from "./screencast";
import { watchSiteTab } from "./site-tab";
import { MAX_RUN_TABS, SnapshotSchema, type PageSnapshot, type RunTab } from "@enarro/shared";
import {
  approvedOrigins,
  assertFilled,
  bounded,
  checkSignal,
  currentBrowserTab,
  FillResultSchema,
  PasswordStateSchema,
  ProofError,
  redactUrl,
  requireAllowedUrl,
  requireHostPermission,
  requireProofUrl,
  safeError,
  scriptResult,
  TIMEOUT_MS,
  UnconfirmedPress,
} from "./safety";

interface Session {
  recordingId: string;
  tabId: number;
  origins: readonly string[];
  requireHostPermission: boolean;
  controller: AbortController;
  dialog: AbortController;
  state: "preparing" | "ready" | "invalid";
  attached: boolean;
  driverStarted: boolean;
  attachment: Promise<void>;
  preparation: Promise<void>;
  release?: Promise<void>;
}

const sessions = new Map<number, Session>();
let listening = false;

function invalidate(session: Session): void {
  session.state = "invalid";
  session.controller.abort();
}

function listen(): void {
  if (listening) return;
  listening = true;
  chrome.debugger.onEvent.addListener((source, method) => {
    if (source.tabId === undefined || source.sessionId !== undefined) return;
    const session = sessions.get(source.tabId);
    if (!session) return;
    // Never read the dialog's text or what the person types into it.
    if (method === "Page.javascriptDialogOpening") session.dialog.abort();
    if (method === "Page.javascriptDialogClosed") session.dialog = new AbortController();
  });
  chrome.debugger.onDetach.addListener((source) => {
    const session = source.tabId === undefined ? undefined : sessions.get(source.tabId);
    if (session) {
      session.attached = false;
      invalidate(session);
    }
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    const session = sessions.get(tabId);
    if (session) {
      session.attached = false;
      invalidate(session);
    }
  });
}

function cleanup(session: Session): Promise<void> {
  invalidate(session);
  if (session.release) return session.release;
  const release = (async () => {
    try {
      await session.attachment;
    } catch {
      // A failed attach did not acquire a debugger and must not detach someone else's.
    }
    if (session.attached) {
      try {
        await chrome.debugger.detach({ tabId: session.tabId });
      } catch {
        throw new ProofError("browser");
      }
      session.attached = false;
    }
    if (sessions.get(session.tabId) === session) sessions.delete(session.tabId);
  })();
  session.release = release;
  void release.catch(() => {
    if (session.release === release) session.release = undefined;
  });
  return release;
}

/**
 * Wait, at most a second, for the tab to get shorter after the debugger bar appeared. A recording
 * sized before the bar keeps its first frame size, so the page would be letterboxed for the whole
 * take. A browser started without the bar (`--silent-debugger-extension-api`) just waits the second.
 */
async function debuggerBar(tabId: number, height: number | undefined, signal: AbortSignal) {
  for (let waited = 0; waited < 1000; waited += 50) {
    checkSignal(signal);
    if ((await chrome.tabs.get(tabId)).height !== height) return;
    await new Promise((done) => setTimeout(done, 50));
  }
}

export function prepareBrowser(
  recordingId: string,
  tabId: number,
  allowedOrigins?: readonly string[],
  mode: "attach" | "resume" = "attach",
): Promise<void> {
  if (!recordingId || !Number.isInteger(tabId) || tabId < 0)
    return Promise.reject(new ProofError("owner"));
  let origins: readonly string[];
  try {
    origins = approvedOrigins(allowedOrigins ?? [PROOF_ORIGIN]);
  } catch (error) {
    return Promise.reject(safeError(error));
  }
  // The scripted local fixture keeps its activeTab grant. Agent runs need explicit host access.
  const requirePermission = allowedOrigins !== undefined;
  listen();
  const existing = sessions.get(tabId);
  if (existing) {
    if (existing.recordingId !== recordingId) return Promise.reject(new ProofError("busy"));
    if (existing.state === "invalid") return Promise.reject(new ProofError("owner"));
    if (
      existing.requireHostPermission !== requirePermission ||
      existing.origins.join("\n") !== origins.join("\n")
    )
      return Promise.reject(new ProofError("origin"));
    return existing.preparation;
  }
  const session: Session = {
    recordingId,
    tabId,
    origins,
    requireHostPermission: requirePermission,
    controller: new AbortController(),
    dialog: new AbortController(),
    state: "preparing",
    attached: false,
    driverStarted: false,
    attachment: Promise.resolve(),
    preparation: Promise.resolve(),
  };
  sessions.set(tabId, session);
  session.attachment = (async () => {
    try {
      await currentBrowserTab(tabId, origins, session.controller.signal, requirePermission);
      checkSignal(session.controller.signal);
      if (mode === "resume") {
        // Chrome keeps this extension's debugger across worker restarts. Only its owner can
        // issue this read. Never reattach after a cancellation or take another debugger's tab.
        await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree");
        session.attached = true;
        return;
      }
      // Enarro's first debugger brings Chrome's "started debugging this browser" bar, which makes
      // every tab shorter. Read the height before, so the wait below knows the bar landed. Another
      // of Enarro's sessions means the bar is already up. (A DevTools or test-driver connection
      // brings no bar, so `chrome.debugger.getTargets()` cannot tell.)
      const barComing = ![...sessions.values()].some(
        (other) => other !== session && other.attached,
      );
      const height = barComing ? (await chrome.tabs.get(tabId)).height : undefined;
      await chrome.debugger.attach({ tabId }, "1.3");
      session.attached = true;
      if (height !== undefined) await debuggerBar(tabId, height, session.controller.signal);
    } catch (error) {
      throw error instanceof ProofError ? error : new ProofError("attach");
    }
  })();
  session.preparation = (async () => {
    try {
      await bounded(() => session.attachment, session.controller.signal);
      await currentBrowserTab(tabId, origins, session.controller.signal, requirePermission);
      await bounded(
        () =>
          chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", {
            enabled: true,
          }),
        session.controller.signal,
      );
      await bounded(
        () => chrome.debugger.sendCommand({ tabId }, "Page.enable"),
        session.controller.signal,
      );
      checkSignal(session.controller.signal);
      session.state = "ready";
    } catch (error) {
      // Keep a timed-out attach claimed until it settles, then detach a late success.
      await bounded(() => cleanup(session)).catch(() => undefined);
      throw safeError(error);
    }
  })();
  return session.preparation;
}

export async function releaseBrowser(recordingId: string, tabId?: number): Promise<void> {
  const owned = [...sessions.values()].filter(
    (session) =>
      session.recordingId === recordingId && (tabId === undefined || session.tabId === tabId),
  );
  await Promise.all(owned.map((session) => bounded(() => cleanup(session))));
}

type ProofPath = "/start" | "/details" | "/done" | "/finish";
export type BrowserSnapshot = PageSnapshot & { readonly documentId: string };

/** Tabs saved in the conversation's window, separate from the tabs claimed for this run. */
export interface ConversationTabs {
  find: (origin: string, inUse: readonly number[]) => Promise<chrome.tabs.Tab | undefined>;
  remember: (id: number, windowId: number) => Promise<void>;
}

// Session only. No document refs, addresses, account names or browser commands survive.
export const PausedTabsSchema = z
  .object({
    windowId: z.number().int(),
    current: z.number().int().nonnegative(),
    tabs: z
      .array(
        z
          .object({ tabId: z.number().int().nonnegative(), opener: z.number().int().nonnegative() })
          .strict(),
      )
      .min(1)
      .max(MAX_RUN_TABS),
  })
  .strict();
type PausedTabs = z.infer<typeof PausedTabsSchema>;

const VisibilitySchema = z.object({ result: z.object({ value: z.unknown() }) });

export interface AgentBrowserDriver {
  pausedTabs?: () => Promise<PausedTabs | undefined>;
  readonly currentTabId: number;
  /** A site may open its tab after the first page read, while the model is deciding. */
  readonly pendingTab: "watching" | "opened" | undefined;
  readonly signal: AbortSignal;
  readonly url: string;
  snapshot(checkPress?: string): Promise<BrowserSnapshot>;
  /**
   * careful: checks the page again before the press and before the release, and withholds the
   * release when it changed. For a control that may send, pay or delete. Otherwise the press and
   * release go out together, as TabRunner clicks.
   */
  click(ref: string, careful: boolean): Promise<{ x: number; y: number }>;
  fill(ref: string, text: string): Promise<void>;
  /** A JPEG of what the current tab shows, as base64. */
  screenshot(): Promise<string>;
  /** Runs the agent's script in the current tab's page, as TabRunner does. */
  evaluate(script: string): Promise<ScriptOutcome>;
  /**
   * Presses one key, or a chord, on whatever has focus. password: a key that types was not pressed,
   * because a password field holds one (see typeText).
   */
  pressKey(key: KeySpec, modifiers: readonly Modifier[]): Promise<"pressed" | "password">;
  /**
   * Types text into whatever has focus, as trusted input. password: nothing was typed, because a
   * password field holds one. Typing another account beside it would send that password with the
   * wrong account; fill clears it first.
   */
  typeText(text: string): Promise<"typed" | "password">;
  fillCredential(
    ref: string,
    credentials: RunCredentials,
    credential: CredentialRef,
    account?: string,
  ): Promise<void>;
  /** Whether this password field already holds a password, such as the browser's saved one. */
  passwordFilled(ref: string): Promise<boolean>;
  /**
   * Whether Chrome draws the run's current tab. A minimized window, or one on another desktop,
   * gives a screencast no frames, so the video would miss whatever the agent does there.
   */
  visible(): Promise<boolean>;
  navigate(url: string): Promise<void>;
  /** False when nothing on the page could move that way. */
  scroll(direction: "up" | "down"): Promise<boolean>;
  /** Shows another of the run's tabs, by the number the page's tab list gave it. */
  switchTab(tab: number): Promise<void>;
  /**
   * Whether openTab may open one more: the recording shows the run's other tabs too, and the run
   * has fewer than MAX_RUN_TABS.
   */
  canOpenTab(): boolean;
  /** Opens a new tab on an approved site and shows it, as a tab the current one opened. */
  openTab(url: string): Promise<void>;
  invalidateSnapshot(): void;
  interrupt(): void;
}

export interface BrowserDriver {
  readonly signal: AbortSignal;
  readonly url: string;
  snapshot(path: ProofPath): Promise<BrowserSnapshot>;
  click(ref: string): Promise<{ x: number; y: number }>;
  fillCredential(
    ref: string,
    credentials: RunCredentials,
    credential: CredentialRef,
  ): Promise<void>;
  waitForPath(path: ProofPath): Promise<void>;
}

interface BrowserOperation {
  signal: AbortSignal;
  check: () => void;
}

function pause(signal: AbortSignal, ms = 50): Promise<void> {
  checkSignal(signal);
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new ProofError("stopped"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** A page load can outlast one browser command. A run tab gets one more read. */
const PAGE_LOAD_MS = 30_000;
/**
 * How long a read waits for a tab passing through a site the plan does not list, as a sign-in
 * does on its way back to the app. ponytail: the video keeps showing that tab meanwhile; a tab
 * that stays there goes to the person, and their handoff pauses the video.
 */
const OFF_PLAN_MS = 10_000;
/** Mod in a key chord is Command on a Mac and Control elsewhere. */
const MAC = navigator.userAgent.includes("Mac");

/** Allow time for the click's browser events. Timing alone never identifies a tab. */
const NEW_TAB_WAIT_MS = 600;

/** One of a run's tabs the agent can use. */
interface RunTabEntry {
  /** The number the agent sees, from 1. A tab keeps it when it leaves and comes back. */
  tab: number;
  tabId: number;
  /** The tab that opened it. The run goes back there when this one closes. */
  opener: number;
  session: Session;
}
/** A tab the run opened that the agent does not use yet: loading, or on a site outside the plan. */
interface WaitingTab {
  tab: number;
  tabId: number;
  opener: number;
  /** The person was asked once to handle it. Asking again would loop. */
  asked: boolean;
  /** Why an approved tab is still waiting. No raw Chrome error or page data. */
  blocked?: "permission" | "attach";
  /** Where it was when the agent lost it. It comes back only from another page, or it would loop. */
  left?: string;
}

function hostOf(raw: string | undefined): string | undefined {
  try {
    return new URL(raw ?? "").host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * followTabs: the recording shows the run's other owned tabs too, so the agent may open them
 * explicitly. A site-created tab also needs an opt-in and a verified target from Chrome.
 */
function browserDriver(
  recordingId: string,
  tabId: number,
  runSignal: AbortSignal,
  followTabs = false,
  conversation?: ConversationTabs,
  followSiteTabs = false,
  paused?: PausedTabs,
) {
  checkSignal(runSignal);
  const owned = sessions.get(tabId);
  if (owned?.recordingId !== recordingId || owned.state !== "ready") throw new ProofError("owner");
  const session = owned;
  if (session.driverStarted) throw new ProofError("used");
  session.driverStarted = true;
  // The first tab ends the run when it closes. Other tabs only send the run back to their opener.
  const signal = AbortSignal.any([runSignal, session.controller.signal]);
  const home: RunTabEntry = { tab: 1, tabId, opener: tabId, session };
  const tabs: RunTabEntry[] = [home];
  const waiting: WaitingTab[] = [];
  let current = home;
  // Only a return of control lets the person change the agent's tab. A browser focus event
  // between open_tab / switch_tab and the next read is not another selection by the agent.
  let followSelection = false;
  // Retry an unreadable owned document in place, not in whichever window has the panel.
  let retryCurrent = false;
  let numbered = 1;
  /** The agent works in this tab now, and a recording that follows the run's tabs shows it. */
  function show(entry: RunTabEntry): void {
    current = entry;
    showTab(recordingId, entry.tabId);
  }
  if (paused) {
    if (paused.tabs[0]?.tabId !== tabId) throw new ProofError("owner");
    for (const { tabId: id, opener } of paused.tabs.slice(1)) {
      const saved = sessions.get(id);
      if (
        !followTabs ||
        saved?.recordingId !== recordingId ||
        saved.state !== "ready" ||
        saved.driverStarted
      )
        throw new ProofError("owner");
      saved.driverStarted = true;
      tabs.push({ tab: ++numbered, tabId: id, opener, session: saved });
    }
    const saved = tabs.find((entry) => entry.tabId === paused.current);
    if (!saved) throw new ProofError("owner");
    show(saved);
  } else show(home);
  let popup = false;
  function takePopup(): boolean {
    const pending = popup;
    popup = false;
    return pending;
  }
  let clickedAt = 0;
  let siteTab: ReturnType<typeof watchSiteTab>;
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  function openedTab(): boolean {
    return popup || Boolean(siteTab?.hasTarget);
  }
  function stopWatching() {
    clearTimeout(watchTimer);
    clickedAt = 0;
    const watch = siteTab;
    siteTab = undefined;
    watch?.stop();
    return watch;
  }
  function onPopup(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    if (
      method !== "Page.windowOpen" ||
      !tabs.some(({ tabId, session }) => tabId === source.tabId && session.state === "ready")
    )
      return;
    popup = true;
    siteTab?.opened(source.sessionId === undefined ? source.tabId : undefined, params);
  }
  if (session.requireHostPermission) {
    chrome.debugger.onEvent.addListener(onPopup);
    signal.addEventListener(
      "abort",
      () => {
        chrome.debugger.onEvent.removeListener(onPopup);
        stopWatching();
      },
      { once: true },
    );
  }
  let url = "";
  let latest: BrowserSnapshot | undefined;
  let revision = 0;
  let operationEpoch = 0;
  let inFlight: AbortController | undefined;

  function invalidateSnapshot(): void {
    latest = undefined;
    revision += 1;
  }

  function interrupt(): void {
    stopWatching();
    operationEpoch += 1;
    invalidateSnapshot();
    inFlight?.abort();
  }

  async function operation<T>(
    action: (active: BrowserOperation) => Promise<T>,
    reading = false,
  ): Promise<T> {
    checkSignal(signal);
    if (inFlight) throw new ProofError("busy");
    if (!reading) {
      if (openedTab()) throw new ProofError("stale");
      stopWatching();
    }
    const epoch = operationEpoch;
    const controller = new AbortController();
    const active: BrowserOperation = {
      signal: AbortSignal.any([signal, controller.signal]),
      check() {
        if (epoch !== operationEpoch) throw new ProofError("interrupted");
      },
    };
    inFlight = controller;
    try {
      const result = await action(active);
      active.check();
      checkSignal(signal);
      return result;
    } catch (error) {
      active.check();
      stopWatching();
      const safe = safeError(error);
      if (safe.code === "timeout" || safe.code === "browser") invalidate(current.session);
      throw safe;
    } finally {
      inFlight = undefined;
    }
  }

  async function perform<T>(active: BrowserOperation, action: () => Promise<T>): Promise<T> {
    const { tabId, session } = current;
    const dialog = session.dialog.signal;
    try {
      const result = await bounded(
        () => {
          active.check();
          return action();
        },
        AbortSignal.any([active.signal, dialog]),
      );
      active.check();
      return result;
    } catch (error) {
      if (dialog.aborted && !active.signal.aborted)
        throw new ProofError("dialog", undefined, tabId);
      throw error;
    }
  }

  async function guard(active: BrowserOperation, expectedUrl?: string): Promise<chrome.tabs.Tab> {
    active.check();
    checkSignal(active.signal);
    const entry = current;
    if (sessions.get(entry.tabId) !== entry.session || entry.session.state !== "ready")
      throw new ProofError("owner");
    if (entry.session.dialog.signal.aborted) throw new ProofError("dialog", undefined, entry.tabId);
    let tab: chrome.tabs.Tab;
    try {
      tab = await currentBrowserTab(
        entry.tabId,
        session.origins,
        active.signal,
        session.requireHostPermission,
      );
      active.check();
    } catch (error) {
      active.check();
      const safe = safeError(error);
      // Nothing acts on a page outside the plan. The tab stays the run's: a read waits for it to
      // come back, and a tab that stays away goes back to the person or the run's other tab.
      if (safe.code === "origin") throw new ProofError("off-plan", safe.site, entry.tabId);
      if (safe.code === "permission") invalidate(entry.session);
      throw safe;
    }
    url = redactUrl(requireAllowedUrl(tab.url, session.origins).href);
    if (expectedUrl !== undefined && url !== expectedUrl) throw new ProofError("page");
    checkSignal(active.signal);
    active.check();
    return tab;
  }

  /** The page the agent read must still be open before any input. If it moved on, read it again. */
  async function guardRead(
    active: BrowserOperation,
    expectedUrl?: string,
  ): Promise<chrome.tabs.Tab> {
    try {
      return await guard(active, expectedUrl);
    } catch (error) {
      throw error instanceof ProofError && error.code === "page" ? new ProofError("stale") : error;
    }
  }

  /** A feed can be usable while images are still loading. Only probe the committed top document. */
  async function interactive(active: BrowserOperation, origin: string): Promise<boolean> {
    try {
      const result = await perform(active, () =>
        chrome.scripting.executeScript({
          target: { tabId: current.tabId, frameIds: [0] },
          world: "ISOLATED",
          injectImmediately: true,
          func: (site: string) => location.origin === site && document.readyState !== "loading",
          args: [origin],
        }),
      );
      return scriptResult(result, z.boolean()).result;
    } catch (error) {
      // A busy renderer may miss the read-only probe. Check the tab again before the next one.
      if (error instanceof ProofError && error.code === "timeout") return false;
      throw error;
    }
  }

  async function waitForReady(active: BrowserOperation, path?: ProofPath): Promise<void> {
    const timeout = new AbortController();
    const limit = session.requireHostPermission ? PAGE_LOAD_MS : TIMEOUT_MS;
    const timer = setTimeout(() => timeout.abort(), limit);
    const waiting = { ...active, signal: AbortSignal.any([active.signal, timeout.signal]) };
    let away: { error: ProofError; until: number } | undefined;
    try {
      for (;;) {
        let tab: chrome.tabs.Tab;
        try {
          tab = await guard(waiting);
          away = undefined;
        } catch (error) {
          if (!(error instanceof ProofError) || error.code !== "off-plan") throw error;
          away = { error, until: away?.until ?? Date.now() + OFF_PLAN_MS };
          if (Date.now() >= away.until) throw error;
          await pause(waiting.signal, 250);
          active.check();
          continue;
        }
        const page = requireAllowedUrl(tab.url, session.origins);
        if (!tab.pendingUrl && (path === undefined || page.pathname === path)) {
          if (tab.status === "complete") return;
          if (
            session.requireHostPermission &&
            tab.status === "loading" &&
            (await interactive(waiting, page.origin))
          )
            return;
        }
        await pause(waiting.signal, 250);
        active.check();
      }
    } catch (error) {
      active.check();
      if (timeout.signal.aborted && !active.signal.aborted)
        throw away?.error ?? new ProofError("timeout");
      throw safeError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs one expression in the current tab's page. Undefined when it did not answer in time: the
   * page may still be running it.
   */
  async function evaluate(active: BrowserOperation, expression: string, replMode: boolean) {
    const { tabId } = current;
    const raw: unknown = await perform(active, () =>
      Promise.race([
        chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
          replMode,
          // What the DevTools console grants: a click the script makes counts as the person's.
          userGesture: true,
          timeout: SCRIPT_TIMEOUT_MS,
        }),
        new Promise<undefined>((resolve) => {
          AbortSignal.timeout(SCRIPT_TIMEOUT_MS + 500).addEventListener("abort", () =>
            resolve(undefined),
          );
        }),
      ]),
    );
    return EvaluationSchema.safeParse(raw).data;
  }

  /** Whether a password field on the page holds a value. A check that fails counts as yes. */
  async function holdsPassword(active: BrowserOperation): Promise<boolean> {
    const answer = await evaluate(active, HOLDS_PASSWORD, false);
    return answer?.result.value !== false;
  }

  /** The control behind a ref from the newest read. A click takes any kind; typing needs its own. */
  function takeControl(ref: string, kind?: "text" | "password") {
    const snapshot = latest;
    invalidateSnapshot();
    const control = snapshot?.controls.find(
      (item) => item.ref === ref && (kind === undefined || item.kind === kind),
    );
    if (!snapshot || !control) throw new ProofError("stale");
    return { snapshot, control };
  }

  /**
   * The tab, once its address is a real page or the wait is over. Undefined once it closed.
   * wait: false for a tab the person already handles, so a blank page never slows every read.
   */
  async function loaded(
    id: number,
    active: BrowserOperation,
    wait = true,
  ): Promise<chrome.tabs.Tab | undefined> {
    const deadline = wait ? Date.now() + TIMEOUT_MS : 0;
    let retried = false;
    for (;;) {
      const tab = await bounded(() => chrome.tabs.get(id), active.signal).catch(() => undefined);
      active.check();
      checkSignal(active.signal);
      if (!tab && wait && !retried) {
        // Chrome can reject a lookup while it rearranges tabs. Retry the read, not the open.
        retried = true;
        await pause(active.signal);
        continue;
      }
      if (!tab || /^https?:/.test(tab.url ?? "") || Date.now() >= deadline) return tab;
      await pause(active.signal);
      active.check();
    }
  }

  /** Makes a waiting tab one of the run's and shows it. False when Enarro cannot drive it. */
  async function adopt(item: WaitingTab, active: BrowserOperation): Promise<boolean> {
    const prepared = await prepareBrowser(
      recordingId,
      item.tabId,
      session.requireHostPermission ? session.origins : undefined,
    ).then(
      () => sessions.get(item.tabId),
      (error: unknown) => {
        item.blocked = safeError(error).code === "permission" ? "permission" : "attach";
        return undefined;
      },
    );
    active.check();
    if (prepared?.recordingId !== recordingId || prepared.state !== "ready") return false;
    const index = waiting.indexOf(item);
    if (index !== -1) waiting.splice(index, 1);
    const entry: RunTabEntry = {
      tab: item.tab,
      tabId: item.tabId,
      opener: item.opener,
      session: prepared,
    };
    tabs.push(entry);
    show(entry);
    // Chrome usually shows a new tab already. Make sure the video and the agent agree.
    await perform(active, () => chrome.tabs.update(item.tabId, { active: true }));
    return true;
  }

  /**
   * Before each page read: drop the run's tabs that closed, go where the person left the browser,
   * and take in the tabs the run opened on approved sites. A tab the agent cannot use asks the
   * person to handle it, once per tab.
   */
  async function follow(active: BrowserOperation): Promise<void> {
    // Don't hold up ordinary clicks for a slow sign-in API. Keep listening through a page
    // read and the model's turn. If either event arrived, give its counterpart time to land.
    const firstRead = clickedAt + (siteTab ? 2_500 : NEW_TAB_WAIT_MS);
    while (clickedAt && !openedTab() && Date.now() < firstRead) {
      await pause(active.signal);
      active.check();
    }
    clickedAt = 0;
    if (openedTab()) {
      const deadline = Date.now() + NEW_TAB_WAIT_MS;
      while (siteTab && !siteTab.ready && Date.now() < deadline) {
        await pause(active.signal);
        active.check();
      }
      const watch = stopWatching();
      takePopup();
      if (!followTabs) throw new ProofError("tab-recording");
      const id = await watch?.target(active.signal).catch(() => undefined);
      active.check();
      checkSignal(active.signal);
      if (
        id === undefined ||
        !driver.canOpenTab() ||
        [...tabs, ...waiting].some((tab) => tab.tabId === id)
      )
        throw new ProofError("other-tab");
      const opened = await loaded(id, active);
      const source = await guard(active);
      // Never move into a separate popup window or attach to an off-plan redirect. prepareBrowser
      // checks both URLs and Chrome's host grant again before the debugger can attach.
      if (takePopup() || !opened || opened.windowId !== source.windowId)
        throw new ProofError("other-tab");
      // The opener can regain focus during a redirect. The browser's target ID, not
      // the highlighted tab, identifies the document. Leave unrelated selections alone.
      if (!opened.active && !source.active) throw new ProofError("other-tab");
      const item: WaitingTab = { tab: ++numbered, tabId: id, opener: current.tabId, asked: false };
      waiting.push(item);
    }
    let returnedToOpener = false;
    for (const entry of tabs.slice(1)) {
      if (entry.session.state !== "invalid") continue;
      tabs.splice(tabs.indexOf(entry), 1);
      if (current === entry) {
        returnedToOpener = true;
        show(
          tabs.find((item) => item.tabId === entry.opener && item.session.state === "ready") ??
            home,
        );
        // Chrome may have brought another tab to the front. The video shows where the agent is.
        await bounded(
          () => chrome.tabs.update(current.tabId, { active: true }),
          active.signal,
        ).catch(() => undefined);
      }
      await bounded(() => cleanup(entry.session)).catch(() => undefined);
      active.check();
      // Still open after it left the approved sites: watch it, so it comes back when it returns.
      const left = await loaded(entry.tabId, active);
      if (left)
        waiting.push({
          tab: entry.tab,
          tabId: entry.tabId,
          opener: entry.opener,
          asked: false,
          ...(left.url ? { left: left.url } : {}),
        });
    }
    if (followSelection && tabs.length > 1 && !returnedToOpener) {
      const [shown] = await bounded(
        () => chrome.tabs.query({ active: true, lastFocusedWindow: true }),
        active.signal,
      );
      active.check();
      current = tabs.find((entry) => entry.tabId === shown?.id) ?? current;
    }
    followSelection = false;
    for (const item of [...waiting]) {
      const tab = await loaded(item.tabId, active, !item.asked);
      if (!tab) {
        waiting.splice(waiting.indexOf(item), 1);
        continue;
      }
      let approved = false;
      try {
        approved = Boolean(requireAllowedUrl(tab.url, session.origins));
      } catch {
        // Outside the plan, or not loaded yet.
      }
      if (approved && tab.url !== item.left) {
        if (await adopt(item, active)) continue;
        throw new ProofError("tab-read", undefined, item.tabId, item.blocked ?? "attach");
      }
      if (item.asked) continue;
      item.asked = true;
      // Name the site only when it is outside the plan.
      throw new ProofError("other-tab", approved ? undefined : hostOf(tab.url));
    }
  }

  /** The run's tabs for the model, once there is more than one. Tabs between sites stay out. */
  async function tabList(active: BrowserOperation): Promise<RunTab[] | undefined> {
    if (tabs.length < 2) return undefined;
    const listed: RunTab[] = [];
    for (const entry of tabs) {
      const tab = await bounded(() => chrome.tabs.get(entry.tabId), active.signal).catch(
        () => undefined,
      );
      active.check();
      try {
        listed.push({
          tab: entry.tab,
          title: (tab?.title ?? "").slice(0, 160),
          url: redactUrl(requireAllowedUrl(tab?.url, session.origins).href),
          current: entry === current,
        });
      } catch {
        // Closed or off the approved sites right now. The next read decides what happens.
      }
    }
    return listed.length > 1 ? listed : undefined;
  }

  async function read(active: BrowserOperation, checkPress?: string): Promise<BrowserSnapshot> {
    const version = revision;
    await waitForReady(active);
    const tab = await guard(active);
    if (tabs.length > 1 && !tab.active) {
      // Reconcile the visible tab with the actual target, without touching any other window.
      await perform(active, () => chrome.tabs.update(current.tabId, { active: true }));
      await guard(active, redactUrl(tab.url ?? ""));
    }
    show(current);
    const origin = requireAllowedUrl(tab.url, session.origins).origin;
    const raw: unknown = await perform(active, () =>
      chrome.scripting.executeScript({
        target: { tabId: current.tabId, frameIds: [0] },
        world: "ISOLATED",
        injectImmediately: true,
        func: browserPage,
        args: [{ kind: "snapshot", origin, checkPress, run: recordingId }],
      }),
    );
    const result = scriptResult(raw, SnapshotSchema.unwrap());
    const snapshotUrl = redactUrl(result.result.url);
    // A redirect can take the document away between the check and the read: read it again.
    const landed = URL.parse(snapshotUrl)?.origin;
    if (!landed || !session.origins.includes(landed)) throw new ProofError("read-changed");
    await guard(active, snapshotUrl);
    if (revision !== version) throw new ProofError("read-changed");
    url = snapshotUrl;
    const controls = Object.freeze(
      result.result.controls.map((control) =>
        Object.freeze({
          ...control,
          href: control.href === null ? null : redactUrl(control.href) || null,
        }),
      ),
    );
    const listed = await tabList(active);
    if (revision !== version) throw new ProofError("read-changed");
    latest = Object.freeze({
      ...result.result,
      url,
      controls,
      ...(listed ? { tabs: listed } : {}),
      documentId: result.documentId,
    });
    return latest;
  }

  const driver: AgentBrowserDriver = {
    signal,
    async pausedTabs() {
      if (
        waiting.length ||
        openedTab() ||
        tabs.length !== numbered ||
        tabs.some(({ session }) => session.state !== "ready")
      )
        return undefined;
      const { windowId } = await chrome.tabs.get(tabId);
      return {
        windowId,
        current: current.tabId,
        tabs: tabs.map(({ tabId, opener }) => ({ tabId, opener })),
      };
    },
    get url() {
      return url;
    },
    get currentTabId() {
      return current.tabId;
    },
    get pendingTab() {
      if (openedTab()) return "opened";
      return siteTab ? "watching" : undefined;
    },
    invalidateSnapshot() {
      stopWatching();
      // A popup opened during the person's turn isn't a new agent click.
      takePopup();
      invalidateSnapshot();
      followSelection = !retryCurrent;
    },
    interrupt,
    snapshot(checkPress) {
      return operation(async (active) => {
        invalidateSnapshot();
        await follow(active);
        retryCurrent = false;
        let retried = false;
        for (;;) {
          const entry = current;
          try {
            return await read(active, checkPress);
          } catch (error) {
            if (!(error instanceof ProofError) || error.code === "dialog") throw error;
            active.check();
            // A redirect can replace the document between validation and script injection.
            // Recheck the same owned tab, including the first one. Never replay its navigation.
            if (
              entry.session.state === "ready" &&
              (error.code === "read-changed" ||
                (session.requireHostPermission &&
                  ["page", "browser", "timeout"].includes(error.code)))
            ) {
              checkSignal(active.signal);
              invalidateSnapshot();
              if (!retried) {
                retried = true;
                await pause(active.signal);
                continue;
              }
              retryCurrent = true;
              throw new ProofError(
                "tab-read",
                undefined,
                entry.tabId,
                error.code === "timeout" ? "loading" : "snapshot",
              );
            }
            if (entry === home) throw error;
            checkSignal(active.signal);
            // Closing the tab or leaving the plan really does invalidate it.
            invalidate(entry.session);
            invalidateSnapshot();
            await follow(active);
          }
        }
      }, true);
    },
    canOpenTab: () => followTabs && numbered < MAX_RUN_TABS,
    switchTab(tab) {
      return operation(async (active) => {
        invalidateSnapshot();
        const entry = tabs.find((item) => item.tab === tab);
        if (entry?.session.state !== "ready") throw new ProofError("tab-unavailable");
        current = entry;
        const shown = await guard(active);
        await perform(active, () => chrome.tabs.update(entry.tabId, { active: true }));
        await perform(active, () => chrome.windows.update(shown.windowId, { focused: true }));
        await guard(active);
        show(entry);
      });
    },
    openTab(destination) {
      return operation(async (active) => {
        invalidateSnapshot();
        if (typeof destination !== "string" || destination.length > 2048)
          throw new ProofError("input");
        const next = requireAllowedUrl(destination, session.origins);
        if (!driver.canOpenTab()) throw new ProofError("tab-limit");
        const shown = await guard(active);
        if (session.requireHostPermission) {
          await requireHostPermission(next.origin, active.signal);
          active.check();
        }
        // Beside the current tab. A popup window holds no other tab, so then beside the first.
        const first = await perform(active, () => chrome.tabs.get(tabId));
        const beside = shown.windowId === first.windowId ? shown : first;
        const opener = beside.id ?? tabId;
        const idle = await perform(active, async () =>
          conversation?.find(
            next.origin,
            [...tabs, ...waiting].map((entry) => entry.tabId),
          ),
        );
        const opened = await perform(active, () =>
          idle?.id !== undefined && idle.windowId === beside.windowId
            ? chrome.tabs.update(idle.id, {
                active: true,
                ...(idle.url === next.href ? {} : { url: next.href }),
              })
            : chrome.tabs.create({
                url: next.href,
                windowId: beside.windowId,
                index: beside.index + 1,
                openerTabId: opener,
                active: true,
              }),
        );
        if (opened?.id === undefined) throw new ProofError("browser");
        await conversation?.remember(opened.id, opened.windowId).catch(() => undefined);
        active.check();
        const item: WaitingTab = { tab: ++numbered, tabId: opened.id, opener, asked: false };
        waiting.push(item);
        // Still blank, or Enarro cannot drive it yet: the next page read takes it in or asks the
        // person about it, as for a tab a click opened.
        if (await loaded(opened.id, active)) await adopt(item, active);
      });
    },
    click(ref, careful) {
      return operation(async (active) => {
        const entry = current;
        const tabId = entry.tabId;
        const { snapshot, control } = takeControl(ref);
        const origin = requireAllowedUrl(snapshot.url, session.origins).origin;
        const destination =
          control.href === null ? undefined : requireAllowedUrl(control.href, session.origins);
        let location: { x: number; y: number } | undefined;
        async function clickPoint(pressed: boolean) {
          await guard(active, snapshot.url);
          if (destination && destination.origin !== origin && session.requireHostPermission) {
            await requireHostPermission(destination.origin, active.signal);
            active.check();
          }
          // A direct click reads its point once. A careful one reads before each event, at the
          // point the first read found.
          let mode: { direct: true } | { watchMove: true } | { at: { x: number; y: number } } = {
            direct: true,
          };
          if (careful) mode = location ? { at: location } : { watchMove: true };
          const raw: unknown = await perform(active, () =>
            chrome.scripting.executeScript({
              target: { tabId, documentIds: [snapshot.documentId] },
              world: "ISOLATED",
              func: browserPage,
              args: [
                {
                  kind: "point",
                  origin,
                  ref,
                  allowedOrigins: session.origins,
                  consume: pressed || !careful,
                  ...mode,
                },
              ],
            }),
          );
          const point = scriptResult(
            raw,
            z.union([
              PointSchema,
              z
                .object({
                  kind: z.enum(["blocked", "no-move", "no-press", "stale", "covered", "moved"]),
                })
                .strict(),
            ]),
          );
          // Once the press went out, the page may already have acted on it.
          if (point.documentId !== snapshot.documentId)
            throw pressed ? new UnconfirmedPress("document", tabId) : new ProofError("stale");
          if (point.result.kind !== "point") {
            if (pressed) throw new UnconfirmedPress(point.result.kind, tabId);
            // A native prompt may swallow the move. Never press without seeing it on the page.
            if (point.result.kind === "no-move" || point.result.kind === "no-press")
              throw new ProofError("input-blocked", undefined, tabId);
            if (point.result.kind === "moved") throw new ProofError("target-moved");
            throw new ProofError(
              point.result.kind === "blocked" ? "target-blocked" : point.result.kind,
            );
          }
          const { x, y } = point.result;
          if (location && (location.x !== x || location.y !== y))
            throw pressed ? new UnconfirmedPress("moved", tabId) : new ProofError("target-moved");
          await guard(active, snapshot.url);
          return { x, y };
        }
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"] as const) {
          const pressed = type === "mouseReleased";
          try {
            // A direct click reads the point once, then sends the move, press and release.
            if (careful || !location) location = await clickPoint(pressed);
          } catch (error) {
            // Only the read failed here, never an input command. The next observation
            // revalidates the tab, document and permissions before the model can act.
            if (!(error instanceof ProofError) || entry.session.state !== "ready") throw error;
            if (error.code === "off-plan" && pressed) throw new UnconfirmedPress("page", tabId);
            if (error.code === "page")
              throw pressed ? new UnconfirmedPress("page", tabId) : new ProofError("stale");
            if (error.code === "timeout" || error.code === "browser")
              throw pressed ? new UnconfirmedPress("probe", tabId) : new ProofError("stale");
            throw error;
          }
          const { x, y } = location;
          if (pressed) {
            clickedAt = Date.now();
            if (!popup && followSiteTabs && driver.canOpenTab()) {
              siteTab = watchSiteTab(tabId, session.origins);
              if (siteTab)
                watchTimer = setTimeout(() => {
                  if (!openedTab()) stopWatching();
                }, TIMEOUT_MS);
            }
          }
          await perform(active, () =>
            chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
              type,
              x,
              y,
              button: type === "mouseMoved" ? "none" : "left",
              buttons: type === "mousePressed" ? 1 : 0,
              clickCount: type === "mouseMoved" ? 0 : 1,
            }),
          );
        }
        try {
          await guard(active);
        } catch (error) {
          // The click went out. A page on its way through another site, or a popup that closed,
          // is the next read's to sort out: it waits for the page or follows the opener.
          const away = error instanceof ProofError && error.code === "off-plan";
          if (!away && (entry === home || entry.session.state !== "invalid")) throw error;
        }
        if (!location) throw new ProofError("click-unknown");
        return location;
      });
    },
    fill(ref, text) {
      return operation(async (active) => {
        const tabId = current.tabId;
        const { snapshot } = takeControl(ref, "text");
        if (typeof text !== "string" || text.length > 10_000) throw new ProofError("input");
        await guardRead(active, snapshot.url);
        const raw: unknown = await perform(active, () =>
          chrome.scripting.executeScript({
            target: { tabId, documentIds: [snapshot.documentId] },
            world: "ISOLATED",
            func: browserPage,
            args: [
              {
                kind: "text",
                origin: requireAllowedUrl(snapshot.url, session.origins).origin,
                ref,
                text,
              },
            ],
          }),
        );
        assertFilled(scriptResult(raw, FillResultSchema), snapshot.documentId);
        await guard(active);
      });
    },
    screenshot() {
      return operation(async (active) => {
        // Chrome refuses a capture while a redirect swaps the page, as a sign-in does. Wait for
        // the page, and try once more after a short pause.
        let failure: ProofError | undefined;
        for (const wait of [0, 500]) {
          if (wait) await pause(active.signal, wait);
          await waitForReady(active);
          const { tabId } = current;
          try {
            const shot: unknown = await perform(active, () =>
              chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
                format: "jpeg",
                quality: 60,
                optimizeForSpeed: true,
              }),
            );
            const data = z
              .object({ data: z.string().min(1) })
              .loose()
              .safeParse(shot).data?.data;
            if (data) return data;
            failure = new ProofError("capture");
          } catch (error) {
            const safe = safeError(error);
            if (safe.code !== "browser" && safe.code !== "timeout") throw safe;
            failure = new ProofError("capture");
            failure.detail = safe.detail ?? safe.message;
          }
        }
        throw failure ?? new ProofError("capture");
      }, true);
    },
    evaluate(script) {
      return operation(async (active): Promise<ScriptOutcome> => {
        invalidateSnapshot();
        if (typeof script !== "string" || !script.trim() || script.length > SCRIPT_MAX)
          throw new ProofError("input");
        await guard(active);
        if (await holdsPassword(active)) return { kind: "password" };
        let answer = await evaluate(active, script, true);
        // A script with a top-level return is a function body: run it as the console does.
        // Chrome puts the message in the exception; the details' own text says only "Uncaught".
        if (
          answer?.exceptionDetails &&
          scriptError(answer.exceptionDetails).includes("Illegal return statement")
        )
          answer = await evaluate(active, `(async () => {\n${script}\n})()`, false);
        await guard(active);
        if (!answer) return { kind: "timeout" };
        if (answer.exceptionDetails)
          return { kind: "threw", text: scriptError(answer.exceptionDetails) };
        return { kind: "value", text: scriptText(answer.result) };
      });
    },
    pressKey(key, modifiers) {
      return operation(async (active) => {
        const { tabId } = current;
        invalidateSnapshot();
        await guard(active);
        const [down, up] = keyEvents(key, modifiers, MAC);
        // A key that types a character is typing: Enter and Tab submit or move on, so they go.
        const types = typeof down.text === "string" && !["\r", "\t"].includes(down.text);
        if (types && (await holdsPassword(active))) return "password";
        for (const event of [down, up])
          await perform(active, () =>
            chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", event),
          );
        await guard(active);
        return "pressed";
      });
    },
    typeText(text) {
      return operation(async (active) => {
        const { tabId } = current;
        invalidateSnapshot();
        if (typeof text !== "string" || !text || text.length > 10_000)
          throw new ProofError("input");
        await guard(active);
        if (await holdsPassword(active)) return "password";
        await perform(active, () =>
          chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text }),
        );
        await guard(active);
        return "typed";
      });
    },
    fillCredential(ref, credentials, credential, account) {
      return operation(async (active) => {
        const tabId = current.tabId;
        const { snapshot } = takeControl(ref, "password");
        await guardRead(active, snapshot.url);
        await credentials.fillPassword(
          credential,
          {
            recordingId,
            tabId,
            documentId: snapshot.documentId,
            ref,
            requireHostPermission: session.requireHostPermission,
            ...(account ? { account } : {}),
          },
          active.signal,
        );
        active.check();
        await guard(active);
      });
    },
    async visible() {
      // Only the page's visibility state, never its content. A tab that cannot answer counts as
      // shown, so a passing error never holds the run.
      const answer: unknown = await chrome.debugger
        .sendCommand({ tabId: current.tabId }, "Runtime.evaluate", {
          expression: "document.visibilityState",
          returnByValue: true,
        })
        .catch(() => undefined);
      return VisibilitySchema.safeParse(answer).data?.result.value !== "hidden";
    },
    passwordFilled(ref) {
      return operation(async (active) => {
        const tabId = current.tabId;
        const { snapshot } = takeControl(ref, "password");
        await guardRead(active, snapshot.url);
        const raw: unknown = await perform(active, () =>
          chrome.scripting.executeScript({
            target: { tabId, documentIds: [snapshot.documentId] },
            world: "ISOLATED",
            func: browserPage,
            args: [
              {
                kind: "password-filled",
                origin: requireAllowedUrl(snapshot.url, session.origins).origin,
                ref,
              },
            ],
          }),
        );
        const { documentId, result } = scriptResult(raw, PasswordStateSchema);
        if (documentId !== snapshot.documentId || result.kind === "stale")
          throw new ProofError("stale");
        return result.kind === "filled";
      }, true);
    },
    navigate(destination) {
      return operation(async (active) => {
        const tabId = current.tabId;
        invalidateSnapshot();
        if (typeof destination !== "string" || destination.length > 2048)
          throw new ProofError("input");
        const next = requireAllowedUrl(destination, session.origins);
        await guard(active);
        if (session.requireHostPermission) {
          await requireHostPermission(next.origin, active.signal);
          active.check();
        }
        await perform(active, () => chrome.tabs.update(tabId, { url: next.href }));
        // Chrome accepted the navigation. The next snapshot waits for the document inside
        // the read retry budget, so a slow load can never repeat or fail the navigation.
        await guard(active);
      });
    },
    scroll(direction) {
      return operation(async (active) => {
        const tabId = current.tabId;
        const snapshot = latest;
        invalidateSnapshot();
        if (!["up", "down"].includes(direction)) throw new ProofError("input");
        const tab = await guardRead(active, snapshot?.url);
        const raw: unknown = await perform(active, () =>
          chrome.scripting.executeScript({
            target: snapshot
              ? { tabId, documentIds: [snapshot.documentId] }
              : { tabId, frameIds: [0] },
            world: "ISOLATED",
            func: browserPage,
            args: [
              {
                kind: "scroll",
                origin: requireAllowedUrl(tab.url, session.origins).origin,
                direction,
              },
            ],
          }),
        );
        const result = scriptResult(
          raw,
          z.object({ kind: z.enum(["scrolled", "scroll-end", "blocked"]) }).strict(),
        );
        if (
          (snapshot && result.documentId !== snapshot.documentId) ||
          result.result.kind === "blocked"
        )
          throw new ProofError("scroll");
        await guard(active);
        return result.result.kind === "scrolled";
      });
    },
  };
  return {
    driver,
    waitForPath: (path: ProofPath) => operation((active) => waitForReady(active, path)),
  };
}

/** followTabs: the recording shows the run's other tabs too, not only this one. */
export function createBrowserDriver(
  recordingId: string,
  tabId: number,
  signal: AbortSignal,
  followTabs: boolean,
  conversation?: ConversationTabs,
  followSiteTabs = false,
  paused?: PausedTabs,
): AgentBrowserDriver {
  return browserDriver(recordingId, tabId, signal, followTabs, conversation, followSiteTabs, paused)
    .driver;
}

export function createProofDriver(
  recordingId: string,
  tabId: number,
  signal: AbortSignal,
): BrowserDriver {
  const session = sessions.get(tabId);
  if (session?.origins.length !== 1 || session.origins[0] !== PROOF_ORIGIN)
    throw new ProofError("origin");
  const { driver, waitForPath } = browserDriver(recordingId, tabId, signal);
  return {
    signal: driver.signal,
    get url() {
      return driver.url;
    },
    async snapshot(path) {
      await waitForPath(path);
      const snapshot = await driver.snapshot();
      if (requireProofUrl(snapshot.url).pathname !== path) throw new ProofError("page");
      return snapshot;
    },
    // The scripted proof keeps the careful click everywhere.
    click: (ref) => driver.click(ref, true),
    fillCredential: (ref, credentials, credential) =>
      driver.fillCredential(ref, credentials, credential),
    waitForPath,
  };
}

/**
 * Read the selected tab once for planning context. Read-only and without the debugger, so no
 * browser bar appears before recording. Callers need host access to the tab's origin.
 */
export async function readPage(tabId: number, origin: string): Promise<PageSnapshot> {
  const raw: unknown = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "ISOLATED",
    func: browserPage,
    args: [{ kind: "snapshot", origin }],
  });
  const { result } = scriptResult(raw, SnapshotSchema);
  if (new URL(result.url).origin !== origin) throw new ProofError("origin");
  return {
    ...result,
    url: redactUrl(result.url),
    controls: result.controls.map((control) => ({
      ...control,
      href: control.href === null ? null : redactUrl(control.href) || null,
    })),
  };
}
