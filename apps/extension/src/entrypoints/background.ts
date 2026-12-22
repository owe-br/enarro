import { defineBackground } from "wxt/utils/define-background";
import { z } from "zod";
import {
  OriginSchema,
  requestOrigins,
  siteOrigin,
  type Language,
  type McpProviderInfo,
  type McpRecordingRequest,
  type Plan,
  type PlanOpens,
} from "@enarro/shared";
import {
  getPreferences,
  initializePreferences,
  readSavedInstructions,
} from "../lib/preferences.ts";
import {
  DisplayIntentSchema,
  displayIntentKey,
  findSharingTab,
  focusTab,
} from "../lib/sharing-tab.ts";
import { openRequestWindow } from "../lib/request-window.ts";
import {
  BackgroundRequestSchema,
  PROOF_ORIGIN,
  RecordingSchema,
  VideoClockSchema,
  TargetTabSchema,
  type BackgroundRequest,
  type Recording,
  type TargetTab,
} from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import {
  AgentRequestSchema,
  connectionOrigin,
  isRunActive,
  planNeedsReview,
  RunSchema,
  startSource,
  type AgentRequest,
  type AgentRun,
} from "../shared/agent.ts";
import { McpUiRequestSchema, PlanningIssueSchema, type RequestHold } from "../shared/mcp.ts";
import { isSignInProvider, needsKey, PROVIDERS } from "../shared/providers.ts";
import { ProviderRequestSchema } from "../shared/sign-in.ts";
import {
  VoiceOwnerRequestSchema,
  VoiceRequestSchema,
  isVoiceJobRequest,
  type OffscreenVoiceRequest,
} from "../shared/voice.ts";
import { planCopy } from "../modules/narration/plan-copy.ts";
import { planCues } from "../modules/recording/exports.ts";
import { createVoice } from "../modules/voice/synthesize.ts";
import { createVoiceJobs, voiceJobError } from "../modules/voice/jobs.ts";
import { discardOldVoiceFiles, discardVoiceFile } from "../modules/voice/files.ts";
import {
  NarrationExportRequestSchema,
  NarrationExportStatusSchema,
  NarrationOwnerRequestSchema,
  NARRATION_EXPORT_KEY,
  type NarrationExportRequest,
} from "../shared/narration.ts";
import { createMcpClient } from "../modules/mcp/client.ts";
import {
  clearMcpNotices,
  parseMcpNotice,
  showHiddenNotice,
  showMcpNotice,
  type McpDecision,
} from "../modules/mcp/notices.ts";
import { expectScreencast, serveScreencast } from "../modules/browser/screencast.ts";
import { SCREENCAST_PORT } from "../modules/recording/screencast.ts";
import { originPermission } from "../modules/browser/safety.ts";
import { findRunTab, openConversationTab, rememberRunTab } from "../modules/browser/run-window.ts";
import { aiSettings, moveSingleConnection } from "../modules/agent/connection.ts";
import { createAgentService, type RunWindow } from "../modules/agent/service.ts";
import { createProviderService } from "../modules/agent/sign-in.ts";
import { installProviderRules } from "../modules/agent/provider-rules.ts";
import {
  getRecording,
  listRecordings,
  listJournal,
  markInterrupted,
  appendJournal,
  recordingBlob,
  recordingRun,
} from "../modules/recording/store.ts";
import { startTabCapture } from "../modules/recording/recorder.ts";
import { prepareBrowser, releaseBrowser, runFixtureProof } from "../modules/browser/proof.ts";

let preparing: Promise<Recording> | null = null;
let exportStarting = false;
let displayStarting = false;
let offscreenSetup: Promise<void> | null = null;
let proofAbort: AbortController | null = null;
let proofTask: Promise<void> | null = null;

function cleanUrl(raw: string): string {
  const url = new URL(raw);
  return `${url.origin}${url.pathname}`;
}

function toTarget(tab: chrome.tabs.Tab): TargetTab | null {
  if (tab.id === undefined || !tab.url || !/^https?:\/\//.test(tab.url)) return null;
  return {
    id: tab.id,
    title: (tab.title || new URL(tab.url).hostname).slice(0, 160),
    url: cleanUrl(tab.url),
  };
}

function notifyUI(): void {
  void chrome.runtime.sendMessage({ target: "ui", type: "refresh" }).catch(() => undefined);
}
// Panels with a ready AI only need to re-read it when another page changes the selection.
function notifyAi(): void {
  void chrome.runtime.sendMessage({ target: "ui", type: "ai-changed" }).catch(() => undefined);
}
let mcpDirty = false;
let mcpRefreshing = false;
let mcpRetry: ReturnType<typeof setTimeout> | undefined;
let mcpRetries = 0;
const MCP_REFRESH_RETRIES = [250, 1_000, 3_000];
function refreshMcp(): void {
  if (mcpRefreshing) return;
  mcpRefreshing = true;
  queueMicrotask(() => {
    void (async () => {
      try {
        while (mcpDirty) {
          mcpDirty = false;
          try {
            await mcp.refreshRun();
            mcpRetries = 0;
            clearTimeout(mcpRetry);
            mcpRetry = undefined;
          } catch {
            const delay = MCP_REFRESH_RETRIES[mcpRetries];
            if (delay !== undefined && mcpRetry === undefined) {
              mcpRetries++;
              mcpRetry = setTimeout(() => {
                mcpRetry = undefined;
                mcpDirty = true;
                refreshMcp();
              }, delay);
            }
            break;
          }
        }
      } finally {
        mcpRefreshing = false;
      }
    })();
  });
}
function notify(): void {
  notifyUI();
  mcpDirty = true;
  refreshMcp();
}

async function selectedTarget(): Promise<TargetTab | null> {
  const saved: unknown = (await chrome.storage.session.get("target")).target;
  const parsed = TargetTabSchema.safeParse(saved);
  if (parsed.success) {
    try {
      const current = toTarget(await chrome.tabs.get(parsed.data.id));
      if (current) return current;
    } catch {
      // A closed target is not replaced with an unrelated background tab.
      await chrome.storage.session.remove("target");
      return null;
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab ? toTarget(tab) : null;
}

/**
 * While nothing runs, Enarro follows the tab the person is on, so a waiting plan starts from any
 * tab on its sites without a toolbar click. A recording, a start in progress and a run past its
 * plan keep their tab.
 */
async function followTab(tab: chrome.tabs.Tab | undefined): Promise<void> {
  const target = tab ? toTarget(tab) : null;
  if (!tab || !target || preparing || displayStarting) return;
  if ((await chrome.windows.get(tab.windowId)).type !== "normal") return;
  const run = RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" }));
  // A plan an AI app runs without asking keeps the tab Enarro picked for it.
  if (
    (isRunActive(run) && (run?.status !== "approval" || mcp.isUnattended(run.mcpRequestId))) ||
    (await activeRecording())
  )
    return;
  const saved = TargetTabSchema.safeParse((await chrome.storage.session.get("target")).target);
  if (
    saved.success &&
    saved.data.id === target.id &&
    saved.data.url === target.url &&
    saved.data.title === target.title
  )
    return;
  await chrome.storage.session.set({ target });
  notifyUI();
}

async function ensureOffscreen(): Promise<void> {
  if (offscreenSetup) return offscreenSetup;
  offscreenSetup = (async () => {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (!contexts.length) {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.BLOBS],
        justification:
          "Keep tab capture and local video-copy exports running when Enarro's view closes, and let a slow voice reply finish.",
      });
    }
  })().finally(() => {
    offscreenSetup = null;
  });
  return offscreenSetup;
}

