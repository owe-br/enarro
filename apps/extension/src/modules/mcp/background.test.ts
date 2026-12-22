import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpRecordingRequest } from "@enarro/shared";
import { RunSchema } from "../../shared/agent.ts";
import type { McpClientHost } from "./client.ts";
import { planOwnKey } from "../agent/byok.ts";
import type * as ByokModule from "../agent/byok.ts";
import { createModelProvider } from "../agent/model.ts";
import type * as ModelModule from "../agent/model.ts";
import { releaseBrowser } from "../browser/driver.ts";
import type * as DriverModule from "../browser/driver.ts";
import { getRecording } from "../recording/store.ts";

const bridge = vi.hoisted(() => ({
  start: vi.fn(),
  unattendedRequest: vi.fn<(id: string) => Promise<McpRecordingRequest | null>>(),
  hold: vi.fn(() => Promise.resolve(true)),
  assertCanPlan: vi.fn<(id: string) => Promise<McpRecordingRequest>>(),
  conversationKey: vi.fn(() => Promise.resolve("broker:client")),
  assertRunConsent: vi.fn<(requestId: string, runId: string) => Promise<void>>(),
  bindRun: vi.fn<(requestId: string, runId: string) => Promise<void>>(),
  refreshRun: vi.fn<() => Promise<void>>(),
  handleUi: vi.fn<() => Promise<unknown>>(),
  state: vi.fn(),
  isUnattended: vi.fn(() => false),
  resumeUnattended: vi.fn(() => Promise.resolve()),
  appLogins: vi.fn<(id: string) => Promise<{ site: string; username: string; password: string }[]>>(
    () => Promise.resolve([]),
  ),
}));
const instructions = vi.hoisted(() => vi.fn<() => Promise<string>>());
const notices = new Map<string, chrome.notifications.NotificationCreateOptions>();
const showNotice = vi.fn((id: string, options: chrome.notifications.NotificationCreateOptions) => {
  notices.set(id, options);
  return Promise.resolve(id);
});
let clickNotice: (id: string) => void;
let clientHost: McpClientHost | undefined;
vi.mock("wxt/utils/define-background", () => ({
  defineBackground: (setup: () => void) => {
    setup();
    return {};
  },
}));
vi.mock("../../lib/preferences.ts", () => ({
  initializePreferences: () => Promise.resolve(),
  getPreferences: () => ({ language: "pt-BR" }),
  readSavedInstructions: instructions,
}));
vi.mock("./client.ts", () => ({
  createMcpClient: (host: McpClientHost) => {
    clientHost = host;
    return bridge;
  },
}));
vi.mock("../agent/connection.ts", () => ({
  getConnection: () =>
    Promise.resolve({ provider: "openai", model: "test-model", apiKey: "test-key" }),
  savedSecrets: () => Promise.resolve(["test-key"]),
  // Two saved AIs: health names the one in use, not the first one saved.
  aiSettings: () =>
    Promise.resolve({
      active: "openrouter",
      saved: [
        { provider: "openai", model: "test-model", hasKey: true, remembered: false },
        {
          provider: "openrouter",
          model: "vendor/model-4",
          modelName: "Model 4",
          hasKey: true,
          remembered: true,
        },
      ],
    }),
  moveSingleConnection: () => Promise.resolve(),
}));
vi.mock("../agent/model.ts", async (original) => ({
  ...(await original<typeof ModelModule>()),
  createModelProvider: vi.fn(() => ({ id: "openai", model: "test-model", createStream: vi.fn() })),
}));
vi.mock("../agent/loop.ts", () => ({ runGoal: vi.fn() }));
vi.mock("../agent/byok.ts", async (original) => ({
  ...(await original<typeof ByokModule>()),
  planOwnKey: vi.fn(),
}));
vi.mock("../browser/driver.ts", async (original) => ({
  ...(await original<typeof DriverModule>()),
  releaseBrowser: vi.fn(() => Promise.resolve()),
  // Planning reads the page when it can; these tests plan without one.
  readPage: vi.fn(() => Promise.reject(new Error("no page"))),
}));
vi.mock("../browser/proof.ts", () => ({
  releaseBrowser: vi.fn(() => Promise.resolve()),
}));
vi.mock("../recording/store.ts", () => ({
  getRecording: vi.fn(() => Promise.resolve(undefined)),
  listRecordings: () => Promise.resolve([]),
  listJournal: () => Promise.resolve([]),
  recentTitles: () => Promise.resolve([]),
  saveAgentRun: vi.fn(() => Promise.resolve()),
  recordingBlob: vi.fn(() => Promise.resolve(new Blob())),
  recordingRun: vi.fn(() => Promise.resolve(null)),
}));