async function assertNoActiveCapture(): Promise<void> {
  if (displayStarting || preparing || (await activeRecording()))
    throw new Error("narration-capture-busy");
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.TAB],
  });
  for (const context of contexts) {
    if (!context.documentUrl?.startsWith(chrome.runtime.getURL("capture.html?recording=")))
      continue;
    const id = new URL(context.documentUrl).searchParams.get("recording");
    if (id && z.uuid().safeParse(id).success && !(await getRecording(id)))
      throw new Error("narration-capture-busy");
  }
}

async function exportCommand(command: NarrationExportRequest) {
  const starting = command.type === "start" || command.type === "plan";
  if (starting) {
    if (exportStarting) throw new Error("narration-export-busy");
    if (displayStarting || preparing) throw new Error("narration-capture-busy");
    exportStarting = true;
  }
  try {
    if (starting) await assertNoActiveCapture();
    await ensureOffscreen();
    const [context] = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    });
    if (!context) throw new Error("narration-owner-changed");
    return await request(
      { target: "offscreen-narration", contextId: context.contextId, command },
      NarrationExportStatusSchema.nullable(),
    );
  } finally {
    if (starting) exportStarting = false;
  }
}
// Only plan text goes into the default copy. Never substitute an edited narration for it.
async function planVideo(
  recording: Recording,
  captions?: readonly string[],
): Promise<Blob | "pending" | null> {
  const { id } = recording;
  const copy = await planCopy(id);
  if (copy) return copy.file;
  if (!captions || !planCues(recording, await listJournal(id), captions).length) return null;
  const last = await exportCommand({ target: "narration-export", type: "status" });
  if (last?.recordingId === id && last.plan) {
    if (last.state === "running") return "pending";
    if (last.state === "complete") {
      const ready = await planCopy(id);
      if (ready) return ready.file;
    }
    throw new Error("narration-export-failed");
  }
  await exportCommand({ target: "narration-export", type: "plan", recordingId: id });
  return "pending";
}

async function panelExport(command: NarrationExportRequest, library: boolean) {
  if (!library && command.type === "stop") {
    const status = await exportCommand({ target: "narration-export", type: "status" });
    if (!status?.plan || status.id !== command.id) throw new Error("narration-export-changed");
  }
  return exportCommand(command);
}

async function assertNoExport(): Promise<void> {
  if (exportStarting) throw new Error("recording-export-busy");
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  const [context] = contexts;
  if (!context) return;
  const status = await request(
    {
      target: "offscreen-narration",
      contextId: context.contextId,
      command: { target: "narration-export", type: "status" },
    },
    NarrationExportStatusSchema.nullable(),
  );
  if (status?.state === "running") throw new Error("recording-export-busy");
}

/**
 * One command for the voice owner in the offscreen page. A Stop or a question about a call that is
 * running has nothing to ask when there is no page.
 */
async function offscreenVoice(command: OffscreenVoiceRequest["command"]): Promise<unknown> {
  const [context] = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
  });
  if (!context) {
    if (command.type === "stop") return null;
    if (command.type === "busy") return false;
    throw new Error("voice-unavailable");
  }
  return request({ target: "offscreen-voice", contextId: context.contextId, command }, z.unknown());
}

/** Asks the page that owns the recorder whether it is still recording. A closed page cannot answer. */
async function ownerIsRecording(recording: Recording): Promise<boolean> {
  try {
    const current =
      recording.owner === "offscreen"
        ? await request({ target: "offscreen", type: "current" }, z.uuid().nullable())
        : await request(
            { target: "display", type: "current", recordingId: recording.id },
            z.uuid().nullable(),
          );
    return current === recording.id;
  } catch {
    return false;
  }
}

/** The running recording, if any. A stored "recording" whose owner is gone is marked interrupted. */
async function activeRecording(): Promise<Recording | undefined> {
  for (const recording of await listRecordings()) {
    if (recording.status !== "recording") continue;
    if (await ownerIsRecording(recording)) return recording;
    await markInterrupted(recording.id);
    await releaseBrowser(recording.id, recording.tabId ?? undefined);
    notify();
  }
  return undefined;
}

async function captureLanguage(): Promise<Language> {
  await initializePreferences();
  return getPreferences().language;
}

/**
 * AI app requests record with the run's debugger screencast so they can follow a new tab.
 * Other tab recordings use Chrome tab capture. Setup may lose the grant for tab capture, so
 * those runs can fall back to a screencast of the single tab.
 */
function startTab(
  message: Extract<BackgroundRequest, { type: "capture-tab" }>,
  language: Language,
  id: string = crypto.randomUUID(),
  isAgent = false,
  screencast: "always" | "fallback" | "never" = "never",
): Promise<Recording> {
  if (exportStarting) return Promise.reject(new Error("recording-export-busy"));
  if (preparing || displayStarting) return Promise.reject(new Error("recording-already-active"));
  const work = (async () => {
    if (await activeRecording()) throw new Error("recording-already-active");
    await assertNoExport();
    const target = isAgent
      ? toTarget(await chrome.tabs.get(message.tabId))
      : await selectedTarget();
    if (target?.id !== message.tabId) throw new Error("capture-tab-changed");
    let prepared = false;
    try {
      // Scripted checks attach only on the fixture. Agent runs have their own approved-site claim.
      if (!isAgent && new URL(target.url).origin === PROOF_ORIGIN) {
        await prepareBrowser(id, target.id);
        prepared = true;
      }
      await ensureOffscreen();
      return await startTabCapture(
        async () => {
          const { width = 1280, height = 720 } = await chrome.tabs.get(target.id);
          // A stream ID works once and expires in 10 seconds, so each try takes a new one, last.
          const streamId =
            screencast === "always"
              ? null
              : await chrome.tabCapture
                  .getMediaStreamId({ targetTabId: target.id })
                  .catch((error: unknown) => {
                    if (screencast !== "fallback") throw error;
                    return null;
                  });
          const source = { id, title: message.title, tabId: target.id, width, height, language };
          if (streamId !== null)
            return request(
              { target: "offscreen", type: "capture", streamId, ...source },
              RecordingSchema,
            );
          const forget = expectScreencast(id, target.id);
          try {
            return await request(
              { target: "offscreen", type: "screencast", ...source },
              RecordingSchema,
            );
          } finally {
            forget();
          }
        },
        async () => !isAgent || agent.canStartCapture(id),
      );
    } catch {
      if (prepared) await releaseBrowser(id, target.id);
      throw new Error("capture-start-failed");
    }
  })();
  preparing = work.finally(() => {
    preparing = null;
    notify();
  });
  return preparing;
}

async function stopRecording(id: string): Promise<Recording> {
  const recording = await getRecording(id);
  if (!recording) throw new Error("recording-not-found");
  if (recording.status !== "recording") {
    if (recording.owner === "display") await closeDisplay(id).catch(() => undefined);
    return recording;
  }
  proofAbort?.abort();
  if (proofTask) await proofTask.catch(() => undefined);
  try {
    let saved: Recording;
    try {
      saved =
        recording.owner === "offscreen"
          ? await request({ target: "offscreen", type: "stop", recordingId: id }, RecordingSchema)
          : await request({ target: "display", type: "stop", recordingId: id }, RecordingSchema);
    } catch {
      await markInterrupted(id);
      const partial = await getRecording(id);
      if (!partial) throw new Error("recording-not-found");
      saved = partial;
    }
    // Keep the sharing page if saving failed and no final state is in the library yet.
    if (saved.owner === "display" && saved.status !== "recording")
      await closeDisplay(id).catch(() => undefined);
    return saved;
  } finally {
    // The screencast needs the debugger until the offscreen owner saves the last frame.
    await releaseBrowser(id, recording.tabId ?? undefined).catch(() => undefined);
    notify();
  }
}

/** opens: the plan opens another tab (record the window) or a popup window (the whole screen). */
async function openDisplay(
  id: string,
  isAgent: boolean,
  language: Language,
  opens?: PlanOpens,
  /** The site of the window Enarro opened for the run, so the page says which window to pick. */
  site?: string,
): Promise<void> {
  if (exportStarting) throw new Error("recording-export-busy");
  if (displayStarting || preparing) throw new Error("recording-already-active");
  displayStarting = true;
  try {
    await assertNoExport();
    // A run's own window is a window to pick, unless a popup needs the whole screen.
    const surface = opens === "popup" ? "monitor" : opens || site ? "window" : undefined;
    const url = `${chrome.runtime.getURL("capture.html")}?recording=${id}${surface ? `&surface=${surface}` : ""}${site ? `&site=${encodeURIComponent(site)}` : ""}`;
    if (isAgent && !(await agent.canStartCapture(id))) throw new Error("agent-stopped");
    // A run with a window of its own keeps the sharing page out of that window's tab strip.
    const run = runWindows.get(id);
    const tab =
      run && run.home === run.window
        ? (await chrome.windows.create({ url, type: "popup", focused: true }))?.tabs?.[0]
        : await chrome.tabs.create(run ? { url, windowId: run.home, active: true } : { url });
    if (run && run.home !== run.window)
      await chrome.windows.update(run.home, { focused: true }).catch(() => undefined);
    if (tab?.id === undefined) throw new Error("capture-window-missing");
    if (isAgent && !(await agent.canStartCapture(id))) {
      const current = await chrome.tabs.get(tab.id).catch(() => undefined);
      if (current?.url === url) await chrome.tabs.remove(tab.id);
      throw new Error("agent-stopped");
    }
    await chrome.storage.session.set({
      [displayIntentKey(id)]: { tabId: tab.id, agent: isAgent, language },
    });
  } finally {
    displayStarting = false;
  }
}

/** The window that gets the sharing page, and the one it shares. */
const runWindows = new Map<string, { home: number; window: number }>();

/** Runs in a conversation share Enarro's own window. Never take a tab from the person's window. */
async function openRunWindow(
  run: AgentRun,
  from: TargetTab,
  capture: "tab" | "display",
): Promise<RunWindow> {
  const source = await chrome.tabs.get(from.id);
  const scope = run.mcpRequestId
    ? await mcp.conversationKey(run.mcpRequestId)
    : (run.conversationId ?? run.id);
  const opened = await openConversationTab(scope, source.url ?? from.url, {
    preferredId: from.id,
    ...(capture === "display" ? { displayOrigins: run.draft.allowedOrigins } : {}),
  });
  const tab = toTarget(await loaded(opened));
  if (!tab) throw new Error("browser-window");
  const windowId = opened.windowId;
  if (run.mcpRequestId) noticeWindows.set(run.mcpRequestId, windowId);
  if (capture === "display") runWindows.set(run.id, { home: source.windowId, window: windowId });
  return {
    tab,
    tabs: {
      find: (origin, inUse) => findRunTab(scope, origin, inUse),
      remember: (id, inWindow) => rememberRunTab(scope, id, inWindow),
    },
    focus: async () => {
      await chrome.windows.update(windowId, { focused: true });
    },
  };
}

/** Take down a run's own sharing page only after it no longer owns a recording. */
async function closeDisplay(id: string): Promise<void> {
  const key = displayIntentKey(id);
  const intent = DisplayIntentSchema.safeParse((await chrome.storage.session.get(key))[key]);
  await chrome.storage.session.remove(key);
  if (!intent.success || !intent.data.agent) return;
  const tab = await chrome.tabs.get(intent.data.tabId).catch(() => undefined);
  const url = URL.parse(tab?.url ?? "");
  if (
    url?.protocol === "chrome-extension:" &&
    url.host === chrome.runtime.id &&
    url.pathname === "/capture.html" &&
    url.searchParams.get("recording") === id
  )
    await chrome.tabs.remove(intent.data.tabId).catch(() => undefined);
}

async function cancelDisplay(id: string): Promise<void> {
  runWindows.delete(id);
  await request({ target: "display", type: "cancel", recordingId: id }, z.null()).catch(
    () => undefined,
  );
  await closeDisplay(id);
}