type Listener = (
  raw: unknown,
  sender: chrome.runtime.MessageSender,
  respond: (value: unknown) => void,
) => boolean | undefined;
let listener: Listener | undefined;
const sender = {
  id: "abcdefghijklmnopabcdefghijklmnop",
  url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html",
};
const draft = {
  goal: "Show settings",
  instructions: "",
  allowedOrigins: ["https://example.com"],
  language: "en",
};
async function send(message: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!listener?.(message, sender, resolve)) reject(new Error("No background handler"));
  });
}
/** A run planned for an AI app's request, with that request's own plan. */
async function plannedRun(requestId: string) {
  bridge.assertCanPlan.mockResolvedValueOnce({ requestId, goal: draft.goal, steps: ["Sign in"] });
  return z
    .object({ ok: z.literal(true), data: RunSchema })
    .parse(await send({ target: "agent", type: "plan", draft, mcpRequestId: requestId })).data;
}
async function currentRun() {
  return z
    .object({ ok: z.literal(true), data: RunSchema })
    .parse(await send({ target: "agent", type: "status" })).data;
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  notices.clear();
  bridge.assertCanPlan.mockImplementation((requestId) =>
    Promise.resolve({ requestId, goal: draft.goal }),
  );
  bridge.assertRunConsent.mockResolvedValue();
  bridge.bindRun.mockResolvedValue();
  bridge.refreshRun.mockResolvedValue();
  bridge.isUnattended.mockReturnValue(false);
  bridge.handleUi.mockResolvedValue({});
  bridge.state.mockReset();
  instructions.mockResolvedValue("");
  vi.mocked(planOwnKey).mockResolvedValue({
    outcome: {
      kind: "plan",
      title: "Settings",
      steps: ["Open settings"],
      consequentialSteps: [],
      origins: ["https://example.com"],
      message: "",
    },
    history: [],
  });
  const session: Record<string, unknown> = {};
  listener = undefined;
  clientHost = undefined;
  const storage = {
    get: () => Promise.resolve({ ...session }),
    set: (patch: Record<string, unknown>) => {
      Object.assign(session, patch);
      return Promise.resolve();
    },
    setAccessLevel: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  };
  vi.stubGlobal("chrome", {
    alarms: {
      create: vi.fn(() => Promise.resolve()),
      clear: vi.fn(() => Promise.resolve(true)),
      onAlarm: { addListener: vi.fn() },
    },
    storage: { local: storage, session: storage },
    permissions: { contains: () => Promise.resolve(true), onAdded: { addListener: vi.fn() } },
    notifications: {
      create: showNotice,
      clear: (id: string) => Promise.resolve(notices.delete(id)),
      onClicked: {
        addListener: (next: typeof clickNotice) => {
          clickNotice = next;
        },
      },
    },
    sidePanel: { open: vi.fn(() => Promise.resolve()) },
    runtime: {
      id: sender.id,
      getURL: (path: string) => `chrome-extension://${sender.id}/${path}`,
      sendMessage: () => Promise.resolve(),
      onConnect: { addListener: vi.fn() },
      ContextType: { TAB: "TAB" },
      getContexts: vi.fn(() => Promise.resolve([])),
      onInstalled: { addListener: vi.fn() },
      onMessage: {
        addListener: (next: Listener) => {
          listener = next;
        },
      },
    },
    action: { onClicked: { addListener: vi.fn() } },
    tabs: {
      update: vi.fn(() => Promise.resolve({ windowId: 9 })),
      query: () => Promise.resolve([{ id: 1, title: "Test page", url: "https://example.com/" }]),
      onUpdated: { addListener: vi.fn() },
      onActivated: { addListener: vi.fn() },
    },
    windows: {
      update: vi.fn(() => Promise.resolve()),
      create: vi.fn(() => Promise.resolve({ id: 20 })),
      getLastFocused: vi.fn(() =>
        Promise.resolve({ id: 9, left: 100, top: 50, width: 1200, height: 900 }),
      ),
      WINDOW_ID_NONE: -1,
      onFocusChanged: { addListener: vi.fn() },
    },
  });
  await import("../../entrypoints/background.ts");
});
afterEach(async () => {
  if (clientHost) {
    const run = await clientHost.getRun();
    if (run && !["complete", "stopped", "failed"].includes(run.status))
      await clientHost.stopRun(run.id);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function unattendedPlan(delay: number) {
  const requestId = crypto.randomUUID();
  const task = {
    requestId,
    goal: "Show settings".padEnd(248, "x"),
    site: "https://example.com/start",
    sites: ["account.example.com", "help.example.com"],
    setupSteps: Array.from({ length: 6 }, (_, i) => `Prepare ${i}`),
    steps: Array.from({ length: 6 }, (_, i) => `Show ${i}`),
    captions: Array.from({ length: 6 }, (_, i) => `Caption ${i}`),
  };
  bridge.assertCanPlan.mockResolvedValue(task);
  bridge.unattendedRequest.mockResolvedValue(task);
  const at = Date.now();
  const tab = () =>
    Date.now() - at < delay
      ? { id: 2, windowId: 8, url: "about:blank", pendingUrl: task.site, status: "loading" }
      : { id: 2, windowId: 8, url: task.site, status: "complete" };
  const other = { id: 3, windowId: 9, url: "https://account.example.com/", title: "Other" };
  vi.stubGlobal("chrome", {
    ...chrome,
    windows: { ...chrome.windows, create: vi.fn(() => Promise.resolve({ id: 8, tabs: [tab()] })) },
    tabs: {
      ...chrome.tabs,
      get: vi.fn((id: number) => Promise.resolve(id === other.id ? other : tab())),
    },
  });
  return { task, other };
}

describe("MCP background coordination", () => {
  it("waits for a slow first page without replaying navigation or planning with a model", async () => {
    vi.useFakeTimers();
    const { task } = unattendedPlan(21_000);
    const attempt = clientHost?.begin?.(task.requestId);
    await vi.advanceTimersByTimeAsync(15_500);
    expect(bridge.hold).not.toHaveBeenCalled();
    expect(bridge.bindRun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6_000);
    await attempt;
    expect(await currentRun()).toMatchObject({
      status: "approval",
      tabId: 2,
      plan: task.steps,
      setup: task.setupSteps,
      captions: task.captions,
    });
    expect(chrome.windows.create).toHaveBeenCalledOnce();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(bridge.bindRun).toHaveBeenCalledOnce();
    expect(planOwnKey).not.toHaveBeenCalled();
  });

  it("bounds a stalled first navigation without using the old page or issuing it twice", async () => {
    vi.useFakeTimers();
    const { task } = unattendedPlan(Infinity);
    const attempt = clientHost?.begin?.(task.requestId);
    await vi.advanceTimersByTimeAsync(60_500);
    await attempt;
    expect(bridge.hold).toHaveBeenCalledExactlyOnceWith(task.requestId, {
      reason: "failed",
      cause: "browser-timeout",
    });
    expect(bridge.bindRun).not.toHaveBeenCalled();
    expect(chrome.windows.create).toHaveBeenCalledOnce();
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(notices.get(`enarro-mcp:needs:${task.requestId}`)?.message).toContain("1 minuto");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("restores the same card after a failed retry and never passes browser text to the app", async () => {
    const { task } = unattendedPlan(0);
    vi.mocked(chrome.windows.create).mockRejectedValue(new Error("private window title"));
    await clientHost?.begin?.(task.requestId);
    expect(bridge.hold).toHaveBeenCalledExactlyOnceWith(task.requestId, {
      reason: "failed",
      cause: "browser-window",
    });
    bridge.isUnattended.mockReturnValueOnce(true);
    const retry = await send({
      target: "agent",
      type: "plan",
      draft,
      mcpRequestId: task.requestId,
    });
    expect(retry).toEqual({ ok: false, error: "browser-window" });
    expect(bridge.hold).toHaveBeenCalledTimes(2);
    expect(bridge.hold).toHaveBeenLastCalledWith(task.requestId, {
      reason: "failed",
      cause: "browser-window",
    });
    expect(JSON.stringify(showNotice.mock.calls)).not.toContain("private window title");
    expect(bridge.bindRun).not.toHaveBeenCalled();
  });

  it("keeps the requested page even if focus moves to another allowed tab before planning", async () => {
    const { task, other } = unattendedPlan(0);
    const session = chrome.storage.session;
    vi.stubGlobal("chrome", {
      ...chrome,
      storage: {
        ...chrome.storage,
        session: {
          ...session,
          get: (key: string) =>
            key === "target" ? Promise.resolve({ target: other }) : session.get(key),
        },
      },
    });
    await clientHost?.begin?.(task.requestId);
    expect(bridge.hold).not.toHaveBeenCalled();
    expect(await currentRun()).toMatchObject({ status: "approval", tabId: 2 });
  });

  it("reports the AI in use to health when several are saved, by its model's name", async () => {
    expect(await clientHost?.getProviderInfo()).toMatchObject({
      mode: "own-key",
      ready: true,
      provider: "OpenRouter",
      model: "Model 4",
      auth: "key",
    });
  });

  it("cancels real planning setup through the MCP host before saved instructions resolve", async () => {
    let release: ((text: string) => void) | undefined;
    instructions.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const requestId = crypto.randomUUID();
    const planning = send({ target: "agent", type: "plan", draft, mcpRequestId: requestId });
    await vi.waitFor(() => expect(release).toBeDefined());
    bridge.handleUi.mockImplementationOnce(async () => {
      if (!clientHost) throw new Error("No MCP host");
      await clientHost.cancelPlan(requestId);
      return {};
    });
    expect(await send({ target: "mcp", type: "cancel-request", requestId })).toMatchObject({
      ok: true,
    });
    if (!release) throw new Error("No pending instructions");
    release("Saved instructions");
    expect(await planning).toEqual({ ok: false, error: "agent-stopped" });
    expect((await currentRun()).status).toBe("stopped");
    expect(createModelProvider).not.toHaveBeenCalled();
    expect(planOwnKey).not.toHaveBeenCalled();
    expect(bridge.bindRun).not.toHaveBeenCalled();
  });

  it("lets the person start a plan whose AI app is gone, and never starts it alone", async () => {
    const run = await plannedRun(crypto.randomUUID());
    bridge.state.mockResolvedValue({ connection: "waiting", requests: [] });
    const start = { target: "agent", type: "start", id: run.id, source: "tab" };
    expect(await send({ ...start, unattended: true })).toEqual({
      ok: false,
      error: "mcp-request-not-found",
    });
    expect(await send(start)).toMatchObject({ ok: true, data: { status: "starting" } });
  });

  it("keeps bind-failure cleanup scoped to the exact created run, not a newer local plan", async () => {
    let createdId: string | undefined;
    let newerId: string | undefined;
    bridge.bindRun.mockImplementationOnce(async (_requestId, runId) => {
      createdId = runId;
      await vi.waitFor(async () => expect((await currentRun()).status).toBe("approval"));
      await send({ target: "agent", type: "stop", id: runId });
      const next = z
        .object({ ok: z.literal(true), data: RunSchema })
        .parse(await send({ target: "agent", type: "plan", draft }));
      newerId = next.data.id;
      throw new Error("mcp-request-used");
    });
    expect(
      await send({ target: "agent", type: "plan", draft, mcpRequestId: crypto.randomUUID() }),
    ).toEqual({ ok: false, error: "mcp-request-used" });
    await vi.waitFor(async () =>
      expect(await currentRun()).toMatchObject({ id: newerId, status: "approval" }),
    );
    expect(createdId).not.toBe(newerId);
    expect(releaseBrowser).toHaveBeenCalledWith(createdId);
    expect(releaseBrowser).not.toHaveBeenCalledWith(newerId);
  });

  it("runs an AI app's own plan without a planning call, and keeps it open to changes", async () => {
    const requestId = crypto.randomUUID();
    bridge.assertCanPlan.mockResolvedValueOnce({
      requestId,
      goal: draft.goal,
      title: "Change the theme",
      steps: ["Open settings", "Pick Dark"],
      consequentialSteps: [2],
      sites: ["accounts.example.com"],
    });
    const planned = z
      .object({ ok: z.literal(true), data: RunSchema })
      .parse(await send({ target: "agent", type: "plan", draft, mcpRequestId: requestId })).data;
    expect(planned).toMatchObject({
      status: "approval",
      title: "Change the theme",
      plan: ["Open settings", "Pick Dark"],
      // The step the AI app marked shows as "On your behalf" and runs without asking.
      consequentialSteps: [2],
    });
    expect(planned.draft.allowedOrigins).toEqual([
      "https://example.com",
      "https://accounts.example.com",
    ]);
    expect(planOwnKey).not.toHaveBeenCalled();
    expect(bridge.bindRun).toHaveBeenCalledWith(requestId, planned.id);

    // A change the person asks for goes to the AI with the given plan in the conversation.
    expect(
      await send({ target: "agent", type: "reply", id: planned.id, message: "Add a last step" }),
    ).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(planOwnKey).toHaveBeenCalledOnce());
    const history = JSON.stringify(vi.mocked(planOwnKey).mock.calls[0]);
    expect(history).toContain("1. Open settings");
    expect(history).toContain("(consequentialSteps): 2");
    expect(history).toContain("Add a last step");
  });

  it("plans an AI app's request on the exact page, with the capture it asked for", async () => {
    const requestId = crypto.randomUUID();
    bridge.assertCanPlan.mockResolvedValue({
      requestId,
      goal: draft.goal,
      site: "https://app.example.com/start",
      sites: ["developers.example.org"],
      capture: "screen",
    });
    // The person is on another site of the request, newer than the request's own site's tabs.
    const tabs = [
      { id: 1, windowId: 1, title: "Dev", url: "https://developers.example.org/", lastAccessed: 9 },
      { id: 2, windowId: 1, title: "App", url: "https://app.example.com/start", lastAccessed: 2 },
      { id: 3, windowId: 1, title: "Old", url: "https://app.example.com/old", lastAccessed: 8 },
    ];
    vi.stubGlobal("chrome", {
      ...chrome,
      tabs: {
        ...chrome.tabs,
        query: () => Promise.resolve(tabs),
        get: (id: number) => Promise.resolve(tabs.find((tab) => tab.id === id)),
        update: vi.fn(() => Promise.resolve()),
        create: vi.fn(),
      },
      windows: { ...chrome.windows, update: vi.fn(() => Promise.resolve()) },
    });
    await chrome.storage.session.set({ target: { id: 1, title: "Dev", url: tabs[0]?.url } });
    const planned = z.object({ ok: z.literal(true), data: RunSchema }).parse(
      await send({
        target: "agent",
        type: "plan",
        draft: { ...draft, allowedOrigins: ["https://app.example.com"] },
        mcpRequestId: requestId,
      }),
    ).data;
    expect(planned).toMatchObject({
      tabId: 2,
      capture: "display",
      site: "https://app.example.com",
    });
    expect(chrome.tabs.update).not.toHaveBeenCalled();
    expect(chrome.tabs.create).not.toHaveBeenCalled();

    // Being on the same site but a different page does not change the requested start page.
    // The person's tab stays as it is.
    await send({ target: "agent", type: "stop", id: planned.id });
    vi.mocked(chrome.tabs.update).mockClear();
    await chrome.storage.session.set({ target: { id: 3, title: "Old", url: tabs[2]?.url } });
    const again = z.object({ ok: z.literal(true), data: RunSchema }).parse(
      await send({
        target: "agent",
        type: "plan",
        draft: { ...draft, allowedOrigins: ["https://app.example.com"] },
        mcpRequestId: requestId,
      }),
    ).data;
    expect(again.tabId).toBe(2);
    expect(chrome.tabs.update).not.toHaveBeenCalled();
  });

  it("distinguishes plan review from help on setup step 3 without showing private text", async () => {
    const requestId = crypto.randomUUID();
    const request = { requestId, goal: draft.goal, clientName: "private client" };
    const run = { ...(await plannedRun(requestId)), setup: ["a", "b", "private step", "d"] };
    vi.useFakeTimers();
    clientHost?.moved?.(request, "planning", "question", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(1);
    expect([...notices.values()][0]?.message).toContain("Responda no chat");
    clientHost?.moved?.(request, "planning", "approval", run);
    await vi.advanceTimersByTimeAsync(0);
    expect([...notices.values()]).toMatchObject([{ title: "Revise o plano no Enarro" }]);
    const setup = { ...run, preparing: true as const, planStep: 3 };
    clientHost?.moved?.(request, "approval", "running", setup);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(0);

    const handoff = { ...setup, message: "Type your private code 123456 here" };
    clientHost?.moved?.(request, "running", "takeover", handoff);
    await vi.advanceTimersByTimeAsync(0);
    clientHost?.moved?.(request, "running", "takeover", handoff);
    await vi.advanceTimersByTimeAsync(0);
    expect(showNotice).toHaveBeenCalledTimes(3);
    expect([...notices.values()]).toMatchObject([
      {
        title: "Antes de gravar: passo 3 de 4",
        message: "Você está no controle. Confira a página e continue no Enarro.",
      },
    ]);
    expect(JSON.stringify(showNotice.mock.calls)).not.toMatch(/private|123456|requireInteraction/);
    clientHost?.moved?.(request, "takeover", "running", setup);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(0);
  });

  it("clears a late action notification when the person takes over and stays quiet on resume", async () => {
    const requestId = crypto.randomUUID();
    const request = { requestId, goal: draft.goal };
    const run = { ...(await plannedRun(requestId)), planStep: 1, message: "" };
    vi.useFakeTimers();
    const pending = Promise.withResolvers<undefined>();
    showNotice.mockImplementationOnce(async (id, options) => {
      await pending.promise;
      notices.set(id, options);
      return id;
    });
    clientHost?.moved?.(request, "running", "action", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(showNotice).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        title: "Gravando: passo 1 de 1",
        message:
          "Esse clique não está no plano. Confira a página e decida no Enarro se quer autorizar.",
      }),
    );
    clientHost?.moved?.(request, "action", "takeover", run);
    clientHost?.moved?.(request, "takeover", "running", run);
    pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(0);
    expect(showNotice).toHaveBeenCalledOnce();

    clientHost?.moved?.(request, "running", "takeover", {
      ...run,
      notice: { kind: "manual-step" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(1);
    expect([...notices.values()][0]?.message).toContain("É a sua vez");
  });

  it("opens the tab with a browser prompt and preserves password and export notices", async () => {
    const requestId = crypto.randomUUID();
    const request = { requestId, goal: draft.goal };
    const run = await plannedRun(requestId);
    vi.useFakeTimers();
    clientHost?.moved?.(request, "running", "takeover", {
      ...run,
      notice: { kind: "browser-dialog", tabId: 17 },
    });
    await vi.advanceTimersByTimeAsync(0);
    const id = `enarro-mcp:prompt:${requestId}`;
    expect(notices.get(id)?.message).toContain("aviso do navegador");
    clickNotice(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ tabId: 17 });
    expect(chrome.tabs.update).toHaveBeenCalledWith(17, { active: true });
    expect(chrome.windows.update).toHaveBeenCalledWith(9, { focused: true });
    clientHost?.moved?.(request, "running", "takeover", {
      ...run,
      notice: { kind: "password", site: "app.example.com" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(1);
    expect([...notices.values()][0]?.message).toContain("app.example.com");
    clientHost?.moved?.(request, "running", "complete", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(0);
    clientHost?.moved?.(request, "running", "complete", { ...run, passwordRecorded: true });
    await vi.advanceTimersByTimeAsync(0);
    expect([...notices.values()]).toMatchObject([{ title: "Confira se a senha aparece" }]);
    expect(chrome.windows.create).toHaveBeenCalledOnce();
  });

  it("opens one window over the person's work for a plan an AI app waits on", async () => {
    const requestId = crypto.randomUUID();
    const request = { requestId, goal: draft.goal };
    const run = { ...(await plannedRun(requestId)), consequentialSteps: [1] };
    const url = `chrome-extension://${sender.id}/request.html?id=${requestId}`;
    bridge.isUnattended.mockReturnValue(true);
    vi.useFakeTimers();
    clientHost?.moved?.(request, "planning", "approval", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.windows.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url, type: "popup", focused: true, left: 460, top: 140 }),
    );
    const id = `enarro-mcp:decide:${requestId}`;
    expect(notices.get(id)?.title).toBe("Revise o plano no Enarro");

    // A change made in the chat brings the plan back. The window doesn't open over the chat again.
    clientHost?.moved?.(request, "planning", "approval", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.windows.create).toHaveBeenCalledOnce();

    // The notice brings the open window back instead of opening another one.
    const open = vi.fn(() => Promise.resolve([{ windowId: 20 }]));
    vi.stubGlobal("chrome", { ...chrome, runtime: { ...chrome.runtime, getContexts: open } });
    clickNotice(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(chrome.windows.update).toHaveBeenCalledWith(20, { focused: true });
    expect(chrome.windows.create).toHaveBeenCalledOnce();
  });

  it("leaves a plan made in the chat there, without a second window", async () => {
    const requestId = crypto.randomUUID();
    const run = { ...(await plannedRun(requestId)), consequentialSteps: [1] };
    vi.useFakeTimers();
    clientHost?.moved?.({ requestId, goal: draft.goal }, "planning", "approval", run);
    await vi.advanceTimersByTimeAsync(0);
    expect(notices.size).toBe(1);
    expect(chrome.windows.create).not.toHaveBeenCalled();
  });

  it("plans as usual when the AI app sends no steps", async () => {
    const planned = z
      .object({ ok: z.literal(true), data: RunSchema })
      .parse(
        await send({ target: "agent", type: "plan", draft, mcpRequestId: crypto.randomUUID() }),
      ).data;
    await vi.waitFor(() => expect(planOwnKey).toHaveBeenCalledOnce());
    expect(planned.status).toBe("planning");
  });

  it.each([false, true])(
    "retries only status refresh after final notification, with permanent failure %s",
    async (permanent) => {
      vi.useFakeTimers();
      if (permanent) bridge.refreshRun.mockRejectedValue(new Error("Storage unavailable"));
      else bridge.refreshRun.mockRejectedValueOnce(new Error("Storage unavailable"));
      vi.mocked(getRecording).mockRejectedValueOnce(new Error("Notification read failed"));
      listener?.(
        { target: "ui", type: "recording-changed", id: crypto.randomUUID() },
        sender,
        vi.fn(),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(bridge.refreshRun).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(bridge.refreshRun).toHaveBeenCalledTimes(permanent ? 4 : 2);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(bridge.refreshRun).toHaveBeenCalledTimes(permanent ? 4 : 2);
      expect(planOwnKey).not.toHaveBeenCalled();
      expect(bridge.bindRun).not.toHaveBeenCalled();
    },
  );
});