const voice = createVoice({
  prepare: ensureOffscreen,
  call: offscreenVoice,
  busy: async () => (await offscreenVoice({ type: "busy" }).catch(() => false)) === true,
  notify: () => {
    notifyUI();
    // A voice key saved while a run is active is hidden from that run too.
    void agent.refreshSecrets().catch(() => undefined);
  },
});
const voiceJobs = createVoiceJobs({
  send: voice.send,
  stop: voice.stop,
  busy: voice.busy,
  discard: discardVoiceFile,
  notify: notifyUI,
});
const agent = createAgentService({
  getSavedInstructions: readSavedInstructions,
  assertMcpConsent: (requestId, runId) => mcp.assertRunConsent(requestId, runId),
  target: async (id, requestId) => {
    if (id === undefined) return selectedTarget();
    const tab = await chrome.tabs.get(id).catch(() => undefined);
    const target = tab && !tab.pendingUrl ? toTarget(tab) : null;
    if (!requestId) return target;
    const run = RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" }));
    if (run?.mcpRequestId !== requestId) return target;
    const { allowedOrigins } = run.draft;
    if (target && allowedOrigins.includes(new URL(target.url).origin)) return target;
    // The tab Enarro planned on closed or left the plan's sites. The approved plan starts on its
    // own page again. A reload of Enarro forgets the request, and the plan still knows its site.
    const entry = (await mcp.state()).requests.find((item) => item.request.requestId === requestId);
    const site = entry?.request.site ?? run.site ?? allowedOrigins[0];
    return site ? toTarget(await openRequestTab(site, requestId)) : null;
  },
  openRunWindow,
  // A demo account the AI app sent: Start types it on its site, and no page or model sees it.
  appLogins: async (requestId) =>
    (await mcp.appLogins(requestId)).map(({ site, username, password }) => ({
      origin: siteOrigin(site),
      ...(username ? { username } : {}),
      password,
    })),
  activeRecording,
  startCapture: async (id, source, target, title, language, opens, screencast) => {
    if (proofTask) throw new Error("proof-already-running");
    const run = RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" }));
    const own = run?.id === id ? run : null;
    if (source === "tab") {
      if (screencast && !own?.setup.length) await chrome.tabs.update(target.id, { active: true });
      return startTab(
        { target: "background", type: "capture-tab", tabId: target.id, title },
        language,
        id,
        true,
        // Setup steps may have moved the tab to another site and back, which ends Chrome's
        // permission to capture it; the run's own debugger session can still record it.
        screencast ? "always" : own?.setup.length ? "fallback" : "never",
      );
    }
    if (preparing || (await activeRecording())) throw new Error("recording-already-active");
    // The run's window may have moved to another site during its setup steps.
    const page = runWindows.has(id)
      ? await chrome.tabs.get(target.id).catch(() => undefined)
      : undefined;
    const site = page?.url && URL.canParse(page.url) ? new URL(page.url).host : undefined;
    try {
      await openDisplay(id, true, language, opens, site);
    } finally {
      runWindows.delete(id);
    }
    // The card and the notice name the same window. Don't notify until the tab exists.
    if (own?.mcpRequestId && mcp.isUnattended(own.mcpRequestId))
      await showMcpNotice(own.mcpRequestId, { kind: "screen", screen: opens === "popup", site });
    return null;
  },
  windowHidden: (runId, tabId) => {
    if (tabId === null) hiddenTabs.delete(runId);
    else hiddenTabs.set(runId, tabId);
    void showHiddenNotice(runId, tabId !== null);
  },
  setCapturePaused: async ({ id, owner, tabId }, paused) => {
    const forget =
      !paused && owner === "offscreen" && tabId !== null ? expectScreencast(id, tabId) : undefined;
    try {
      return await request(
        { target: owner, type: paused ? "pause" : "resume", recordingId: id },
        VideoClockSchema,
      );
    } finally {
      forget?.();
    }
  },
  stopCapture: stopRecording,
  cancelCapture: cancelDisplay,
  notify,
});

async function mcpProviderInfo(): Promise<McpProviderInfo> {
  const recording = await activeRecording().catch(() => undefined);
  const isRecording = Boolean(preparing ?? recording);
  const { active, saved } = await aiSettings();
  const settings = saved.find((item) => item.provider === active);
  if (!settings) {
    return {
      mode: "own-key",
      ready: false,
      provider: null,
      model: null,
      auth: null,
      activeRecording: isRecording,
    };
  }
  if (isSignInProvider(settings.provider)) {
    return {
      mode: "own-key",
      ready: settings.signedIn === true,
      provider: PROVIDERS[settings.provider].name,
      model: (settings.modelName ?? settings.model) || null,
      auth: "subscription",
      activeRecording: isRecording,
    };
  }
  const requiresKey = needsKey(settings.provider);
  return {
    mode: "own-key",
    ready: !requiresKey || settings.hasKey,
    provider: PROVIDERS[settings.provider].name,
    model: (settings.modelName ?? settings.model) || null,
    auth: requiresKey ? "key" : "local",
    activeRecording: isRecording,
  };
}

const mcp = createMcpClient({
  getRun: async () =>
    RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" })),
  getSavedRun: recordingRun,
  // A stop from the AI app retires the request directly, without a moved event.
  cancelPlan: (requestId) => {
    endNotices(requestId);
    return agent.cancelMcpPlan(requestId);
  },
  stopRun: async (id) => {
    const stopped = await agent.handle({ target: "agent", type: "stop", id });
    const run = RunSchema.safeParse(stopped).data;
    if (run?.id === id && run.mcpRequestId) endNotices(run.mcpRequestId);
    return stopped;
  },
  getRecording,
  getJournal: listJournal,
  getBlob: recordingBlob,
  planVideo,
  getProviderInfo: mcpProviderInfo,
  notify: notifyUI,
  begin: beginUnattended,
  startRun: startUnattended,
  moved: (task, from, to, run) => {
    const id = task.requestId;
    promptTabs.delete(id);
    if (to === "running" && !run.preparing && (from === "starting" || from === "approval"))
      void showMcpNotice(id, { kind: "started" });
    else if (to === "approval" && from === "starting")
      void askPerson(id, { kind: "decide", reason: "start" });
    else if (to === "approval" && planNeedsReview(run)) {
      const notice = { kind: "decide", reason: "approval" } as const;
      // Without the switch, the person planned it in the chat and is already looking at the plan.
      void (mcp.isUnattended(id) ? askPerson(id, notice) : showMcpNotice(id, notice));
    } else if (to === "question") void showMcpNotice(id, { kind: "needs", reason: to });
    // An agent handoff has a message or a notice. The person's own takeover clears both.
    else if (to === "action" || (to === "takeover" && (run.message || run.notice))) {
      const reason = to === "action" ? "action" : (run.notice?.kind ?? "handoff");
      const prompt = reason === "browser-dialog" || reason === "browser-input-blocked";
      if (prompt) promptTabs.set(id, run.notice?.tabId ?? run.tabId);
      void showMcpNotice(id, {
        kind: prompt ? "prompt" : "step",
        reason,
        preparing: Boolean(run.preparing),
        paused: run.videoClock?.paused,
        current: run.planStep,
        total: (run.preparing ? run.setup : run.plan).length,
        site: reason === "password" ? run.notice?.site : undefined,
      });
    } else if (["complete", "stopped", "failed", "unknown"].includes(to))
      endNotices(id, to === "complete" && run.passwordRecorded);
    // The sharing tab may already be ready when the starting event arrives.
    else void clearMcpNotices(id, to === "starting" ? "screen" : undefined);
  },
});

/** Requests being got ready right now, so a second begin for the same one waits its turn. */
const beginning = new Set<string>();
/** The window each request's notices point at, read in the click without waiting. */
const noticeWindows = new Map<string, number>();
/** A prompt can be in the run's new window or in a tab it opened. */
const promptTabs = new Map<string, number>();
/** The tab each run waits to see again, by run, while its window is hidden. */
const hiddenTabs = new Map<string, number>();
/** What each request last opened its window for. */
const asked = new Map<string, string>();

/**
 * Only the person can decide this, so the request's window opens over what they are doing. Once
 * per decision: a plan they are changing in the chat doesn't open it again.
 */
function askPerson(requestId: string, notice: McpDecision): Promise<void> {
  const decision = JSON.stringify(notice);
  if (asked.get(requestId) !== decision) {
    asked.set(requestId, decision);
    void openRequestWindow(requestId).catch(() => undefined);
  }
  return showMcpNotice(requestId, notice);
}

function endNotices(id: string, review = false): void {
  noticeWindows.delete(id);
  promptTabs.delete(id);
  // A password may show in the video, so the person watches it before the AI app gets it.
  if (review) void askPerson(id, { kind: "decide", reason: "review" });
  else {
    asked.delete(id);
    void clearMcpNotices(id);
  }
}

async function bringTabForward(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (!tab) throw new Error("capture-tab-changed");
  await chrome.windows.update(tab.windowId, { focused: true });
  return tab;
}

async function openRequestTab(page: string, requestId: string): Promise<chrome.tabs.Tab> {
  const scope = await mcp.conversationKey(requestId);
  const tab = await openConversationTab(scope, page).catch(() => {
    throw new Error("browser-window");
  });
  noticeWindows.set(requestId, tab.windowId);
  return loaded(tab);
}

/** Finds the exact requested page. Only Enarro-owned tabs may be navigated to it. */
async function requestTab(page: string, requestId: string): Promise<chrome.tabs.Tab> {
  const href = new URL(page).href;
  const selected = await selectedTarget();
  const open = (await chrome.tabs.query({ windowType: "normal" }))
    .filter((tab) => !tab.pendingUrl && URL.parse(tab.url ?? "")?.href === href)
    .sort((a, b) => b.lastAccessed - a.lastAccessed);
  return open.find(({ id }) => id === selected?.id) ?? open[0] ?? openRequestTab(href, requestId);
}

/** A window can arrive blank or still show the previous page. Never plan on either one. */
async function loaded(opened: chrome.tabs.Tab): Promise<chrome.tabs.Tab> {
  if (opened.id === undefined) throw new Error("browser-window");
  const start = Date.now();
  for (;;) {
    const tab = await chrome.tabs.get(opened.id).catch(() => null);
    if (!tab || tab.windowId !== opened.windowId) throw new Error("browser-tab-site");
    const elapsed = Date.now() - start;
    // A committed page can still be loading images. Only a pending navigation needs longer.
    if (!tab.pendingUrl && toTarget(tab) && (tab.status === "complete" || elapsed >= 15_000))
      return tab;
    if (elapsed >= 60_000) throw new Error("browser-timeout");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The address the person's AI answers on. */
async function aiOrigin(): Promise<string | null> {
  const { active, saved } = await aiSettings();
  const settings = saved.find((item) => item.provider === active);
  return settings ? connectionOrigin(settings) : null;
}

async function missingAccess(origins: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const origin of new Set(origins))
    if (!(await chrome.permissions.contains({ origins: [originPermission(origin)] })))
      missing.push(origin);
  return missing;
}

/** Keep the cause, never a browser exception, account name or page text. */
function planningHold(error: unknown): RequestHold {
  const code = error instanceof Error ? error.message : "";
  switch (code) {
    case "browser-origin":
      return { reason: "failed", cause: "browser-tab-site" };
    case "mcp-not-connected":
    case "mcp-request-not-found":
    case "mcp-run-owner":
      return { reason: "failed", cause: "mcp-connection" };
    default: {
      const cause = PlanningIssueSchema.safeParse(code).data;
      return cause ? { reason: "failed", cause } : { reason: "failed" };
    }
  }
}

/**
 * A request an AI app sent while the switch lets it record without asking: Enarro presses what
 * the person would press in the chat. Anything only the person can give (an AI, a site's access,
 * a free moment) leaves the request waiting for them, with a notice.
 */
async function beginUnattended(requestId: string): Promise<void> {
  if (beginning.has(requestId)) return;
  beginning.add(requestId);
  try {
    const task = await mcp.unattendedRequest(requestId);
    if (!task) return;
    const hold = await planUnattended(task).catch(planningHold);
    if (!hold || !(await mcp.hold(requestId, hold))) return;
    if (hold.reason === "site-access")
      await askPerson(requestId, { kind: "site", sites: hold.origins });
    else
      await showMcpNotice(requestId, {
        kind: "needs",
        reason: "cause" in hold ? hold.cause : hold.reason,
      });
  } finally {
    beginning.delete(requestId);
  }
}

/** Plans the request the way the chat would. Null once planning began, else what it waits for. */
async function planUnattended(task: McpRecordingRequest): Promise<RequestHold | null> {
  if (!task.site) return { reason: "no-site" };
  const info = await mcpProviderInfo();
  const service = info.ready ? await aiOrigin() : null;
  if (!service) return { reason: "no-ai" };
  const run = RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" }));
  if (isRunActive(run) || info.activeRecording || displayStarting || exportStarting)
    return { reason: "busy" };
  const sites = requestOrigins(task);
  let missing = await missingAccess([service, ...sites]);
  if (missing.length) return { reason: "site-access", origins: missing };
  const tab = await openRequestTab(task.site, task.requestId);
  const target = toTarget(tab);
  if (!target) throw new Error("browser-tab-site");
  // The first page may have sent the tab to another address, such as www.example.com.
  const origins = [...new Set([new URL(target.url).origin, ...sites])];
  missing = await missingAccess(origins);
  if (missing.length) return { reason: "site-access", origins: missing };
  // The chat may have taken the request while the checks above waited.
  if (!(await mcp.unattendedRequest(task.requestId))) return null;
  await clearMcpNotices(task.requestId);
  await mcp.handleUi({ target: "mcp", type: "use-request", requestId: task.requestId });
  await planAppRequest(
    {
      target: "agent",
      type: "plan",
      draft: {
        goal: task.goal,
        instructions: [
          task.instructions,
          "Enarro is recording this on its own for an AI app, and nobody may be watching. Ask the user a question only when the video cannot be made without the answer.",
        ]
          .filter(Boolean)
          .join("\n\n"),
        allowedOrigins: origins,
        language: await captureLanguage(),
      },
      mcpRequestId: task.requestId,
      includeSavedInstructions: true,
    },
    tab,
  );
  return null;
}

/** Presses Start once for an unattended run whose plan is ready, on the tab it planned on. */
async function startUnattended(run: AgentRun, task: McpRecordingRequest): Promise<void> {
  try {
    // Planning already picked this tab. Do not navigate or replace it when starting this take.
    const tab = await chrome.tabs.get(run.tabId);
    const origin = OriginSchema.safeParse(tab.url).data;
    if (!origin || !run.draft.allowedOrigins.includes(origin)) throw new Error("browser-tab-site");
    await chrome.tabs.update(run.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    const target = toTarget(tab);
    if (!target) throw new Error("browser-tab-site");
    noticeWindows.set(task.requestId, tab.windowId);
    await chrome.storage.session.set({ target });
    notify();
    await handleAgent({
      target: "agent",
      type: "start",
      id: run.id,
      source: startSource(run),
      unattended: true,
      reviewedAt: run.updatedAt,
    });
  } catch {
    const current = RunSchema.nullable().parse(
      await agent.handle({ target: "agent", type: "status" }),
    );
    if (current?.id === run.id && current.status === "approval" && mcp.isUnattended(task.requestId))
      await askPerson(task.requestId, { kind: "decide", reason: "start" });
  }
}

/** A notice's click opens Enarro where the person can act: the request's window, or the panel. */
function openFromNotice(id: string): void {
  const notice = parseMcpNotice(id);
  if (!notice) return;
  void chrome.notifications.clear(id).catch(() => false);
  if (notice.kind === "hidden") {
    const tabId = hiddenTabs.get(notice.requestId);
    if (tabId !== undefined)
      void chrome.tabs
        .get(tabId)
        .then((tab) => focusTab(tabId, tab.windowId))
        .catch(() => undefined);
    return;
  }
  const openRequest = (): void => {
    void openRequestWindow(notice.requestId).catch(() => undefined);
  };
  if (notice.kind === "screen") {
    void (async () => {
      const run = RunSchema.nullable().parse(
        await agent.handle({ target: "agent", type: "status" }),
      );
      if (run?.mcpRequestId !== notice.requestId || run.status !== "starting" || !run.recordingId)
        return;
      const tab = await findSharingTab(run.recordingId);
      if (tab?.id === undefined) {
        openRequest();
        return;
      }
      await focusTab(tab.id, tab.windowId);
    })().catch(openRequest);
    return;
  }
  if (notice.kind === "prompt") {
    const tabId = promptTabs.get(notice.requestId);
    if (tabId === undefined) {
      openRequest();
      return;
    }
    // Start Open in the click itself. Focus the exact tab even if Chrome cannot open the panel.
    void chrome.sidePanel.open({ tabId }).catch(() => undefined);
    void bringTabForward(tabId).catch(() => undefined);
    return;
  }
  const windowId = noticeWindows.get(notice.requestId);
  // The request's window takes the decisions. The rest happens in the panel.
  if (notice.kind === "site" || notice.kind === "decide" || windowId === undefined) {
    openRequest();
    return;
  }
  // Opened in the click itself, the way Chrome requires.
  chrome.sidePanel.open({ windowId }).then(() => {
    void chrome.windows.update(windowId, { focused: true }).catch(() => undefined);
  }, openRequest);
}

const providers = createProviderService({
  runActive: async () =>
    isRunActive(
      RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" })),
    ),
  notify: notifyAi,
});

/**
 * Plans an AI app's request, from the chat or on its own. A request with a site is planned on a
 * tab of that site (`tab` when the caller already chose one), never on whatever tab the person
 * happens to be on, and the run keeps what the request asked to record.
 */
async function planAppRequest(
  message: Extract<AgentRequest, { type: "plan" }> & { mcpRequestId: string },
  tab?: chrome.tabs.Tab,
): Promise<AgentRun> {
  if (preparing || (await activeRecording())) throw new Error("agent-mcp-recording-active");
  const task = await mcp.assertCanPlan(message.mcpRequestId);
  let draft = message.draft;
  if (task.site) {
    tab ??= await requestTab(task.site, task.requestId);
    const target = toTarget(tab);
    if (!target) throw new Error("browser-tab-site");
    // ponytail: a first page that moves to a site Chrome has not allowed (example.com to
    // www.example.com) fails planning as off the plan; the AI app can send that address instead.
    const landed = new URL(target.url).origin;
    if (!draft.allowedOrigins.includes(landed) && !(await missingAccess([landed])).length)
      draft = { ...draft, allowedOrigins: [landed, ...draft.allowedOrigins] };
    noticeWindows.set(task.requestId, tab.windowId);
    await chrome.storage.session.set({ target });
    notify();
  }
  // The AI app's own plan, whoever pressed: it skips planning with the person's own AI.
  const given: Plan | undefined = task.steps && {
    title: task.title ?? (task.goal.split("\n")[0] ?? task.goal).slice(0, 120).trim(),
    ...(task.setupSteps?.length ? { setup: task.setupSteps } : {}),
    steps: task.steps,
    ...(task.captions ? { captions: task.captions } : {}),
    ...(task.consequentialSteps ? { consequentialSteps: task.consequentialSteps } : {}),
    sites: task.sites ?? [],
  };
  const planned = RunSchema.parse(
    await agent.planRequest({ ...message, draft }, given, {
      ...(task.capture ? { capture: task.capture === "screen" ? "display" : "tab" } : {}),
      ...(task.site ? { site: siteOrigin(task.site), tabId: tab?.id } : {}),
    }),
  );
  try {
    await mcp.bindRun(message.mcpRequestId, planned.id);
  } catch (error) {
    await agent.handle({ target: "agent", type: "stop", id: planned.id }).catch(() => undefined);
    throw error;
  }
  return planned;
}

async function handleAgent(message: AgentRequest): Promise<unknown> {
  if (message.type === "plan" && message.mcpRequestId) {
    const { mcpRequestId } = message;
    try {
      return await planAppRequest({ ...message, mcpRequestId });
    } catch (error) {
      // Use-request cleared the hold. Restore the card if a retry failed before binding a run.
      if (mcp.isUnattended(mcpRequestId)) await mcp.hold(mcpRequestId, planningHold(error));
      throw error;
    }
  }
  // Enarro presses Start only for an AI app that is still there. The person can always press it.
  if (message.type === "start" && message.unattended) {
    const run = RunSchema.nullable().parse(await agent.handle({ target: "agent", type: "status" }));
    if (run?.id === message.id && run.mcpRequestId) {
      const paired = await mcp.state();
      if (
        paired.connection !== "connected" ||
        !paired.requests.some(
          (entry) =>
            entry.owned &&
            entry.selected &&
            entry.request.requestId === run.mcpRequestId &&
            entry.status.runId === run.id &&
            !["stopped", "failed", "unknown"].includes(entry.status.state),
        )
      )
        throw new Error("mcp-request-not-found");
    }
  }
  const result = await agent.handle(message);
  if (
    [
      "switch-connection",
      "choose-model",
      "choose-effort",
      "save-connection",
      "forget-connection",
    ].includes(message.type)
  )
    notifyAi();
  return result;
}

async function handle(
  message: BackgroundRequest,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (message.type) {
    case "status": {
      const active = preparing ? undefined : await activeRecording();
      return {
        target: await selectedTarget(),
        activeRecordingId: active?.id ?? null,
        proofRunning: proofTask !== null,
      };
    }
    case "open-panel": {
      const windowId = sender.tab?.windowId;
      if (windowId === undefined) throw new Error("capture-window-missing");
      // Open within the message's user gesture, before any storage lookup.
      await chrome.sidePanel.open({ windowId });
      const target = await selectedTarget();
      if (target) {
        const tab = await chrome.tabs.get(target.id);
        if (tab.windowId === windowId) await chrome.tabs.update(target.id, { active: true });
      }
      return null;
    }
    case "select-tab": {
      // Back to a tab the person left: it comes forward and becomes the tab Enarro records.
      const tab = await chrome.tabs.get(message.tabId);
      const next = toTarget(tab);
      if (!next) throw new Error("capture-tab-changed");
      await bringTabForward(next.id);
      await chrome.storage.session.set({ target: next });
      notify();
      return next;
    }
    case "open-library":
      await chrome.tabs.create({ url: chrome.runtime.getURL("library.html") });
      return null;
    case "open-proof": {
      const tab = await chrome.tabs.create({ url: `${PROOF_ORIGIN}/start` });
      const target = toTarget({
        ...tab,
        url: `${PROOF_ORIGIN}/start`,
        title: "Enarro browser proof",
      });
      if (!target) throw new Error("proof-tab-missing");
      await chrome.storage.session.set({ target });
      notify();
      return target;
    }
    case "open-display": {
      const language = await captureLanguage();
      if (preparing || (await activeRecording())) throw new Error("recording-already-active");
      await openDisplay(crypto.randomUUID(), false, language);
      return null;
    }
    case "validate-display": {
      if (new URL(sender.url ?? "").pathname !== "/capture.html") return null;
      const key = displayIntentKey(message.recordingId);
      const values: Record<string, unknown> = await chrome.storage.session.get(key);
      const intent = DisplayIntentSchema.safeParse(values[key]);
      if (!intent.success || intent.data.tabId !== sender.tab?.id) return null;
      await assertNoExport();
      if (intent.data.agent && !(await agent.canStartCapture(message.recordingId))) return null;
      return { language: intent.data.language };
    }
    case "capture-tab":
      return startTab(message, await captureLanguage());
    case "stop":
      await agent.stopForRecording(message.recordingId);
      return stopRecording(message.recordingId);
    case "run-proof": {
      if (proofTask) throw new Error("proof-already-running");
      const recording = await getRecording(message.recordingId);
      if (recording?.status !== "recording" || recording.source !== "tab")
        throw new Error("proof-recording-required");
      const abort = new AbortController();
      proofAbort = abort;
      const work = runFixtureProof(recording, { signal: abort.signal, onEntry: appendJournal });
      proofTask = work;
      notify();
      try {
        await work;
        return null;
      } catch {
        throw new Error("proof-steps-failed");
      } finally {
        proofAbort = null;
        proofTask = null;
        notify();
      }
    }
  }
}

/** Builds up to 0.3.35 had an Enarro account. Nothing reads its sign-in or its jobs any more. */
async function forgetAccount(): Promise<void> {
  const keys = await chrome.storage.local.getKeys();
  const gone = [
    "enarro-account-connection",
    "enarro-account-instructions-draft",
    "enarro-cloud-job",
    "enarro:ai-mode",
    "enarro:voice-source",
  ];
  await chrome.storage.local.remove(
    keys.filter((key) => gone.includes(key) || key.startsWith("enarro-narration-jobs:")),
  );
}

export default defineBackground(() => {
  mcp.start();
  void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  void chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  // A rule that failed to install shows up as the provider's own refusal on the next call.
  void installProviderRules().catch(() => undefined);
  // A voice request this worker was waiting for when it stopped cannot be answered any more.
  void voiceJobs.recover().catch(() => undefined);
  // A reply nobody attached does not stay in the private file space for good.
  void discardOldVoiceFiles().catch(() => undefined);

  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason !== "update") return;
    // Builds before several AIs kept the only one in a single slot.
    void moveSingleConnection().then(notifyUI, () => undefined);
    void forgetAccount().catch(() => undefined);
  });

  chrome.action.onClicked.addListener((tab) => {
    if (tab.id !== undefined) void chrome.sidePanel.open({ tabId: tab.id }).catch(() => undefined);
    const target = toTarget(tab);
    // The recorder/library belongs to Enarro, not a new website selection.
    if (!target && tab.url?.startsWith(chrome.runtime.getURL(""))) return;
    void chrome.storage.session.set({ target }).then(notify);
  });

  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    void chrome.storage.session.get("target").then((saved: Record<string, unknown>) => {
      const parsed = TargetTabSchema.safeParse(saved.target);
      if (parsed.success && parsed.data.id === tabId) {
        return chrome.storage.session.set({ target: toTarget(tab) }).then(notify);
      }
    });
    // A page opened in the tab the person is looking at counts as the tab they are on.
    if (tab.active && change.url !== undefined) void followTab(tab).catch(() => undefined);
  });
  chrome.tabs.onActivated.addListener(({ tabId }) => {
    void chrome.tabs
      .get(tabId)
      .then(followTab)
      .catch(() => undefined);
  });
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    void chrome.tabs
      .query({ active: true, windowId })
      .then(([tab]) => followTab(tab))
      .catch(() => undefined);
  });

  // The panel's port carries only pings. Each one keeps this worker awake while a person
  // reads a plan or types a reply. The offscreen recorder's screencast port carries frames.
  chrome.runtime.onConnect.addListener((port) => {
    if (port.sender?.id !== chrome.runtime.id) {
      port.disconnect();
      return;
    }
    if (
      port.name === SCREENCAST_PORT &&
      port.sender.tab === undefined &&
      port.sender.url === chrome.runtime.getURL("offscreen.html")
    ) {
      serveScreencast(port);
      return;
    }
    if (port.name !== "panel") {
      port.disconnect();
      return;
    }
    port.onMessage.addListener(() => undefined);
  });

  chrome.notifications.onClicked.addListener(openFromNotice);
  // A site the person just allowed may be the one an AI app's request waits for.
  chrome.permissions.onAdded.addListener(() => {
    void mcp.resumeUnattended().catch(() => undefined);
  });

  chrome.runtime.onMessage.addListener(
    (raw: unknown, sender, respond: (value: unknown) => void) => {
      if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("")))
        return false;
      const ownerMessage = NarrationOwnerRequestSchema.safeParse(raw);
      if (ownerMessage.success) {
        if (sender.tab !== undefined || sender.url !== chrome.runtime.getURL("offscreen.html"))
          return false;
        void navigator.locks
          .request("enarro-narration-status", async () => {
            const contexts = await chrome.runtime.getContexts({
              contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
            });
            if (
              !contexts.some(
                (context) =>
                  context.contextId === ownerMessage.data.contextId &&
                  context.documentUrl === sender.url,
              )
            )
              throw new Error("narration-owner-changed");
            if (ownerMessage.data.type === "load") {
              const values: Record<string, unknown> =
                await chrome.storage.local.get(NARRATION_EXPORT_KEY);
              return values[NARRATION_EXPORT_KEY] === undefined
                ? null
                : NarrationExportStatusSchema.parse(values[NARRATION_EXPORT_KEY]);
            }
            const { status } = ownerMessage.data;
            await chrome.storage.local.set({ [NARRATION_EXPORT_KEY]: status });
            if (status.plan && status.state !== "running") notify();
            return null;
          })
          .then(
            (data) => respond({ ok: true, data }),
            () => respond({ ok: false, error: "narration-export-storage" }),
          );
        return true;
      }
      const voiceOwner = VoiceOwnerRequestSchema.safeParse(raw);
      if (voiceOwner.success) {
        // Only the offscreen page asks, and it gets the key in a reply that no other page hears.
        // It also says when a call finished, for a worker that restarted while the provider spoke.
        if (sender.tab !== undefined || sender.url !== chrome.runtime.getURL("offscreen.html"))
          return false;
        void (async () => {
          const contexts = await chrome.runtime.getContexts({
            contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
          });
          if (
            !contexts.some(
              (context) =>
                context.contextId === voiceOwner.data.contextId &&
                context.documentUrl === sender.url,
            )
          )
            throw new Error("voice-unavailable");
          const ask = voiceOwner.data;
          if (ask.type === "finished") return voiceJobs.lateReply(ask.requestId, ask.audio);
          const connection = voice.lend(ask.requestId);
          if (!connection) throw new Error("voice-unavailable");
          return connection;
        })().then(
          (data) => respond({ ok: true, data }),
          () => respond({ ok: false, error: "voice-unavailable" }),
        );
        return true;
      }
      const change = z
        .object({ target: z.literal("ui"), type: z.literal("recording-changed"), id: z.uuid() })
        .safeParse(raw);
      if (change.success) {
        // A finished or interrupted recording gives its tab back: detach the debugger.
        void getRecording(change.data.id)
          .then(async (recording) => {
            if (recording) {
              await agent.recordingChanged(recording);
              if (recording.status !== "recording") {
                await releaseBrowser(recording.id, recording.tabId ?? undefined);
                // MCP starts the same export when the recording and its run are both final.
                const run = await recordingRun(recording.id);
                if (!run?.mcpRequestId && run?.captions.length && recording.bytes)
                  await planVideo(recording, run.captions);
              }
            }
          })
          .catch(() => undefined)
          .finally(notify);
        return false;
      }
      const path = new URL(sender.url).pathname;
      const isPanel = ["/library.html", "/sidepanel.html", "/request.html"].includes(path);
      const exportMessage = NarrationExportRequestSchema.safeParse(raw);
      if (exportMessage.success) {
        // The result card can make a plan copy, not run the voice editor.
        if (path !== "/library.html" && (!isPanel || exportMessage.data.type === "start"))
          return false;
        void panelExport(exportMessage.data, path === "/library.html").then(
          (data) => respond({ ok: true, data }),
          (cause: unknown) =>
            respond({
              ok: false,
              error:
                cause instanceof Error && /^narration-[a-z-]+$/.test(cause.message)
                  ? cause.message
                  : "narration-unavailable",
            }),
        );
        return true;
      }
      const voiceMessage = VoiceRequestSchema.safeParse(raw);
      if (voiceMessage.success) {
        // Voice setup and connection tests work in both the side panel and the full library;
        // narration line generation belongs to the library editor.
        if (isVoiceJobRequest(voiceMessage.data) ? path !== "/library.html" : !isPanel)
          return false;
        void (
          isVoiceJobRequest(voiceMessage.data)
            ? voiceJobs.handle(voiceMessage.data)
            : voice.handle(voiceMessage.data)
        ).then(
          (data) => respond({ ok: true, data }),
          (cause: unknown) => respond({ ok: false, error: voiceJobError(cause) }),
        );
        return true;
      }
      const mcpMessage = McpUiRequestSchema.safeParse(raw);
      if (mcpMessage.success) {
        if (!isPanel) return false;
        void mcp.handleUi(mcpMessage.data).then(
          (data) => {
            if (mcpMessage.data.type === "use-request" || mcpMessage.data.type === "allow-export")
              void clearMcpNotices(mcpMessage.data.requestId);
            respond({ ok: true, data });
          },
          (cause: unknown) =>
            respond({
              ok: false,
              error:
                cause instanceof Error && /^mcp-[a-z-]+$/.test(cause.message)
                  ? cause.message
                  : "mcp-failed",
            }),
        );
        return true;
      }
      const providerMessage = ProviderRequestSchema.safeParse(raw);
      if (providerMessage.success) {
        if (!isPanel) return false;
        // The full page signs in from its own tab; the panel returns to the tab it belongs to.
        void (async () => sender.tab?.id ?? (await selectedTarget())?.id)()
          .then((tabId) => providers.handle(providerMessage.data, tabId))
          .then(
            (data) => respond({ ok: true, data }),
            (cause: unknown) =>
              respond({
                ok: false,
                error:
                  cause instanceof Error && /^provider-[a-z-]+$/.test(cause.message)
                    ? cause.message
                    : "provider-failed",
              }),
          );
        return true;
      }
      const agentMessage = AgentRequestSchema.safeParse(raw);
      if (agentMessage.success) {
        if (!isPanel) return false;
        void handleAgent(agentMessage.data).then(
          (data) => respond({ ok: true, data }),
          (cause: unknown) => {
            const error =
              cause instanceof Error &&
              /^(agent|browser|model|capture|recording|mcp)-[a-z-]+$/.test(cause.message)
                ? cause.message
                : "agent-failed";
            respond({ ok: false, error });
          },
        );
        return true;
      }
      const parsed = BackgroundRequestSchema.safeParse(raw);
      if (!parsed.success) return false;
      void handle(parsed.data, sender).then(
        (data) => respond({ ok: true, data }),
        (cause: unknown) => {
          const message =
            cause instanceof Error && /^(recording-|capture-|proof-)/.test(cause.message)
              ? cause.message
              : "recording-action-failed";
          respond({ ok: false, error: message });
        },
      );
      return true;
    },
  );
});
