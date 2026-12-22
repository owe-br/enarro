import { type Language, type PageSnapshot, type Plan, type RunDraft } from "@enarro/shared";
import { VIDEO_TEMPLATES } from "@enarro/shared/templates";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunSchema, type AgentRequest, type AgentRun } from "../../shared/agent.ts";
import type { Recording, TargetTab } from "../../shared/protocol.ts";
import { createAgentService } from "./service.ts";
import { runGoal } from "./loop.ts";
import { ProviderError, type ChatMessage, type Provider, type Turn } from "@providerkit/core";
import { createModelProvider, ModelError, providerModelError } from "./model.ts";
import { getConnection, switchConnection } from "./connection.ts";
import { storedVoiceSecrets } from "../voice/connection.ts";
import { savedPasswords, savedPasswordSecrets, savePassword } from "./passwords.ts";
import {
  appendJournal,
  getRecording,
  recentTitles,
  recordingLanguage,
} from "../recording/store.ts";
import { createBrowserDriver, prepareBrowser, releaseBrowser } from "../browser/driver.ts";
import type * as DriverModule from "../browser/driver.ts";
import type * as ModelModule from "./model.ts";
import type * as SignInModule from "./sign-in.ts";
import { onSignInTokens } from "./sign-in.ts";
import { RUN_ACTIVE_MS, RUN_WALL_MS } from "./budget.ts";
import { RunError, SetupStop } from "./decision.ts";

vi.mock("./connection.ts", () => ({
  getConnection: vi.fn(() =>
    Promise.resolve({ provider: "openai", model: "test-model", apiKey: "test-key" }),
  ),
  switchConnection: vi.fn(() => Promise.resolve(true)),
  updateConnection: vi.fn(() => Promise.resolve(true)),
  connectionSettings: vi.fn(() => Promise.resolve(null)),
  savedSecrets: vi.fn(() => Promise.resolve(["test-key"])),
}));
vi.mock("../voice/connection.ts", () => ({ storedVoiceSecrets: vi.fn(() => Promise.resolve([])) }));
vi.mock("./passwords.ts", () => ({
  savedPasswords: vi.fn(() => Promise.resolve([])),
  savedPasswordSecrets: vi.fn(() => Promise.resolve([])),
  savedLogins: vi.fn(() => Promise.resolve([])),
  savePassword: vi.fn(() => Promise.resolve()),
  forgetPassword: vi.fn(() => Promise.resolve("https://example.com")),
}));
vi.mock("./model.ts", async (original) => ({
  ...(await original<typeof ModelModule>()),
  createModelProvider: vi.fn(),
}));
vi.mock("./loop.ts", () => ({ runGoal: vi.fn() }));
vi.mock("./sign-in.ts", async (original) => ({
  ...(await original<typeof SignInModule>()),
  onSignInTokens: vi.fn(),
}));
vi.mock("../browser/driver.ts", async (original) => ({
  // readPage stays real, so planning reads the page through the faked chrome.scripting.
  ...(await original<typeof DriverModule>()),
  prepareBrowser: vi.fn(() => Promise.resolve()),
  releaseBrowser: vi.fn(() => Promise.resolve()),
  createBrowserDriver: vi.fn((_id: string, _tab: number, signal: AbortSignal) => ({
    currentTabId: _tab,
    pausedTabs: () =>
      Promise.resolve({ windowId: 37, current: _tab, tabs: [{ tabId: _tab, opener: _tab }] }),
    pendingTab: undefined,
    signal,
    url: "https://example.com/",
    invalidateSnapshot: vi.fn(),
    interrupt: vi.fn(),
  })),
}));
vi.mock("../recording/store.ts", () => ({
  appendJournal: vi.fn(),
  getRecording: vi.fn(() => Promise.resolve(undefined)),
  recentTitles: vi.fn(() => Promise.resolve([])),
  recordingLanguage: vi.fn(() => Promise.resolve("en")),
  saveAgentRun: vi.fn(() => Promise.resolve()),
}));

const RUN_KEY = "enarro-agent-run";
const PLANNING_KEY = "enarro-agent-planning";
const WAITING_KEY = "enarro-agent-waiting";
const draft = {
  goal: "Show settings",
  instructions: "",
  allowedOrigins: ["https://example.com"],
  language: "en",
} as const;
const page: PageSnapshot = {
  kind: "snapshot",
  url: "https://example.com/",
  controls: [
    {
      ref: "12d095da-eefb-4cab-8e7a-fa7e6f3e071a",
      role: "button",
      name: "Settings",
      kind: "click",
      href: null,
    },
  ],
  truncated: false,
  text: "Home",
  textTruncated: false,
};
const usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 };
/** What the model hears once its plan or question is on the person's screen. */
const PLAN_SHOWN = "The user sees this plan now. Their reply comes next.";
const QUESTION_SHOWN = "The user sees this question now. Their answer comes next.";

/** The model proposes a plan through its submit_plan tool. */
function proposal(
  callId = "call-plan",
  plan: Plan = {
    title: "Settings tour",
    steps: ["Open settings"],
    sites: [],
  },
  message = "",
): Turn {
  return {
    message: {
      role: "assistant",
      content: message,
      toolCalls: [{ id: callId, name: "submit_plan", arguments: JSON.stringify(plan) }],
    },
    usage,
    finishReason: "tool_calls",
  };
}
/** The model asks the person something in plain text. */
function question(message: string): Turn {
  return {
    message: { role: "assistant", content: message },
    usage,
    finishReason: "stop",
  };
}
/** The recording agent finishes. */
function finishing(message: string): Turn {
  return {
    message: {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-done", name: "done", arguments: JSON.stringify({ message }) }],
    },
    usage,
    finishReason: "tool_calls",
  };
}
/** The model asks through its ask tool, with the answers it offers. */
function asking(callId: string, text: string, choices: string[]): Turn {
  return {
    message: {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: callId, name: "ask", arguments: JSON.stringify({ question: text, choices }) },
      ],
    },
    usage,
    finishReason: "tool_calls",
  };
}
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let session: Record<string, unknown>;
let device: Record<string, unknown>;
/** Model answers in order. With none left, the model proposes the default plan. */
let answers: (Turn | Promise<Turn>)[];
/** The history the model received on each call, copied when it was sent. */
let seen: ChatMessage[][];
type ModelTurn = (messages: ChatMessage[]) => Promise<Turn>;
const modelTurn = vi.fn<ModelTurn>();
/** A provider that streams each answer `turn` gives as one whole turn. */
function provider(turn: ModelTurn): Provider {
  return {
    id: "openai",
    model: "test-model",
    async *createStream(messages) {
      const { message, usage: reported, finishReason } = await turn(messages);
      const toolCalls = message.toolCalls?.map((call, index) => ({ index, ...call }));
      yield { type: "delta", content: message.content, ...(toolCalls ? { toolCalls } : {}) };
      yield { type: "finish", usage: reported, ...(finishReason ? { finishReason } : {}) };
    },
  };
}
/** Runs the loop the service built against a page that never changes. */
function drive(options: Parameters<typeof runGoal>[0]): Promise<string> {
  const current = { page, controlVersion: 0 };
  return options.decide.run(
    {
      observe: () => Promise.resolve(current),
      execute: (decision) => Promise.resolve({ id: decision.id, outcome: "ok" }),
      wait: () => Promise.resolve(),
      endSetup: (result) => Promise.reject(new SetupStop(result)),
      finish: (message) => Promise.resolve(message),
    },
    options.signal,
  );
}
const executeScript = vi.fn<(injection: unknown) => Promise<unknown>>();
/** The keepalive's extension call, which resets Chrome's idle timer for the worker. */
const getPlatformInfo = vi.fn(() => Promise.resolve({}));

function recording(id: string, language: Language = "en"): Recording {
  return {
    id,
    language,
    title: "Test video",
    source: "tab",
    owner: "offscreen",
    tabId: 1,
    status: "recording",
    startedAt: 1,
    updatedAt: 1,
    endedAt: null,
    durationMs: 0,
    bytes: 0,
    chunks: 0,
    mimeType: "video/webm",
    width: 800,
    height: 600,
    error: null,
  };
}
function host() {
  return {
    target: vi.fn<() => Promise<TargetTab | null>>(() =>
      Promise.resolve({ id: 1, title: "Test page", url: "https://example.com/" }),
    ),
    activeRecording: vi.fn<() => Promise<Recording | undefined>>().mockResolvedValue(undefined),
    startCapture: vi.fn<Parameters<typeof createAgentService>[0]["startCapture"]>(
      (id, _source, _target, _title, language) => Promise.resolve(recording(id, language)),
    ),
    setCapturePaused: vi.fn((_recording: Recording, paused: boolean) =>
      Promise.resolve({ at: Date.now(), elapsedMs: 2500, paused }),
    ),
    stopCapture: vi.fn((id: string) =>
      Promise.resolve({ ...recording(id), status: "complete" as const }),
    ),
    cancelCapture: vi.fn(() => Promise.resolve()),
    getSavedInstructions: vi.fn(() => Promise.resolve("")),
    assertMcpConsent: vi.fn<(requestId: string, runId: string) => Promise<void>>(() =>
      Promise.resolve(),
    ),
    notify: vi.fn(),
  };
}
type Service = ReturnType<typeof createAgentService>;
function planMessage(): Extract<AgentRequest, { type: "plan" }> {
  return {
    target: "agent",
    type: "plan",
    draft: { ...draft, allowedOrigins: [...draft.allowedOrigins] },
  };
}
async function status(service: Service): Promise<AgentRun> {
  return RunSchema.parse(await service.handle({ target: "agent", type: "status" }));
}
async function settled(service: Service, expected: AgentRun["status"]): Promise<AgentRun> {
  await vi.waitFor(async () => expect((await status(service)).status).toBe(expected));
  return status(service);
}
async function plan(service: Service): Promise<AgentRun> {
  const run = RunSchema.parse(await service.handle(planMessage()));
  await settled(service, "approval");
  return run;
}
function reply(service: Service, id: string, message: string): Promise<unknown> {
  return service.handle({ target: "agent", type: "reply", id, message });
}
/** A restarted worker only has what reached session storage. */
async function saved(expected: AgentRun["status"]): Promise<void> {
  await vi.waitFor(() => expect(session[RUN_KEY]).toMatchObject({ status: expected }));
}
function planningRequest(messages: ChatMessage[] | undefined): unknown {
  const request = messages?.[1];
  if (request?.role !== "user" || typeof request.content !== "string")
    throw new Error("No planning request");
  return JSON.parse(request.content);
}

beforeEach(() => {
  vi.clearAllMocks();
  session = {};
  device = {};
  answers = [];
  seen = [];
  modelTurn.mockReset();
  modelTurn.mockImplementation((messages) => {
    seen.push(structuredClone(messages));
    return Promise.resolve(answers.shift() ?? proposal());
  });
  vi.mocked(createModelProvider).mockImplementation(() => provider(modelTurn));
  executeScript.mockReset();
  executeScript.mockResolvedValue([{ frameId: 0, documentId: "document-1", result: page }]);
  vi.mocked(runGoal).mockResolvedValue("The settings are visible.");
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: () => Promise.resolve(structuredClone(device)),
        set: (patch: Record<string, unknown>) => {
          Object.assign(device, structuredClone(patch));
          return Promise.resolve();
        },
        remove: (key: string) => {
          Reflect.deleteProperty(device, key);
          return Promise.resolve();
        },
      },
      session: {
        // Copies in and out, like Chrome, so a later edit never reaches a saved value.
        get: () => Promise.resolve(structuredClone(session)),
        set: (patch: Record<string, unknown>) => {
          Object.assign(session, structuredClone(patch));
          return Promise.resolve();
        },
        remove: (key: string) => {
          Reflect.deleteProperty(session, key);
          return Promise.resolve();
        },
      },
    },
    tabs: { get: (id: number) => Promise.resolve({ id, windowId: 37 }) },
    permissions: { contains: () => Promise.resolve(true) },
    scripting: { executeScript },
    runtime: { getPlatformInfo },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("agent coordination", () => {
  it("reserves a planning run before another panel can start one", async () => {
    const service = createAgentService(host());
    const results = await Promise.allSettled([
      service.handle(planMessage()),
      service.handle(planMessage()),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    await settled(service, "approval");
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(session)).not.toContain("test-key");
    const run = await status(service);
    await service.handle({ target: "agent", type: "stop", id: run.id });
  });
  it("plans a picked kind of video by its rules and records what they need", async () => {
    const service = createAgentService(host());
    await service.handle({ ...planMessage(), template: "google-oauth" });
    const run = await settled(service, "approval");
    expect(run).toMatchObject({ template: "google-oauth", capture: "display" });
    const rules = JSON.stringify(VIDEO_TEMPLATES["google-oauth"].rules).slice(1, -1);
    expect(JSON.stringify(planningRequest(seen[0]))).toContain(rules);
    // The rules belong to the kind of video, so the saved request keeps only the person's words.
    expect(run.draft.instructions).toBe(draft.instructions);
  });
  it("names the plan apart from the latest videos and tells the planner their titles", async () => {
    vi.mocked(recentTitles).mockResolvedValue(["Settings tour"]);
    const service = createAgentService(host());
    await service.handle(planMessage());
    await settled(service, "approval");
    expect(JSON.stringify(seen[0])).toContain(String.raw`\"recentTitles\":[\"Settings tour\"]`);
    const run = await status(service);
    expect(run.title).toBe("Settings tour (2)");
    expect(run.chat.at(-1)).toMatchObject({ role: "plan", title: "Settings tour (2)" });
    await service.handle({ target: "agent", type: "stop", id: run.id });
    vi.mocked(recentTitles).mockResolvedValue([]);
  });

  it.each(["tab", "display"] as const)(
    "passes the planned language and title to %s capture after the caller changes language",
    async (source) => {
      const target = host();
      if (source === "display") target.startCapture.mockResolvedValueOnce(null);
      const service = createAgentService(target);
      const input: RunDraft = {
        ...draft,
        language: "pt-BR",
        allowedOrigins: [...draft.allowedOrigins],
      };
      const run = RunSchema.parse(
        await service.handle({ target: "agent", type: "plan", draft: input }),
      );
      input.language = "es";
      await settled(service, "approval");
      expect(seen[0]?.[0]?.role).toBe("system");
      expect(seen[0]?.[0]?.content).toContain("Write every message in pt-BR");
      await service.handle({ target: "agent", type: "start", id: run.id, source });
      // The approved plan's title names the recording.
      await vi.waitFor(() =>
        expect(target.startCapture).toHaveBeenCalledWith(
          run.id,
          source,
          expect.objectContaining({ id: 1 }),
          "Settings tour",
          "pt-BR",
          // What the plan opens besides this tab: nothing here.
          undefined,
          false,
        ),
      );
      if (source === "display") {
        expect(await service.canStartCapture(run.id)).toBe(true);
        await service.recordingChanged({
          ...recording(run.id, "pt-BR"),
          source: "display",
          owner: "display",
        });
      }
      await settled(service, "complete");
      expect(vi.mocked(runGoal).mock.calls[0]?.[0].draft.language).toBe("pt-BR");
    },
  );

  it("rejects a different recording language without retagging or stopping that capture", async () => {
    const target = host();
    const existing = recording(crypto.randomUUID(), "es");
    target.activeRecording.mockResolvedValueOnce(existing);
    vi.mocked(recordingLanguage).mockResolvedValueOnce("es");
    const service = createAgentService(target);
    const run = await plan(service);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    // Nothing was recorded for this run, so its plan waits again with the reason.
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "agent-wrong-recording",
        recordingId: null,
      }),
    );
    expect(target.startCapture).not.toHaveBeenCalled();
    expect(target.stopCapture).not.toHaveBeenCalled();
    expect(runGoal).not.toHaveBeenCalled();
    expect(getRecording).not.toHaveBeenCalled();
  });

  it("starts on another tab of an allowed site and moves the run to that tab", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await plan(service);
    expect(run.tabId).toBe(1);
    // The person clicked Enarro in a second tab, on the same site as the plan.
    target.target.mockResolvedValue({
      id: 2,
      title: "Billing",
      url: "https://example.com/settings/billing",
    });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await settled(service, "complete");
    expect(target.startCapture).toHaveBeenCalledWith(
      run.id,
      "tab",
      expect.objectContaining({ id: 2 }),
      "Settings tour",
      "en",
      // What the plan opens besides this tab: nothing here.
      undefined,
      false,
    );
    expect(prepareBrowser).toHaveBeenCalledWith(run.id, 2, ["https://example.com"]);
    // The agent drives the tab that started it, not the one the plan was made in.
    expect(createBrowserDriver).toHaveBeenCalledWith(
      run.id,
      2,
      expect.any(AbortSignal),
      false,
      undefined,
      false,
      undefined,
    );
    expect((await status(service)).tabId).toBe(2);
  });

  it.each([
    ["a tab on another site", { id: 1, title: "Other", url: "https://example.org/" }],
    ["no recordable tab", null],
  ] as const)("keeps the plan waiting when the start comes from %s", async (_name, tab) => {
    const target = host();
    const service = createAgentService(target);
    const run = await plan(service);
    target.target.mockResolvedValue(tab);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "browser-tab-site",
        recordingId: null,
        tabId: 1,
      }),
    );
    expect(target.startCapture).not.toHaveBeenCalled();
    expect(prepareBrowser).not.toHaveBeenCalled();
    expect(runGoal).not.toHaveBeenCalled();
  });

  it("still joins only the tab of a recording that is already running", async () => {
    const target = host();
    // Recording tab 1; the person starts the plan from a second tab of the same site.
    target.activeRecording.mockResolvedValueOnce(recording(crypto.randomUUID()));
    const service = createAgentService(target);
    const run = await plan(service);
    target.target.mockResolvedValue({ id: 2, title: "Billing", url: "https://example.com/b" });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "agent-wrong-recording",
        tabId: 1,
      }),
    );
    expect(runGoal).not.toHaveBeenCalled();
  });

  it("joins a running recording on the adopted tab and drives that tab, not the plan's", async () => {
    const target = host();
    target.activeRecording.mockResolvedValueOnce({ ...recording(crypto.randomUUID()), tabId: 2 });
    const service = createAgentService(target);
    const run = await plan(service);
    target.target.mockResolvedValue({ id: 2, title: "Billing", url: "https://example.com/b" });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await settled(service, "complete");
    expect(createBrowserDriver).toHaveBeenCalledWith(
      run.id,
      2,
      expect.any(AbortSignal),
      false,
      undefined,
      false,
      undefined,
    );
    expect((await status(service)).tabId).toBe(2);
  });

  it("keeps the tab it tried when the camera fails to start, so the plan waits there", async () => {
    const target = host();
    target.startCapture.mockRejectedValueOnce(new Error("capture-start-failed"));
    const service = createAgentService(target);
    const run = await plan(service);
    target.target.mockResolvedValue({ id: 2, title: "Billing", url: "https://example.com/b" });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "capture-start-failed",
        recordingId: null,
      }),
    );
    // The plan was about its sites, so Go to the tab it tried is as good as the tab it was made in.
    expect((await status(service)).tabId).toBe(2);
  });

  it("cleans a late capture after stop and never starts the agent on it", async () => {
    const target = host();
    let complete: ((value: Recording) => void) | undefined;
    target.startCapture.mockImplementationOnce(
      () =>
        new Promise<Recording>((resolve) => {
          complete = resolve;
        }),
    );
    const service = createAgentService(target);
    const run = await plan(service);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(() => expect(target.startCapture).toHaveBeenCalledOnce());
    await service.handle({ target: "agent", type: "stop", id: run.id });
    expect((await status(service)).status).toBe("stopped");
    if (!complete) throw new Error("No pending test capture");
    complete(recording(run.id));
    await vi.waitFor(() => expect(target.stopCapture).toHaveBeenCalledWith(run.id));
    expect(runGoal).not.toHaveBeenCalled();
    expect(releaseBrowser).toHaveBeenCalledWith(run.id);
  });
  it("requires the exact pending action and finalizes capture after completion", async () => {
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.approve(
        { kind: "click", ref: crypto.randomUUID() },
        "Open settings",
        "https://example.com/",
      );
      return "The settings are visible.";
    });
    const target = host();
    const service = createAgentService(target);
    const run = await plan(service);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await settled(service, "action");
    await expect(
      service.handle({
        target: "agent",
        type: "approve-action",
        id: run.id,
        actionId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("agent-action-expired");
    const pending = (await status(service)).pending;
    if (!pending) throw new Error("No pending test action");
    await service.handle({
      target: "agent",
      type: "approve-action",
      id: run.id,
      actionId: pending.id,
    });
    await settled(service, "complete");
    await vi.waitFor(() => expect(target.stopCapture).toHaveBeenCalledWith(run.id));
  });
  it("invalidates a pending display capture when the run stops", async () => {
    const target = host();
    target.startCapture.mockResolvedValueOnce(null);
    const service = createAgentService(target);
    const run = await plan(service);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "display" });
    await vi.waitFor(() => expect(target.startCapture).toHaveBeenCalledOnce());
    expect(await service.canStartCapture(run.id)).toBe(true);
    await service.handle({ target: "agent", type: "stop", id: run.id });
    expect(await service.canStartCapture(run.id)).toBe(false);
    expect(target.cancelCapture).toHaveBeenCalledWith(run.id);
    await service.recordingChanged(recording(run.id));
    expect(runGoal).not.toHaveBeenCalled();
  });
  it.each(["picks a screen", "leaves the picker open"] as const)(
    "pauses the work clock but not the wall clock when the person %s",
    async (picker) => {
      const target = host();
      target.startCapture.mockResolvedValueOnce(null);
      const service = createAgentService(target);
      const run = await plan(service);
      vi.useFakeTimers();
      await service.handle({ target: "agent", type: "start", id: run.id, source: "display" });
      await vi.advanceTimersByTimeAsync(RUN_ACTIVE_MS + 1);
      expect(await status(service)).toMatchObject({ status: "starting", error: null });
      expect(runGoal).not.toHaveBeenCalled();
      if (picker === "picks a screen") {
        await service.recordingChanged({
          ...recording(run.id),
          source: "display",
          owner: "display",
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(runGoal).toHaveBeenCalledOnce();
        expect(await status(service)).toMatchObject({ status: "complete" });
      } else {
        await vi.advanceTimersByTimeAsync(RUN_WALL_MS - RUN_ACTIVE_MS - 1);
        expect(await status(service)).toMatchObject({
          status: "failed",
          error: "agent-time-limit",
          expiredBudget: "total",
          deadlineAt: Date.now(),
          errorDetail: "60 minutes in all.",
        });
      }
    },
  );
  it.each([
    [
      new Error("The browser lost its reply for test-key"),
      "agent-failed",
      "The browser lost its reply for [redacted]",
    ],
    [new RunError("agent-recording-ended"), "agent-recording-ended", "agent-recording-ended"],
    [null, "agent-failed", "No error message was available."],
  ] as const)("keeps a detail for a failed run (%s)", async (cause, code, detail) => {
    const service = createAgentService(host());
    const run = await plan(service);
    vi.mocked(runGoal).mockRejectedValueOnce(cause);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    expect(await settled(service, "failed")).toMatchObject({ error: code, errorDetail: detail });
  });
  it("releases the runtime even when the first recorder stop fails", async () => {
    const target = host();
    target.stopCapture.mockRejectedValueOnce(new Error("storage-read-failed"));
    const service = createAgentService(target);
    const run = await plan(service);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(() => expect(target.stopCapture).toHaveBeenCalledTimes(2));
    expect((await status(service)).status).toBe("complete");
    const next = await plan(service);
    await service.handle({ target: "agent", type: "stop", id: next.id });
  });
  it("starts an approved plan once when two panels press start", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await plan(service);
    const start: AgentRequest = { target: "agent", type: "start", id: run.id, source: "tab" };
    const results = await Promise.allSettled([service.handle(start), service.handle(start)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results).toContainEqual({ status: "rejected", reason: new Error("agent-not-ready") });
    await settled(service, "complete");
    expect(target.startCapture).toHaveBeenCalledOnce();
    expect(runGoal).toHaveBeenCalledOnce();
  });
  it("switches only between calls and carries the plan without the old provider's private data", async () => {
    const pending = deferred<Turn>();
    const original = vi.fn<ModelTurn>().mockReturnValue(pending.promise);
    const next = vi.fn<ModelTurn>().mockResolvedValue(proposal());
    vi.mocked(createModelProvider)
      .mockReturnValueOnce(provider(original))
      .mockReturnValueOnce(provider(next));
    const service = createAgentService(host());
    const run = RunSchema.parse(await service.handle(planMessage()));
    await vi.waitFor(() => expect(original).toHaveBeenCalledOnce());
    const change = { target: "agent", type: "switch-connection", provider: "groq" } as const;
    await expect(service.handle(change)).rejects.toThrow("agent-not-ready");
    await expect(service.handle({ ...change, runId: crypto.randomUUID() })).rejects.toThrow(
      "agent-not-ready",
    );
    expect(switchConnection).not.toHaveBeenCalled();
    await service.handle({ ...change, runId: run.id });
    expect(switchConnection).toHaveBeenCalledOnce();
    vi.mocked(getConnection).mockResolvedValueOnce({
      provider: "groq",
      model: "next",
      apiKey: "second-key",
    });
    expect(next).not.toHaveBeenCalled();
    expect(createModelProvider).toHaveBeenCalledOnce();
    const ask = asking("original-call", "Which view?", ["Home", "Settings"]);
    const call = ask.message.toolCalls?.[0];
    if (call) call.thoughtSignature = "private-signature";
    pending.resolve(ask);
    await settled(service, "question");
    await reply(service, run.id, "Settings");
    const result = await settled(service, "approval");
    expect(result).toMatchObject({ id: run.id, turns: 2, inputTokens: 20, outputTokens: 10 });
    expect(original).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
    expect(createModelProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: "groq", model: "next" }),
    );
    const history = JSON.stringify(next.mock.calls[0]);
    expect(history).toContain("original-call");
    expect(history).toContain("Settings");
    expect(history).not.toContain("private-signature");
  });

  it("picks the latest model and effort on the next turn of the same recording", async () => {
    const service = createAgentService(host());
    const run = await plan(service);
    vi.mocked(runGoal).mockImplementationOnce(drive);
    const pending = deferred<Turn>();
    answers.push(pending.promise, finishing("Done"));
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(() => expect(modelTurn).toHaveBeenCalledTimes(2));
    await service.handle({
      target: "agent",
      type: "choose-model",
      provider: "openai",
      model: "next",
    });
    await service.handle({
      target: "agent",
      type: "choose-effort",
      provider: "openai",
      effort: "high",
    });
    expect(createModelProvider).toHaveBeenCalledOnce();
    const selected = {
      provider: "openai",
      model: "next",
      apiKey: "test-key",
      effort: "high",
    } as const;
    vi.mocked(getConnection).mockResolvedValueOnce(selected);
    pending.resolve({
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "first", name: "wait", arguments: '{"seconds":1}' }],
      },
      usage,
      finishReason: "tool_calls",
    });
    expect(await settled(service, "complete")).toMatchObject({ id: run.id, turns: 3 });
    expect(createModelProvider).toHaveBeenCalledTimes(2);
    expect(createModelProvider).toHaveBeenLastCalledWith(selected);
    expect(modelTurn).toHaveBeenCalledTimes(3);
    expect(runGoal).toHaveBeenCalledOnce();
  });

  it("checks provider access again before sending page data", async () => {
    let providerGranted = true;
    const contains = vi.fn<
      (request: Parameters<typeof chrome.permissions.contains>[0]) => Promise<boolean>
    >((request) =>
      Promise.resolve(
        providerGranted || !request.origins?.some((origin) => origin.includes("api.openai.com")),
      ),
    );
    vi.stubGlobal("chrome", { ...chrome, permissions: { contains } });
    vi.mocked(runGoal).mockImplementationOnce(drive);
    // Planning may use the provider; the recording turn must not after access is removed.
    const nativeTurn = vi
      .fn<ModelTurn>()
      .mockResolvedValueOnce(proposal())
      .mockRejectedValue(new Error("Unexpected model request"));
    vi.mocked(createModelProvider).mockReturnValueOnce(provider(nativeTurn));
    const target = host();
    const service = createAgentService(target);
    const run = await plan(service);
    providerGranted = false;
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "failed",
        error: "browser-permission",
      }),
    );
    expect(nativeTurn).toHaveBeenCalledOnce();
  });
  it.each(["connection", "target", "instructions"] as const)(
    "cancels MCP setup during the async %s read before inference",
    async (boundary) => {
      const target = host();
      let release: (() => void) | undefined;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = vi.fn();
      if (boundary === "connection")
        vi.mocked(getConnection).mockImplementationOnce(async () => {
          entered();
          await pending;
          return { provider: "openai", model: "test-model", apiKey: "test-key" };
        });
      if (boundary === "target")
        target.target.mockImplementationOnce(async () => {
          entered();
          await pending;
          return { id: 1, title: "Test page", url: "https://example.com/" };
        });
      if (boundary === "instructions")
        target.getSavedInstructions.mockImplementationOnce(async () => {
          entered();
          await pending;
          return "Saved instructions";
        });
      const service = createAgentService(target);
      const requestId = crypto.randomUUID();
      const planning = expect(
        service.handle({
          target: "agent",
          type: "plan",
          draft: { ...draft, allowedOrigins: [...draft.allowedOrigins] },
          mcpRequestId: requestId,
        }),
      ).rejects.toThrow("agent-stopped");
      await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
      await service.cancelMcpPlan(requestId);
      expect((await status(service)).status).toBe("stopped");
      if (!release) throw new Error("No pending setup read");
      release();
      await planning;
      expect(createModelProvider).not.toHaveBeenCalled();
      expect(modelTurn).not.toHaveBeenCalled();
      expect(executeScript).not.toHaveBeenCalled();
      expect((await status(service)).status).toBe("stopped");
    },
  );

  it("releases cancelled setup while its old storage read is still pending", async () => {
    const target = host();
    let release: ((text: string) => void) | undefined;
    target.getSavedInstructions.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const service = createAgentService(target);
    const requestId = crypto.randomUUID();
    const cancelled = expect(
      service.handle({
        target: "agent",
        type: "plan",
        draft: { ...draft, allowedOrigins: [...draft.allowedOrigins] },
        mcpRequestId: requestId,
      }),
    ).rejects.toThrow("agent-stopped");
    await vi.waitFor(() => expect(release).toBeDefined());
    await service.cancelMcpPlan(requestId);
    const next = await plan(service);
    if (!release) throw new Error("No cancelled storage read");
    release("Old saved instructions");
    await cancelled;
    expect(await status(service)).toMatchObject({ id: next.id, status: "approval" });
    expect(createModelProvider).toHaveBeenCalledOnce();
    await service.handle({ target: "agent", type: "stop", id: next.id });
  });

  it("checks live MCP consent after provider permission resolves and before model invocation", async () => {
    const target = host();
    let consent = true;
    target.assertMcpConsent.mockImplementation(() => {
      if (!consent) return Promise.reject(new Error("mcp-request-used"));
      return Promise.resolve();
    });
    const contains = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
    let release: ((granted: boolean) => void) | undefined;
    contains.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal("chrome", { ...chrome, permissions: { contains } });
    const nativeTurn = vi.fn<ModelTurn>().mockRejectedValue(new Error("Unexpected inference"));
    vi.mocked(createModelProvider).mockReturnValueOnce(provider(nativeTurn));
    const service = createAgentService(target);
    const run = RunSchema.parse(
      await service.handle({
        target: "agent",
        type: "plan",
        draft: { ...draft, allowedOrigins: [...draft.allowedOrigins] },
        mcpRequestId: crypto.randomUUID(),
      }),
    );
    await vi.waitFor(() => expect(release).toBeDefined());
    consent = false;
    if (!release) throw new Error("No pending permission check");
    release(true);
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        id: run.id,
        status: "failed",
        error: "mcp-request-used",
      }),
    );
    expect(nativeTurn).not.toHaveBeenCalled();
    expect(target.assertMcpConsent).toHaveBeenCalledTimes(3);
  });

  it("rejects MCP capture reuse at the live recorder boundary", async () => {
    const target = host();
    const existing = recording(crypto.randomUUID());
    target.activeRecording.mockResolvedValue(existing);
    const service = createAgentService(target);
    const run = RunSchema.parse(
      await service.handle({
        target: "agent",
        type: "plan",
        draft: { ...draft, allowedOrigins: [...draft.allowedOrigins] },
        mcpRequestId: crypto.randomUUID(),
      }),
    );
    await settled(service, "approval");
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "agent-mcp-recording-active",
      }),
    );
    expect(target.startCapture).not.toHaveBeenCalled();
    expect(target.stopCapture).not.toHaveBeenCalledWith(existing.id);
    expect(runGoal).not.toHaveBeenCalled();
  });

  it("marks a surviving run interrupted after restart without replaying or calling a model", async () => {
    const original = createAgentService(host());
    const run = await plan(original);
    session[RUN_KEY] = { ...(await status(original)), status: "running" };
    vi.mocked(createModelProvider).mockClear();
    vi.mocked(runGoal).mockClear();
    const restarted = createAgentService(host());
    expect(await status(restarted)).toMatchObject({ status: "failed", error: "agent-interrupted" });
    expect(createModelProvider).not.toHaveBeenCalled();
    expect(runGoal).not.toHaveBeenCalled();
    await original.handle({ target: "agent", type: "stop", id: run.id });
  });

  it("saves the video of a run a restart interrupted instead of leaving it recording", async () => {
    const original = createAgentService(host());
    const run = await plan(original);
    session[RUN_KEY] = { ...(await status(original)), status: "running", recordingId: run.id };
    const target = host();
    const restarted = createAgentService(target);
    expect(await status(restarted)).toMatchObject({ status: "failed", error: "agent-interrupted" });
    // The recorder lives outside the worker and keeps going until something stops it.
    expect(target.stopCapture).toHaveBeenCalledWith(run.id);
    expect(runGoal).not.toHaveBeenCalled();
    await original.handle({ target: "agent", type: "stop", id: run.id });
  });
});

describe("run log and plan progress", () => {
  const teamPlan = {
    title: "Team tour",
    steps: ["Open settings", "Open the team page"],
    sites: [],
  };
  /** The run's journal entries, as the store received them. */
  function logged(): unknown[] {
    return vi.mocked(appendJournal).mock.calls.map(([entry]) => entry);
  }
  afterEach(() => {
    vi.mocked(getRecording).mockImplementation(() => Promise.resolve(undefined));
  });
  async function recordingRun(service: Service): Promise<AgentRun> {
    answers.push(proposal("call-plan", teamPlan));
    const run = await plan(service);
    vi.mocked(getRecording).mockImplementation((id) => Promise.resolve(recording(id)));
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    return run;
  }

  it("publishes only steps of the approved plan and tags each logged step with it", async () => {
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.progress?.(2);
      await options.step("click", "Team", () => Promise.resolve());
      await options.progress?.(3);
      await options.approve(
        { kind: "click", ref: crypto.randomUUID() },
        "Invite",
        "https://example.com/",
      );
      return "The team page is open.";
    });
    const target = host();
    const service = createAgentService(target);
    const run = await recordingRun(service);
    expect(await settled(service, "action")).toMatchObject({ planStep: 2 });
    expect(logged()).toEqual([expect.objectContaining({ kind: "click", planStep: 2 })]);
    expect(target.notify).toHaveBeenCalled();
    const pending = (await status(service)).pending;
    if (!pending) throw new Error("No pending test action");
    await service.handle({
      target: "agent",
      type: "approve-action",
      id: run.id,
      actionId: pending.id,
    });
    await settled(service, "complete");
  });

  it("hides a voice key saved while the run is active, once, from then on", async () => {
    const seen: { before: string[]; after: string[] } = { before: [], after: [] };
    const service = createAgentService(host());
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      seen.before = [...options.secrets];
      vi.mocked(storedVoiceSecrets).mockResolvedValue(["voice-key-9"]);
      await service.refreshSecrets();
      await service.refreshSecrets();
      // The loop holds this very list, so it scrubs with the new key from its next word.
      seen.after = [...options.secrets];
      return "The team page is open.";
    });
    await recordingRun(service);
    await settled(service, "complete");
    vi.mocked(storedVoiceSecrets).mockResolvedValue([]);

    expect(seen.before).not.toContain("voice-key-9");
    expect(seen.after.filter((secret) => secret === "voice-key-9")).toHaveLength(1);
    // With no run there is nothing to add to.
    await expect(service.refreshSecrets()).resolves.toBeUndefined();
  });

  it.each([false, true])(
    "preserves an acknowledged help pause across a restart without a second capture (unresolved press: %s)",
    async (press) => {
      vi.mocked(runGoal).mockImplementationOnce(async (options) => {
        await options.progress?.(1);
        options.pressedTargets?.add("a".repeat(64));
        await options.handoff(
          "Check the test message",
          press
            ? {
                kind: "agent-help",
                blocker: "outcome-unknown",
                pressIssue: "covered",
              }
            : {
                kind: "agent-help",
                blocker: "control-unavailable",
              },
        );
        return "Done";
      });
      const initial = createAgentService(host());
      const { id } = await recordingRun(initial);
      const paused = await settled(initial, "takeover");
      const target = host();
      target.activeRecording.mockResolvedValue({ ...recording(id), startedAt: Date.now() });
      const next = createAgentService(target);
      expect(await status(next)).toMatchObject({
        id,
        status: "takeover",
        handoffId: paused.handoffId,
      });
      expect(target.stopCapture).not.toHaveBeenCalled();
      expect(runGoal).toHaveBeenCalledTimes(1);
      vi.mocked(runGoal).mockImplementationOnce(async (options) => {
        expect(options.protectedSteps?.()?.has(1)).toBe(true);
        expect(options.pressedTargets?.has("a".repeat(64))).toBe(true);
        expect(options.takeControlNote?.()).toContain("Do not repeat");
        await options.progress?.(2);
        return "Verified";
      });
      const resume = { target: "agent", type: "resume", id, handoffId: paused.handoffId } as const;
      if (press) {
        expect((await status(next)).notice?.confirmOnly).toBe(true);
        await expect(next.handle(resume)).rejects.toThrow("agent-not-ready");
        expect(target.setCapturePaused).not.toHaveBeenCalled();
        expect(runGoal).toHaveBeenCalledOnce();
      }
      await next.handle({ ...resume, manualDone: press || undefined });
      expect((await settled(next, "complete")).planStep).toBe(2);
      expect(target.startCapture).not.toHaveBeenCalled();
      expect(target.setCapturePaused.mock.calls.map(([, pause]) => pause)).toEqual([false]);
      expect(logged()[0]).toMatchObject({ kind: "handoff", paused: true, outcome: "ok" });
      await initial.handle({ target: "agent", type: "stop", id });
    },
  );

  it("pauses on an agent blocker and keeps later actions on the video clock", async () => {
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.progress?.(1);
      await options.handoff("Sign in, then give control back.");
      await options.step("click", "Team", () => Promise.resolve());
      return "Signed in.";
    });
    const target = host();
    const service = createAgentService(target);
    const run = await recordingRun(service);
    const paused = await settled(service, "takeover");
    expect(paused.videoClock).toMatchObject({ paused: true, elapsedMs: 2500 });
    const resume = { target: "agent", type: "resume", id: run.id } as const;
    await expect(service.handle({ ...resume, handoffId: crypto.randomUUID() })).rejects.toThrow(
      "agent-not-ready",
    );
    expect(target.setCapturePaused).toHaveBeenCalledOnce();
    const afterWait = Date.now() + 600_000;
    vi.spyOn(Date, "now").mockReturnValue(afterWait);
    try {
      await service.handle({ ...resume, handoffId: paused.handoffId });
      await settled(service, "complete");
    } finally {
      vi.restoreAllMocks();
    }
    expect(target.setCapturePaused.mock.calls.map(([, paused]) => paused)).toEqual([true, false]);
    expect(logged()).toEqual([
      expect.objectContaining({
        kind: "handoff",
        startedBy: "agent",
        paused: true,
        label: "Sign in, then give control back.",
        outcome: "ok",
        atMs: 2500,
        planStep: 1,
      }),
      expect.objectContaining({ kind: "click", atMs: 2500 }),
    ]);
    expect(vi.mocked(appendJournal).mock.calls[0]?.[0].durationMs).toBeGreaterThanOrEqual(600_000);
  });

  it("keeps recording during manual steps and requests for approval", async () => {
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.handoff("", { kind: "manual-step" });
      await options.handoff("Not in the plan.", { kind: "agent-help", blocker: "approval" });
      return "Done";
    });
    const target = host();
    const service = createAgentService(target);
    const { id } = await recordingRun(service);
    const manual = await settled(service, "takeover");
    await service.handle({
      target: "agent",
      type: "resume",
      id,
      manualDone: true,
      handoffId: manual.handoffId,
    });
    const approval = await settled(service, "takeover");
    await service.handle({ target: "agent", type: "resume", id, handoffId: approval.handoffId });
    await settled(service, "complete");
    expect(target.setCapturePaused).not.toHaveBeenCalled();
  });

  it("logs the person's takeover, then the click they declined by taking over", async () => {
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      const askedAt = Date.now();
      const answer = await options.approve(
        { kind: "click", ref: crypto.randomUUID() },
        "Invite",
        "https://example.com/",
      );
      if (!answer.approved) await options.declined("click", "Invite", askedAt, answer.note);
      return "The person invited the teammate.";
    });
    const target = host();
    const service = createAgentService(target);
    const run = await recordingRun(service);
    await settled(service, "action");
    await service.handle({ target: "agent", type: "takeover", id: run.id });
    await settled(service, "takeover");
    await service.handle({ target: "agent", type: "resume", id: run.id });
    await settled(service, "complete");
    expect(target.setCapturePaused).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({ kind: "handoff", startedBy: "person", label: "", outcome: "ok" }),
      expect.objectContaining({ kind: "click", label: "Invite", outcome: "declined" }),
    ]);
  });

  it("skips an action with the person's note, logs it and keeps control with the agent", async () => {
    const given: unknown[] = [];
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      const askedAt = Date.now();
      const answer = await options.approve(
        { kind: "click", ref: crypto.randomUUID() },
        "Invite",
        "https://example.com/",
      );
      given.push(answer);
      if (!answer.approved) await options.declined("click", "Invite", askedAt, answer.note);
      return "Opened Members instead.";
    });
    const service = createAgentService(host());
    const run = await recordingRun(service);
    await settled(service, "action");
    const pending = (await status(service)).pending;
    if (!pending) throw new Error("No pending test action");
    await expect(
      service.handle({
        target: "agent",
        type: "decline-action",
        id: run.id,
        actionId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("agent-action-expired");
    await service.handle({
      target: "agent",
      type: "decline-action",
      id: run.id,
      actionId: pending.id,
      note: "Open Members first",
    });
    await settled(service, "complete");
    expect(given).toEqual([{ approved: false, note: "Open Members first" }]);
    // No takeover: the agent kept control, so the skip is the only logged step.
    expect(logged()).toEqual([
      expect.objectContaining({
        kind: "click",
        label: "Invite",
        outcome: "declined",
        note: "Open Members first",
      }),
    ]);
  });

  it("still logs a takeover that ends with Stop", async () => {
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.approve(
        { kind: "click", ref: crypto.randomUUID() },
        "Invite",
        "https://example.com/",
      );
      return "Unreachable";
    });
    const target = host();
    const service = createAgentService(target);
    const run = await recordingRun(service);
    await settled(service, "action");
    await service.handle({ target: "agent", type: "takeover", id: run.id });
    await service.handle({ target: "agent", type: "stop", id: run.id });
    expect((await status(service)).status).toBe("stopped");
    expect(logged()).toEqual([
      expect.objectContaining({ kind: "handoff", startedBy: "person", outcome: "ok" }),
    ]);
    expect(target.stopCapture).toHaveBeenCalledWith(run.id);
  });

  it("says what the agent does now: choosing while it reads, then the action it was allowed", async () => {
    const now: unknown[] = [];
    const target = host();
    const service = createAgentService(target);
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.step("inspect", "observe", () => Promise.resolve());
      now.push((await status(service)).activity);
      await options.approve(
        { kind: "click", ref: crypto.randomUUID() },
        "Invite",
        "https://example.com/team",
      );
      now.push((await status(service)).activity);
      return "The invite form is open.";
    });
    const run = await recordingRun(service);
    await settled(service, "action");
    const pending = (await status(service)).pending;
    if (!pending) throw new Error("No pending test action");
    await service.handle({
      target: "agent",
      type: "approve-action",
      id: run.id,
      actionId: pending.id,
    });
    await settled(service, "complete");
    expect(now).toEqual([
      expect.objectContaining({ kind: "model", label: "" }),
      expect.objectContaining({ kind: "click", label: "Invite", url: "https://example.com/team" }),
    ]);
  });
});

describe("setup steps", () => {
  const signInPlan = {
    title: "Review tour",
    setup: ["Sign in to the app", "Sign in to Instagram"],
    steps: ["Open settings", "Connect Instagram"],
    sites: ["docs.example.com"],
  };
  afterEach(() => {
    vi.mocked(getRecording).mockImplementation(() => Promise.resolve(undefined));
  });
  async function setupRun(service: Service): Promise<AgentRun> {
    answers.push(proposal("call-plan", signInPlan));
    const run = await plan(service);
    vi.mocked(getRecording).mockImplementation((id) => Promise.resolve(recording(id)));
    return run;
  }

  it.each([true, false])(
    "passes the site-tab opt-in only for a reviewed plan (reviewed: %s)",
    async (reviewed) => {
      const service = createAgentService(host());
      answers.push(proposal("call-plan", { ...signInPlan, opens: "tab" }));
      const { id } = await plan(service);
      await service.handle({
        target: "agent",
        type: "start",
        source: "tab",
        id,
        followSiteTabs: true,
        reviewedAt: reviewed ? (await status(service)).updatedAt : undefined,
      });
      await settled(service, "complete");
      expect(createBrowserDriver).toHaveBeenCalledWith(
        id,
        1,
        expect.any(AbortSignal),
        true,
        undefined,
        reviewed,
        undefined,
      );
    },
  );

  it("catches lost navigation access before opening the run window or starting setup", async () => {
    const service = createAgentService(host());
    answers.push(proposal("call-plan", { ...signInPlan, opens: "tab" }));
    const { id } = await plan(service);
    vi.stubGlobal("chrome", {
      ...chrome,
      permissions: {
        contains: ({ permissions }: chrome.permissions.Permissions) =>
          Promise.resolve(!permissions?.includes("webNavigation")),
      },
    });
    await service.handle({
      target: "agent",
      type: "start",
      source: "tab",
      id,
      followSiteTabs: true,
      reviewedAt: (await status(service)).updatedAt,
    });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "browser-permission",
        recordingId: null,
      }),
    );
    expect(prepareBrowser).not.toHaveBeenCalled();
    expect(runGoal).not.toHaveBeenCalled();
  });

  it("protects a step confirmed during setup without blocking the same number in the video", async () => {
    const service = createAgentService(host());
    const { id } = await setupRun(service);
    vi.mocked(runGoal)
      .mockImplementationOnce(async (options) => {
        await options.progress?.(1);
        options.pressedTargets?.add("b".repeat(64));
        await options.handoff("", {
          kind: "agent-help",
          blocker: "outcome-unknown",
          pressIssue: "stale",
        });
        expect(options.protectedSteps?.()?.has(1)).toBe(true);
        expect(options.takeControlNote?.()).toContain("completed step 1");
        return "Ready";
      })
      .mockImplementationOnce((options) => {
        expect(options.protectedSteps?.()).toBeUndefined();
        expect(options.pressedTargets?.has("b".repeat(64))).toBe(true);
        return Promise.resolve("Done");
      });
    await service.handle({ target: "agent", type: "start", source: "tab", id });
    const paused = await settled(service, "takeover");
    expect(paused.preparing).toBe(true);
    await service.handle({
      target: "agent",
      type: "resume",
      id,
      handoffId: paused.handoffId,
      manualDone: true,
    });
    expect((await settled(service, "complete")).completedSteps).toEqual({ setup: [1], plan: [] });
  });

  it("reserves one setup step across panels, binds its completion to the handoff and keeps video progress independent", async () => {
    const service = createAgentService(host());
    const { id } = await setupRun(service);
    const first = await status(service);
    const mark = {
      target: "agent",
      type: "assign-step",
      id,
      reviewedAt: first.updatedAt,
      part: "setup",
      step: 2,
      manual: true,
    } as const;
    await expect(service.handle({ ...mark, step: 3 })).rejects.toThrow("agent-not-ready");
    await service.handle(mark);
    await expect(service.handle(mark)).rejects.toThrow("agent-not-ready");
    const start = { target: "agent", type: "start", source: "tab", id } as const;
    await expect(service.handle({ ...start, reviewedAt: first.updatedAt })).rejects.toThrow(
      "agent-not-ready",
    );
    vi.mocked(runGoal)
      .mockImplementationOnce(async (options) => {
        expect(options.manualSteps).toEqual([2]);
        expect(options.consequentialSteps).toEqual([1]);
        await options.completed?.(2);
        await options.completed?.(77);
        await options.completed?.(1);
        await options.progress?.(2);
        await options.handoff("", { kind: "manual-step" });
        return "Ready";
      })
      .mockImplementationOnce(async (options) => {
        expect(options.manualSteps).toEqual([]);
        await options.progress?.(2);
        await options.completed?.(2);
        return "Done";
      });
    await service.handle({ ...start, reviewedAt: (await status(service)).updatedAt });
    const paused = await settled(service, "takeover");
    expect(paused.completedSteps).toEqual({ setup: [1], plan: [] });
    await expect(service.handle({ target: "agent", type: "resume", id })).rejects.toThrow(
      "agent-not-ready",
    );
    await expect(
      service.handle({ target: "agent", type: "stop", id, handoffId: crypto.randomUUID() }),
    ).rejects.toThrow("agent-not-ready");
    const resume = { target: "agent", type: "resume", id, handoffId: paused.handoffId } as const;
    await expect(service.handle(resume)).rejects.toThrow("agent-not-ready");
    await service.handle({ ...resume, manualDone: true });
    expect((await settled(service, "complete")).completedSteps).toEqual({
      setup: [1, 2],
      plan: [2],
    });
  });

  it("carries manual choices by unchanged step, not position, and asks to review a rewritten goal", async () => {
    const service = createAgentService(host());
    const { id } = await setupRun(service);
    for (const part of ["setup", "plan"] as const) {
      await service.handle({
        target: "agent",
        type: "assign-step",
        id,
        reviewedAt: (await status(service)).updatedAt,
        part,
        step: 1,
        manual: true,
      });
    }
    answers.push(
      proposal("new-plan", {
        ...signInPlan,
        steps: ["Show the profile", "Open settings"],
        setup: ["Check the profile"],
      }),
    );
    await service.handle({
      target: "agent",
      type: "reply",
      id,
      reviewedAt: (await status(service)).updatedAt,
      replaceGoal: true,
      message: "Show profile settings",
    });
    expect(await settled(service, "approval")).toMatchObject({
      draft: { goal: "Show profile settings" },
      manualSteps: { setup: [], plan: [2] },
      checkAssignments: true,
    });
    expect(runGoal).not.toHaveBeenCalled();
    await service.handle({ target: "agent", type: "stop", id });
  });

  it("does the setup before the camera starts, in a window of its own, and logs none of it", async () => {
    const target = host();
    const opened = {
      tab: { id: 7, title: "Test page", url: "https://example.com/" },
      close: vi.fn(() => Promise.resolve()),
      focus: vi.fn(() => Promise.resolve()),
    };
    const openRunWindow = vi.fn(() => Promise.resolve(opened));
    const during: AgentRun[] = [];
    const service = createAgentService({ ...target, openRunWindow });
    target.startCapture.mockImplementationOnce(async () => {
      during.push(await status(service));
      return null;
    });
    const run = await setupRun(service);
    expect(await status(service)).toMatchObject({ setup: signInPlan.setup });
    vi.mocked(runGoal)
      .mockImplementationOnce(async (options) => {
        during.push(await status(service));
        // Each setup step may sign in as planned, and no step of it reaches the video's log.
        expect(options.consequentialSteps).toEqual([1, 2]);
        await options.progress?.(2);
        await options.step("click", "Sign in", () => Promise.resolve());
        during.push(await status(service));
        return "Signed in to both.";
      })
      .mockImplementationOnce(async (options) => {
        // Nothing of the setup was logged before the video's own first step.
        expect(appendJournal).not.toHaveBeenCalled();
        await options.step("click", "Settings", () => Promise.resolve());
        return "The settings are visible.";
      });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "display" });
    expect(await settled(service, "complete")).toMatchObject({ error: null });
    expect(openRunWindow).toHaveBeenCalledWith(
      expect.objectContaining({ id: run.id }),
      expect.objectContaining({ id: 1 }),
      "display",
    );
    expect(prepareBrowser).toHaveBeenCalledWith(run.id, 7, [
      "https://example.com",
      "https://docs.example.com",
    ]);
    expect(during[0]).toMatchObject({ status: "running", preparing: true, recordingId: null });
    // The person still sees what was done for them, in the run, not in the video's log.
    expect(during[1]).toMatchObject({
      preparing: true,
      planStep: 2,
      setupLog: [
        { kind: "click", label: "Sign in", outcome: "ok", planStep: 2, recordingId: run.id },
      ],
    });
    // The capture starts in the run's window once the setup ended, and the setup's cursor is gone.
    expect(target.startCapture).toHaveBeenCalledOnce();
    expect(target.startCapture.mock.calls[0]?.[2]).toMatchObject({ id: 7 });
    expect(during[2]).toMatchObject({ status: "starting", tabId: 7, recordingId: run.id });
    expect(during[2]?.preparing).toBeUndefined();
    expect(during[2]?.planStep).toBeUndefined();
    expect(opened.focus).toHaveBeenCalledOnce();
    expect(opened.close).not.toHaveBeenCalled();
    expect(vi.mocked(appendJournal).mock.calls).toEqual([
      [expect.objectContaining({ kind: "click", label: "Settings" })],
    ]);
  });

  it("marks a run that typed a password while recording, not for a sign-in in setup", async () => {
    vi.mocked(savedPasswords).mockResolvedValueOnce([
      { id: "login-app", origin: "https://example.com", password: "saved-app" },
      { id: "login-docs", origin: "https://docs.example.com", password: "saved-docs" },
    ]);
    const fillCredential = vi.fn(() => Promise.resolve());
    vi.mocked(createBrowserDriver).mockImplementationOnce((_id, _tab, signal) => ({
      currentTabId: _tab,
      pausedTabs: () =>
        Promise.resolve({ windowId: 37, current: _tab, tabs: [{ tabId: _tab, opener: _tab }] }),
      pendingTab: undefined,
      signal,
      url: "https://example.com/",
      snapshot: vi.fn(),
      click: vi.fn(),
      fill: vi.fn(),
      navigate: vi.fn(),
      scroll: vi.fn(),
      switchTab: vi.fn(),
      canOpenTab: vi.fn(() => false),
      openTab: vi.fn(),
      invalidateSnapshot: vi.fn(),
      interrupt: vi.fn(),
      fillCredential,
      passwordFilled: vi.fn(() => Promise.resolve(false)),
      visible: vi.fn(() => Promise.resolve(true)),
      screenshot: vi.fn(() => Promise.resolve("")),
      evaluate: vi.fn(() => Promise.resolve({ kind: "value" as const, text: "" })),
      pressKey: vi.fn(() => Promise.resolve("pressed" as const)),
      typeText: vi.fn(() => Promise.resolve("typed" as const)),
    }));
    const service = createAgentService(host());
    const run = await setupRun(service);
    let afterSetup: AgentRun | undefined;
    vi.mocked(runGoal)
      .mockImplementationOnce(async (options) => {
        await options.fillCredential("ref", "https://example.com");
        return "Signed in.";
      })
      .mockImplementationOnce(async (options) => {
        afterSetup = await status(service);
        await options.fillCredential("ref", "https://docs.example.com");
        return "Connected.";
      });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    // The video may show the second one, so an AI app gets it only with the person's yes.
    expect(await settled(service, "complete")).toMatchObject({ passwordRecorded: true });
    expect(afterSetup?.passwordRecorded).toBeUndefined();
    expect(fillCredential).toHaveBeenCalledTimes(2);
  });

  it("classifies a native provider timeout on the first setup call without replay", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await setupRun(service);
    vi.mocked(runGoal).mockImplementationOnce(drive);
    modelTurn
      .mockClear()
      .mockRejectedValueOnce(new DOMException("signal timed out", "TimeoutError"));
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    const failed = await settled(service, "failed");
    expect(failed).toMatchObject({
      setupCause: "model-timeout",
      failedProvider: "openai",
      recordingId: null,
    });
    expect(failed.errorDetail).toContain("model-timeout: openai test-model: signal timed out");
    expect(modelTurn).toHaveBeenCalledOnce();
    expect(target.startCapture).not.toHaveBeenCalled();
  });

  it.each(["missing", "unreadable"] as const)(
    "ends a planned %s check before capture, without a user turn",
    async (reason) => {
      const target = host();
      const service = createAgentService(target);
      const run = await setupRun(service);
      vi.mocked(runGoal).mockImplementationOnce(async (options) => {
        await options.progress?.(2);
        throw new SetupStop({ step: 2, reason });
      });
      await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
      expect(await settled(service, "stopped")).toMatchObject({
        error: "agent-setup-stopped",
        setupCause: `agent-setup-${reason}`,
        planStep: 2,
        recordingId: null,
      });
      expect(target.startCapture).not.toHaveBeenCalled();
      expect(target.cancelCapture).toHaveBeenCalledWith(run.id);
    },
  );

  it("keeps a specific browser failure on the failed setup and never starts capture", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await setupRun(service);
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.progress?.(1);
      throw new Error("browser-click-unknown");
    });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    expect(await settled(service, "failed")).toMatchObject({
      error: "agent-setup-failed",
      setupCause: "browser-click-unknown",
      planStep: 1,
      recordingId: null,
    });
    expect(target.startCapture).not.toHaveBeenCalled();
  });

  it("ends the run before recording when a setup step fails, and says where", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await setupRun(service);
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.progress?.(1);
      throw new ModelError("model-timeout", "No answer within 90 s.");
    });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    const failed = await settled(service, "failed");
    expect(failed).toMatchObject({ error: "agent-setup-failed", recordingId: null });
    expect(failed).toMatchObject({ setupCause: "model-timeout", failedProvider: "openai" });
    expect(failed.errorDetail).toBe(
      "Setup step 1 of 2 failed, so nothing was recorded. model-timeout: No answer within 90 s.",
    );
    expect(failed.preparing).toBeUndefined();
    expect(target.startCapture).not.toHaveBeenCalled();
    expect(target.cancelCapture).toHaveBeenCalledWith(run.id);
    expect(runGoal).toHaveBeenCalledOnce();
  });

  it("keeps the provider limit and its reported reset when setup fails before capture", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await setupRun(service);
    const resetAtMs = Date.UTC(2026, 11, 13, 20);
    vi.mocked(runGoal).mockRejectedValueOnce(
      providerModelError(
        new ProviderError("claude", "rate", "Too many requests", { status: 429, resetAtMs }),
        "claude-fixture",
      ),
    );
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    const failed = await settled(service, "failed");
    expect(failed).toMatchObject({
      error: "agent-setup-failed",
      recordingId: null,
      modelLimit: { code: "model-rate-limited", provider: "claude", resetAtMs },
    });
    expect(failed.errorDetail).toContain("HTTP 429");
    expect(target.startCapture).not.toHaveBeenCalled();
    expect(runGoal).toHaveBeenCalledOnce();
  });

  it("ends a setup the person stops with its own reason, before anything records", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await setupRun(service);
    const stopped = deferred<null>();
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      await options.progress?.(2);
      await stopped.promise;
      options.signal.throwIfAborted();
      return "";
    });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () => expect(await status(service)).toMatchObject({ planStep: 2 }));
    await service.handle({ target: "agent", type: "stop", id: run.id });
    stopped.resolve(null);
    expect(await settled(service, "stopped")).toMatchObject({
      error: "agent-setup-stopped",
      errorDetail: "Setup step 2 of 2 was stopped. Nothing was recorded.",
      recordingId: null,
    });
    expect(target.startCapture).not.toHaveBeenCalled();
  });

  it("refuses to run setup steps inside a recording that already runs", async () => {
    const target = host();
    target.activeRecording.mockResolvedValue(recording(crypto.randomUUID()));
    const service = createAgentService(target);
    const run = await setupRun(service);
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "agent-setup-recording",
      }),
    );
    expect(runGoal).not.toHaveBeenCalled();
  });

  it("brings a plan that ended before recording back to its card, with no model call", async () => {
    const service = createAgentService(host());
    const run = await setupRun(service);
    await service.handle({ target: "agent", type: "stop", id: run.id });
    const ended = await settled(service, "stopped");
    // No answer is queued: a model call would fail the plan.
    const again = RunSchema.parse(
      await service.handle({ target: "agent", type: "plan", draft: ended.draft, retry: run.id }),
    );
    expect(again.id).not.toBe(run.id);
    expect(await settled(service, "approval")).toMatchObject({
      title: ended.title,
      setup: ended.setup,
      plan: ended.plan,
      consequentialSteps: ended.consequentialSteps,
      recordingId: null,
      error: null,
    });
    // Only the run that just ended comes back, and only once.
    await expect(
      service.handle({ target: "agent", type: "plan", draft: ended.draft, retry: run.id }),
    ).rejects.toThrow("agent-not-ready");
  });

  it("keeps an AI app's capture and site, and names the sites a start nobody clicked lacks", async () => {
    const target = host();
    const service = createAgentService(target);
    const planned = RunSchema.parse(
      await service.planRequest(
        {
          target: "agent",
          type: "plan",
          draft: { ...draft, allowedOrigins: [...draft.allowedOrigins] },
        },
        undefined,
        {
          capture: "display",
          site: "https://example.com",
        },
      ),
    );
    expect(planned).toMatchObject({ capture: "display", site: "https://example.com" });
    await settled(service, "approval");
    // A start with no click could not ask Chrome, so it is not the person's refusal.
    vi.stubGlobal("chrome", {
      ...chrome,
      permissions: { contains: () => Promise.resolve(false) },
    });
    await service.handle({ target: "agent", type: "start", id: planned.id, source: "display" });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        capture: "display",
        error: "browser-site-access",
        errorDetail: "Chrome has not let Enarro open example.com yet.",
      }),
    );
    expect(target.startCapture).not.toHaveBeenCalled();
  });

  it("fills each site's own password, once, and never another site's", async () => {
    const service = createAgentService(host());
    const run = await setupRun(service);
    const filled: unknown[] = [];
    vi.stubGlobal("chrome", {
      ...chrome,
      tabs: {
        get: () => Promise.resolve({ id: 1, url: "https://docs.example.com/login" }),
      },
      scripting: {
        executeScript: (injection: { args: unknown[] }) => {
          filled.push(injection.args[0]);
          const kind = filled.length === 1 ? "stale" : "filled";
          return Promise.resolve([{ frameId: 0, documentId: "doc-1", result: { kind } }]);
        },
      },
    });
    // The real fill, so the page receives the very secret and site the run picked.
    vi.mocked(createBrowserDriver).mockImplementationOnce((id, tabId, signal) => ({
      currentTabId: tabId,
      pendingTab: undefined,
      signal,
      url: "https://docs.example.com/login",
      snapshot: vi.fn(),
      click: vi.fn(),
      fill: vi.fn(),
      navigate: vi.fn(),
      scroll: vi.fn(),
      switchTab: vi.fn(),
      canOpenTab: vi.fn(() => false),
      openTab: vi.fn(),
      invalidateSnapshot: vi.fn(),
      interrupt: vi.fn(),
      fillCredential: (ref, credentials, credential) =>
        credentials.fillPassword(
          credential,
          { recordingId: id, tabId, documentId: "doc-1", ref, requireHostPermission: false },
          signal,
        ),
      passwordFilled: vi.fn(() => Promise.resolve(false)),
      visible: vi.fn(() => Promise.resolve(true)),
      screenshot: vi.fn(() => Promise.resolve("")),
      evaluate: vi.fn(() => Promise.resolve({ kind: "value" as const, text: "" })),
      pressKey: vi.fn(() => Promise.resolve("pressed" as const)),
      typeText: vi.fn(() => Promise.resolve("typed" as const)),
    }));
    const ref = crypto.randomUUID();
    const sites: Record<string, boolean>[] = [];
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      const check = () => ({
        app: options.hasPassword("https://example.com"),
        docs: options.hasPassword("https://docs.example.com"),
        other: options.hasPassword("https://other.example.com"),
      });
      sites.push(check());
      // The page refused the first try before anything was typed, so the fill is still there.
      await expect(options.fillCredential(ref, "https://docs.example.com")).rejects.toMatchObject({
        code: "stale",
      });
      sites.push(check());
      await options.fillCredential(ref, "https://docs.example.com");
      sites.push(check());
      await expect(options.fillCredential(ref, "https://docs.example.com")).rejects.toThrow(
        "browser-credential",
      );
      expect(options.secrets).toEqual(expect.arrayContaining(["app-password", "docs-password"]));
      return "Signed in.";
    });
    await service.handle({
      target: "agent",
      type: "start",
      id: run.id,
      source: "tab",
      passwords: [
        { origin: "https://example.com", password: "app-password" },
        { origin: "https://docs.example.com", password: "docs-password" },
      ],
    });
    await settled(service, "complete");
    expect(sites).toEqual([
      { app: true, docs: true, other: false },
      { app: true, docs: true, other: false },
      { app: true, docs: false, other: false },
    ]);
    const fill = {
      kind: "password",
      origin: "https://docs.example.com",
      ref,
      secret: "docs-password",
    };
    expect(filled).toEqual([fill, fill]);
  });

  it("fills a site's saved password when Start typed none for it, and a typed one wins", async () => {
    // What the store keeps: both sites have one. Every saved password is scrubbed from the start.
    const saved = [
      { id: "login-app", origin: "https://example.com", password: "saved-app" },
      { id: "login-docs", origin: "https://docs.example.com", password: "saved-docs" },
    ];
    vi.mocked(savedPasswords).mockImplementation((origins) =>
      Promise.resolve(saved.filter(({ origin }) => origins.includes(origin))),
    );
    vi.mocked(savedPasswordSecrets).mockResolvedValue(["saved-app", "saved-docs", "saved-other"]);
    const service = createAgentService(host());
    const run = await setupRun(service);
    let seen: { app: boolean; docs: boolean; secrets: string[] } | undefined;
    const filled: unknown[] = [];
    let page = "https://example.com/login";
    vi.stubGlobal("chrome", {
      ...chrome,
      tabs: { get: () => Promise.resolve({ id: 1, url: page }) },
      scripting: {
        executeScript: (injection: { args: unknown[] }) => {
          filled.push(injection.args[0]);
          return Promise.resolve([{ frameId: 0, documentId: "doc-1", result: { kind: "filled" } }]);
        },
      },
    });
    // The real fill, so the page receives the very secret the run picked for its site.
    vi.mocked(createBrowserDriver).mockImplementationOnce((id, tabId, signal) => ({
      currentTabId: tabId,
      pendingTab: undefined,
      signal,
      url: page,
      snapshot: vi.fn(),
      click: vi.fn(),
      fill: vi.fn(),
      navigate: vi.fn(),
      scroll: vi.fn(),
      switchTab: vi.fn(),
      canOpenTab: vi.fn(() => false),
      openTab: vi.fn(),
      invalidateSnapshot: vi.fn(),
      interrupt: vi.fn(),
      fillCredential: (ref, credentials, credential) =>
        credentials.fillPassword(
          credential,
          { recordingId: id, tabId, documentId: "doc-1", ref, requireHostPermission: false },
          signal,
        ),
      passwordFilled: vi.fn(() => Promise.resolve(false)),
      visible: vi.fn(() => Promise.resolve(true)),
      screenshot: vi.fn(() => Promise.resolve("")),
      evaluate: vi.fn(() => Promise.resolve({ kind: "value" as const, text: "" })),
      pressKey: vi.fn(() => Promise.resolve("pressed" as const)),
      typeText: vi.fn(() => Promise.resolve("typed" as const)),
    }));
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      seen = {
        app: options.hasPassword("https://example.com"),
        docs: options.hasPassword("https://docs.example.com"),
        secrets: [...options.secrets],
      };
      for (const site of ["https://example.com", "https://docs.example.com"]) {
        page = `${site}/login`;
        await options.fillCredential("ref", site);
      }
      return "Signed in.";
    });
    // The MCP switch presses Start with no passwords: the same start, so the saved ones fill.
    await service.handle({
      target: "agent",
      type: "start",
      id: run.id,
      source: "tab",
      passwords: [{ origin: "https://example.com", password: "typed-app" }],
    });
    await settled(service, "complete");
    expect(vi.mocked(savedPasswords)).toHaveBeenCalledWith(
      ["https://docs.example.com"],
      undefined,
      expect.any(String),
    );
    expect(seen).toMatchObject({ app: true, docs: true });
    expect(seen?.secrets).toEqual(
      expect.arrayContaining(["typed-app", "saved-docs", "saved-app", "saved-other"]),
    );
    expect(filled).toEqual([
      { kind: "password", origin: "https://example.com", ref: "ref", secret: "typed-app" },
      { kind: "password", origin: "https://docs.example.com", ref: "ref", secret: "saved-docs" },
    ]);
    vi.mocked(savedPasswords).mockResolvedValue([]);
    vi.mocked(savedPasswordSecrets).mockResolvedValue([]);
  });

  it("hides a password saved during a run from that run, and tells the pages", async () => {
    const target = host();
    const service = createAgentService(target);
    const run = await setupRun(service);
    let release: (() => void) | undefined;
    let secrets: readonly string[] = [];
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      secrets = options.secrets;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return "Done.";
    });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(() => expect(release).toBeDefined());
    await service.handle({
      target: "agent",
      type: "save-password",
      origin: "https://docs.example.com",
      username: "ana",
      password: "saved-mid-run",
      remember: true,
    });
    expect(savePassword).toHaveBeenCalledWith(
      "https://docs.example.com",
      "ana",
      "saved-mid-run",
      true,
    );
    expect(secrets).toContain("saved-mid-run");
    expect(target.notify).toHaveBeenCalled();
    release?.();
    await settled(service, "complete");
  });

  it("stops the active run from using a password the person removes", async () => {
    vi.mocked(savedPasswords).mockResolvedValueOnce([
      { id: "login-app", origin: "https://example.com", password: "saved-app" },
    ]);
    const service = createAgentService(host());
    const run = await setupRun(service);
    let release: (() => void) | undefined;
    let before: { has: boolean; had: boolean } | undefined;
    let after: { has: boolean; had: boolean; fill: unknown } | undefined;
    vi.mocked(runGoal).mockImplementationOnce(async (options) => {
      const site = "https://example.com";
      before = { has: options.hasPassword(site), had: options.hadPassword(site) };
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      const fill = await options.fillCredential("ref", site).catch((error: unknown) => error);
      after = { has: options.hasPassword(site), had: options.hadPassword(site), fill };
      return "Done.";
    });
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(() => expect(release).toBeDefined());
    await service.handle({
      target: "agent",
      type: "forget-password",
      id: "login-app",
    });
    release?.();
    await settled(service, "complete");
    expect(before).toEqual({ has: true, had: true });
    // The run no longer has it, and says so: the sign-in goes to the person with that notice.
    expect(after).toEqual({ has: false, had: false, fill: new Error("browser-credential") });
  });

  it("refuses a password for a site outside the plan and keeps the plan waiting", async () => {
    const service = createAgentService(host());
    const run = await setupRun(service);
    await service.handle({
      target: "agent",
      type: "start",
      id: run.id,
      source: "tab",
      passwords: [{ origin: "https://elsewhere.example", password: "stray-password" }],
    });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "browser-credential",
      }),
    );
    expect(runGoal).not.toHaveBeenCalled();
  });
});

describe("failures before recording", () => {
  afterEach(() => {
    vi.mocked(getRecording).mockImplementation(() => Promise.resolve(undefined));
  });

  it("puts the plan back when the camera fails to start, and the next Start records", async () => {
    const target = host();
    target.startCapture.mockRejectedValueOnce(new Error("capture-start-failed"));
    const service = createAgentService(target);
    const run = await plan(service);
    const planned = await status(service);
    await service.handle({
      target: "agent",
      type: "start",
      id: run.id,
      source: "tab",
      passwords: [{ origin: "https://example.com", password: "test-password" }],
    });
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "capture-start-failed",
        recordingId: null,
        source: null,
        plan: planned.plan,
      }),
    );
    expect(releaseBrowser).toHaveBeenCalledWith(run.id);
    expect(target.cancelCapture).toHaveBeenCalledWith(run.id);
    expect(target.stopCapture).not.toHaveBeenCalled();
    expect(runGoal).not.toHaveBeenCalled();

    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    expect(await settled(service, "complete")).toMatchObject({ error: null });
    expect(target.startCapture).toHaveBeenCalledTimes(2);
    // The failed Start's password went with it; this Start gave none.
    expect(vi.mocked(runGoal).mock.calls[0]?.[0].hasPassword("https://example.com")).toBe(false);
  });

  it("ends the run as before when a camera that failed left a recording behind", async () => {
    const target = host();
    target.startCapture.mockRejectedValueOnce(new Error("capture-start-failed"));
    const service = createAgentService(target);
    const run = await plan(service);
    vi.mocked(getRecording).mockImplementation((id) =>
      Promise.resolve(id === run.id ? { ...recording(id), status: "partial" as const } : undefined),
    );
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    expect(await settled(service, "failed")).toMatchObject({ error: "capture-start-failed" });
  });

  it("takes back an own-key reply that failed for a passing reason, then sends it once", async () => {
    const service = createAgentService(host());
    const run = await plan(service);
    modelTurn.mockImplementationOnce((messages) => {
      seen.push(structuredClone(messages));
      return Promise.reject(new ModelError("model-rate-limited"));
    });
    await reply(service, run.id, "Skip the profile tab");
    const failed = await vi.waitFor(async () => {
      const current = await status(service);
      expect(current).toMatchObject({ status: "approval", error: "model-rate-limited" });
      return current;
    });
    expect(failed.plan).toEqual(["Open settings"]);
    expect(failed.chat.at(-1)).toEqual({
      role: "user",
      text: "Skip the profile tab",
      unsent: true,
    });
    await reply(service, run.id, "Skip the profile tab");
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({ status: "approval", error: null }),
    );
    // The retry sends the history the failed turn sent: the reply once, after the plan.
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual(seen[1]);
    expect(seen[2]?.slice(-2)).toEqual([
      { role: "tool", toolCallId: "call-plan", name: "submit_plan", content: PLAN_SHOWN },
      { role: "user", content: "Skip the profile tab" },
    ]);
    expect((await status(service)).chat.filter((entry) => entry.role === "user")).toEqual([
      { role: "user", text: draft.goal },
      { role: "user", text: "Skip the profile tab" },
    ]);
    await service.handle({ target: "agent", type: "stop", id: run.id });
  });

  it("ends the run when a reply fails for a reason sending it again can't fix", async () => {
    const service = createAgentService(host());
    const run = await plan(service);
    modelTurn.mockImplementationOnce(() => Promise.reject(new ModelError("model-auth")));
    await reply(service, run.id, "Skip the profile tab");
    expect(await settled(service, "failed")).toMatchObject({ error: "model-auth" });
  });

  it("keeps a reply the agent never read out of what the recording agent hears", async () => {
    vi.mocked(runGoal).mockImplementationOnce(drive);
    const service = createAgentService(host());
    const run = await plan(service);
    modelTurn.mockImplementationOnce(() => Promise.reject(new ModelError("model-unavailable")));
    await reply(service, run.id, "Use the guest account");
    answers.push(finishing("All shown."));
    await vi.waitFor(async () =>
      expect(await status(service)).toMatchObject({
        status: "approval",
        error: "model-unavailable",
      }),
    );
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(JSON.stringify(seen[1])).toContain(draft.goal);
    expect(JSON.stringify(seen[1])).not.toContain("guest account");
    await settled(service, "complete");
  });
});

describe("planning conversation", () => {
  it("settles each planning turn as a question or a plan with its sites", async () => {
    answers.push(
      question("Which account should the video use?"),
      proposal(
        "call-1",
        {
          title: "Settings tour",
          steps: ["Open settings", "Show the profile tab"],
          sites: ["docs.example.com"],
        },
        "Here is the plan.",
      ),
      question("Should the video end on the profile tab?"),
    );
    const service = createAgentService(host());
    const started = RunSchema.parse(await service.handle(planMessage()));
    expect(started).toMatchObject({ status: "planning", plan: [] });
    expect(started.chat).toEqual([{ role: "user", text: draft.goal }]);

    const asked = await settled(service, "question");
    expect(asked).toMatchObject({ message: "Which account should the video use?", plan: [] });
    expect(asked.chat).toEqual([
      { role: "user", text: draft.goal },
      { role: "agent", text: "Which account should the video use?" },
    ]);
    // The page is read once, without the debugger, and reaches the planning request.
    expect(executeScript).toHaveBeenCalledOnce();
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ target: { tabId: 1, frameIds: [0] }, world: "ISOLATED" }),
    );
    expect(planningRequest(seen[0])).toMatchObject({
      request: draft.goal,
      currentSites: ["https://example.com"],
      currentPage: {
        url: "https://example.com/",
        text: "Home",
        controls: [{ kind: "click", role: "button", name: "Settings" }],
      },
    });

    const replied = RunSchema.parse(await reply(service, started.id, "  The admin account  "));
    expect(replied.status).toBe("planning");
    const proposed = await settled(service, "approval");
    expect(proposed).toMatchObject({
      title: "Settings tour",
      plan: ["Open settings", "Show the profile tab"],
      message: "Here is the plan.",
      draft: { allowedOrigins: ["https://example.com", "https://docs.example.com"] },
    });
    expect(proposed.chat).toEqual([
      { role: "user", text: draft.goal },
      { role: "agent", text: "Which account should the video use?" },
      { role: "user", text: "The admin account" },
      { role: "agent", text: "Here is the plan." },
      { role: "plan", title: "Settings tour", steps: ["Open settings", "Show the profile tab"] },
    ]);
    // The model's own turn is replayed unchanged; an answer to a question is the next user message.
    expect(seen[1]).toEqual([
      ...(seen[0] ?? []),
      { role: "assistant", content: "Which account should the video use?" },
      { role: "user", content: "The admin account" },
    ]);

    // Asking for changes is the next user message, after the plan it answers.
    await reply(service, started.id, "Skip the profile tab");
    await settled(service, "question");
    expect(seen[2]).toEqual([
      ...(seen[1] ?? []),
      expect.objectContaining({
        role: "assistant",
        toolCalls: [expect.objectContaining({ id: "call-1", name: "submit_plan" })],
      }),
      { role: "tool", toolCallId: "call-1", name: "submit_plan", content: PLAN_SHOWN },
      { role: "user", content: "Skip the profile tab" },
    ]);
    expect(seen).toHaveLength(3);
    expect(executeScript).toHaveBeenCalledOnce();
    expect(session[PLANNING_KEY]).toMatchObject({ runId: started.id });
    expect(JSON.stringify(session)).not.toContain("test-key");

    await service.handle({ target: "agent", type: "stop", id: started.id });
    expect(await status(service)).toMatchObject({ status: "stopped" });
    expect(session).not.toHaveProperty(PLANNING_KEY);
  });

  it("offers the agent's choices with its question and sends the reply after its ask call", async () => {
    answers.push(
      asking("call-ask", "Which account should the video use?", [
        "The demo account",
        "Use test-key",
        "Not now",
      ]),
    );
    const service = createAgentService(host());
    const started = RunSchema.parse(await service.handle(planMessage()));
    const asked = await settled(service, "question");
    // The provider key never reaches a chat entry, choices included.
    expect(asked.chat.at(-1)).toEqual({
      role: "agent",
      text: "Which account should the video use?",
      choices: ["The demo account", "Use [redacted]", "Not now"],
    });

    // A tapped choice is the same reply as typing it.
    await reply(service, started.id, "The demo account");
    const proposed = await settled(service, "approval");
    expect(seen[1]?.slice(-2)).toEqual([
      { role: "tool", toolCallId: "call-ask", name: "ask", content: QUESTION_SHOWN },
      { role: "user", content: "The demo account" },
    ]);
    expect(proposed.chat).toContainEqual({ role: "user", text: "The demo account" });
    await service.handle({ target: "agent", type: "stop", id: started.id });
  });

  it("keeps the rule a rejected plan broke, for the person and a bug report", async () => {
    const long = proposal("call-1", { title: "Tour", steps: ["x".repeat(1001)], sites: [] });
    answers.push(long, structuredClone(long), structuredClone(long));
    const service = createAgentService(host());
    await service.handle(planMessage());
    const failed = await settled(service, "failed");
    expect(failed.error).toBe("model-plan-rejected");
    expect(failed.errorDetail).toContain("submit_plan");
    expect(failed.errorDetail).toContain("steps[0]: 1,001 characters, limit 1,000");
  });

  it("keeps the provider's words for a refused request, without the key", async () => {
    modelTurn.mockImplementationOnce(() =>
      Promise.reject(
        new ProviderError("openai", "invalid", "Model not allowed for key test-key", {
          status: 400,
        }),
      ),
    );
    const service = createAgentService(host());
    await service.handle(planMessage());
    expect(await settled(service, "failed")).toMatchObject({
      error: "model-invalid-request",
      errorDetail: "openai test-model, HTTP 400: Model not allowed for key [redacted]",
    });
    expect(JSON.stringify(session)).not.toContain("test-key");
  });

  it("hides a plan token renewed during the run from its error", async () => {
    modelTurn.mockImplementationOnce(() => {
      // The sign-in renews its token for this call, then the provider quotes it back.
      const handOut = vi.mocked(onSignInTokens).mock.lastCall?.[0];
      if (!handOut) throw new Error("The run never listened for sign-in tokens");
      handOut(["renewed-access-7", "renewed-refresh-7"]);
      return Promise.reject(
        new ProviderError("chatgpt", "invalid", "Token renewed-access-7 is not allowed here", {
          status: 400,
        }),
      );
    });
    const service = createAgentService(host());
    await service.handle(planMessage());
    expect(await settled(service, "failed")).toMatchObject({
      error: "model-invalid-request",
      errorDetail: "chatgpt test-model, HTTP 400: Token [redacted] is not allowed here",
    });
    expect(JSON.stringify(session)).not.toContain("renewed-access-7");
  });

  it("scrubs the voice key from the planning page as it does the provider key", async () => {
    vi.mocked(storedVoiceSecrets).mockResolvedValueOnce(["voice-key-9"]);
    executeScript.mockResolvedValueOnce([
      {
        frameId: 0,
        documentId: "document-1",
        result: { ...page, text: "Voice key: voice-key-9, AI key: test-key" },
      },
    ]);
    const service = createAgentService(host());
    const started = RunSchema.parse(await service.handle(planMessage()));
    await settled(service, "approval");
    expect(JSON.stringify(seen[0])).not.toContain("voice-key-9");
    expect(JSON.stringify(seen[0])).not.toContain("test-key");
    expect(planningRequest(seen[0])).toMatchObject({
      currentPage: { text: "Voice key: [redacted], AI key: [redacted]" },
    });
    expect(JSON.stringify(session)).not.toContain("voice-key-9");
    await service.handle({ target: "agent", type: "stop", id: started.id });
  });

  it("scrubs the provider key from the planning page and drops sites a revision removes", async () => {
    executeScript.mockResolvedValueOnce([
      { frameId: 0, documentId: "document-1", result: { ...page, text: "Your key: test-key" } },
    ]);
    answers.push(
      proposal("call-1", { title: "Tour", steps: ["Open docs"], sites: ["docs.example.com"] }),
      proposal("call-2", { title: "Tour", steps: ["Open settings"], sites: [] }),
    );
    const service = createAgentService(host());
    const started = RunSchema.parse(await service.handle(planMessage()));
    const first = await settled(service, "approval");
    expect(first.draft.allowedOrigins).toEqual(["https://example.com", "https://docs.example.com"]);
    expect(JSON.stringify(seen[0])).not.toContain("test-key");
    expect(planningRequest(seen[0])).toMatchObject({
      currentPage: { text: "Your key: [redacted]" },
    });

    await reply(service, started.id, "Leave out the docs");
    const revised = await settled(service, "approval");
    // The revised plan builds on the starting site only, so docs is no longer allowed.
    expect(revised.draft.allowedOrigins).toEqual(["https://example.com"]);
    await service.handle({ target: "agent", type: "stop", id: started.id });
  });

  it("rejects a reply while the run is not waiting for the person", async () => {
    const turn = deferred<Turn>();
    answers.push(turn.promise);
    const service = createAgentService(host());
    const run = RunSchema.parse(await service.handle(planMessage()));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await expect(reply(service, run.id, "Use the admin account")).rejects.toThrow(
      "agent-not-ready",
    );
    turn.resolve(question("Which account should the video use?"));
    const asked = await settled(service, "question");
    expect(asked.chat).toEqual([
      { role: "user", text: draft.goal },
      { role: "agent", text: "Which account should the video use?" },
    ]);
    await service.handle({ target: "agent", type: "stop", id: run.id });
    await expect(reply(service, run.id, "Use the admin account")).rejects.toThrow(
      "agent-not-active",
    );
    expect(seen).toHaveLength(1);
  });

  it("takes one reply at a time when two panels answer at once", async () => {
    answers.push(question("Which account should the video use?"));
    const service = createAgentService(host());
    const run = RunSchema.parse(await service.handle(planMessage()));
    await settled(service, "question");
    const results = await Promise.allSettled([
      reply(service, run.id, "The admin account"),
      reply(service, run.id, "The guest account"),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results).toContainEqual({ status: "rejected", reason: new Error("agent-not-ready") });
    const proposed = await settled(service, "approval");
    expect(seen).toHaveLength(2);
    expect(proposed.chat.filter((entry) => entry.role === "user")).toHaveLength(2);
    await service.handle({ target: "agent", type: "stop", id: run.id });
  });

  it.each([
    {
      name: "the page script fails",
      arrange: () => executeScript.mockRejectedValueOnce(new Error("Cannot access the page")),
    },
    {
      name: "the tab moved to another site",
      arrange: () =>
        executeScript.mockResolvedValueOnce([
          {
            frameId: 0,
            documentId: "document-1",
            result: { ...page, url: "https://other.example/" },
          },
        ]),
    },
  ])("plans without the page when $name", async ({ arrange }) => {
    arrange();
    const service = createAgentService(host());
    const run = await plan(service);
    expect(executeScript).toHaveBeenCalledOnce();
    expect(planningRequest(seen[0])).toMatchObject({ request: draft.goal, currentPage: null });
    await service.handle({ target: "agent", type: "stop", id: run.id });
  });

  it("gives the recording agent the planning answers, the approved plan and its sites", async () => {
    const steps = ["Open settings", "Open the docs"];
    answers.push(
      question("Which account should the video use?"),
      proposal("call-1", { title: "Settings tour", steps, sites: ["docs.example.com"] }, "Ready."),
      finishing("All shown."),
    );
    vi.mocked(runGoal).mockImplementationOnce(drive);
    const service = createAgentService(host());
    const run = RunSchema.parse(await service.handle(planMessage()));
    await settled(service, "question");
    await reply(service, run.id, "The admin account");
    await settled(service, "approval");
    await service.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    expect(await settled(service, "complete")).toMatchObject({ message: "All shown." });
    expect(vi.mocked(runGoal).mock.calls[0]?.[0].draft.allowedOrigins).toEqual([
      "https://example.com",
      "https://docs.example.com",
    ]);
    // The recording turn starts a new history: runtime rules, then the task with what was said.
    expect(seen).toHaveLength(3);
    const recordingTurn = seen[2];
    expect(recordingTurn).toHaveLength(2);
    expect(recordingTurn?.[0]?.role).toBe("system");
    // The planning prompt names submit_plan; the recording rules do not.
    expect(recordingTurn?.[0]?.content).not.toContain("submit_plan");
    const task = recordingTurn?.[1];
    if (task?.role !== "user" || typeof task.content !== "string")
      throw new Error("No recording task");
    expect(JSON.parse(task.content)).toMatchObject({
      goal: draft.goal,
      allowedOrigins: ["https://example.com", "https://docs.example.com"],
      approvedPlan: steps.map((text, index) => ({ step: index + 1, text })),
      conversation: [
        { from: "user", text: draft.goal },
        { from: "agent", text: "Which account should the video use?" },
        { from: "user", text: "The admin account" },
        { from: "agent", text: "Ready." },
      ],
      page: { url: "https://example.com/" },
    });
  });
});

describe("planning after a worker restart", () => {
  it.each([
    {
      waiting: "question",
      opening: question("Which account should the video use?"),
      answer: [{ role: "user", content: "The admin account" }],
    },
    {
      waiting: "approval",
      opening: proposal("call-1"),
      answer: [
        { role: "tool", toolCallId: "call-1", name: "submit_plan", content: PLAN_SHOWN },
        { role: "user", content: "The admin account" },
      ],
    },
  ] as const)(
    "keeps a run waiting in $waiting and continues it from the stored history",
    async ({ waiting, opening, answer }) => {
      answers.push(opening, question("Should the video end on the profile tab?"));
      const original = createAgentService(host());
      const run = RunSchema.parse(await original.handle(planMessage()));
      await saved(waiting);
      vi.mocked(createModelProvider).mockClear();

      const restarted = createAgentService(host());
      expect(await status(restarted)).toMatchObject({ id: run.id, status: waiting, error: null });
      expect(releaseBrowser).not.toHaveBeenCalled();
      expect(createModelProvider).not.toHaveBeenCalled();

      await reply(restarted, run.id, "The admin account");
      const asked = await settled(restarted, "question");
      expect(createModelProvider).toHaveBeenCalledOnce();
      expect(createModelProvider).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "openai" }),
      );
      // One new turn on the stored history; the first turn is not sent again.
      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual([...(seen[0] ?? []), opening.message, ...answer]);
      expect(executeScript).toHaveBeenCalledOnce();
      expect(asked.chat.slice(-2)).toEqual([
        { role: "user", text: "The admin account" },
        { role: "agent", text: "Should the video end on the profile tab?" },
      ]);
      await restarted.handle({ target: "agent", type: "stop", id: run.id });
      expect(session).not.toHaveProperty(PLANNING_KEY);
    },
  );

  it("starts an approved plan after a worker restart without planning again", async () => {
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await saved("approval");
    const target = host();
    const restarted = createAgentService(target);
    await restarted.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await settled(restarted, "complete");
    expect(seen).toHaveLength(1);
    expect(runGoal).toHaveBeenCalledOnce();
    expect(target.startCapture).toHaveBeenCalledWith(
      run.id,
      "tab",
      expect.objectContaining({ id: 1 }),
      "Settings tour",
      "en",
      // What the plan opens besides this tab: nothing here.
      undefined,
      false,
    );
    expect(session).not.toHaveProperty(PLANNING_KEY);
  });

  it("gives a plan approved before a worker restart its saved passwords at Start", async () => {
    // Only a run still waiting at its plan survives a restart, and the passwords come at Start.
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await saved("approval");
    vi.mocked(savedPasswords).mockResolvedValueOnce([
      { id: "login-app", origin: "https://example.com", password: "saved-app" },
    ]);
    let had: boolean | undefined;
    vi.mocked(runGoal).mockImplementationOnce((options) => {
      had =
        options.hasPassword("https://example.com") && options.hadPassword("https://example.com");
      return Promise.resolve("Done.");
    });
    const restarted = createAgentService(host());
    await restarted.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await settled(restarted, "complete");
    expect(had).toBe(true);
  });

  it("keeps a plan through a reload of Enarro, and starts it", async () => {
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await saved("approval");
    // Chrome empties session storage when the extension reloads or the browser restarts.
    session = {};
    const reloaded = createAgentService(host());
    expect(await status(reloaded)).toMatchObject({
      id: run.id,
      status: "approval",
      title: "Settings tour",
    });
    await reloaded.handle({ target: "agent", type: "start", id: run.id, source: "tab" });
    await settled(reloaded, "complete");
    expect(seen).toHaveLength(1);
    expect(device).not.toHaveProperty(WAITING_KEY);
  });

  it("changes a plan after a reload of Enarro, from what the chat shows", async () => {
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await saved("approval");
    session = {};
    answers.push(question("Which tab should it open?"));
    const reloaded = createAgentService(host());
    await reply(reloaded, run.id, "Open another tab");
    const asked = await settled(reloaded, "question");
    expect(asked.error).toBeNull();
    const sent = JSON.stringify(seen[1]);
    expect(sent).toContain(run.draft.goal);
    expect(sent).toContain("Settings tour");
    expect(sent).toContain("Open another tab");
    await reloaded.handle({ target: "agent", type: "stop", id: run.id });
    expect(device).not.toHaveProperty(WAITING_KEY);
    session = {};
    expect(await createAgentService(host()).handle({ target: "agent", type: "status" })).toBeNull();
  });

  it("still fails a run that was planning when the worker restarted", async () => {
    const turn = deferred<Turn>();
    answers.push(turn.promise);
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await saved("planning");
    vi.mocked(createModelProvider).mockClear();

    const restarted = createAgentService(host());
    expect(await status(restarted)).toMatchObject({
      id: run.id,
      status: "failed",
      error: "agent-interrupted",
    });
    expect(releaseBrowser).toHaveBeenCalledWith(run.id);
    await expect(reply(restarted, run.id, "The admin account")).rejects.toThrow("agent-not-active");
    expect(createModelProvider).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    await original.handle({ target: "agent", type: "stop", id: run.id });
  });

  it("stops a waiting run that was not revived and removes its planning state", async () => {
    answers.push(question("Which account should the video use?"));
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await saved("question");
    expect(session).toHaveProperty(PLANNING_KEY);
    vi.mocked(createModelProvider).mockClear();
    vi.mocked(getConnection).mockClear();

    const restarted = createAgentService(host());
    await restarted.handle({ target: "agent", type: "stop", id: run.id });
    expect(await status(restarted)).toMatchObject({ id: run.id, status: "stopped" });
    expect(session[RUN_KEY]).toMatchObject({ id: run.id, status: "stopped" });
    expect(session).not.toHaveProperty(PLANNING_KEY);
    expect(getConnection).not.toHaveBeenCalled();
    expect(createModelProvider).not.toHaveBeenCalled();
    await expect(reply(restarted, run.id, "The admin account")).rejects.toThrow("agent-not-active");
    expect(seen).toHaveLength(1);
  });

  it("drops a waiting run stopped while it is being revived", async () => {
    answers.push(question("Which account should the video use?"));
    const original = createAgentService(host());
    const run = RunSchema.parse(await original.handle(planMessage()));
    await saved("question");
    const connection = deferred<Awaited<ReturnType<typeof getConnection>>>();
    vi.mocked(getConnection).mockClear();
    vi.mocked(getConnection).mockImplementationOnce(() => connection.promise);

    const restarted = createAgentService(host());
    const replying = reply(restarted, run.id, "The admin account");
    await vi.waitFor(() => expect(getConnection).toHaveBeenCalledOnce());
    await restarted.handle({ target: "agent", type: "stop", id: run.id });
    connection.resolve({ provider: "openai", model: "test-model", apiKey: "test-key" });
    await expect(replying).rejects.toThrow("agent-stopped");
    expect(await status(restarted)).toMatchObject({ id: run.id, status: "stopped" });
    expect(session).not.toHaveProperty(PLANNING_KEY);
    expect(seen).toHaveLength(1);

    // Nothing left behind blocks the next run.
    const next = await plan(restarted);
    await restarted.handle({ target: "agent", type: "stop", id: next.id });
  });
});

describe("worker keepalive", () => {
  it("keeps the worker awake while the AI answers, and stops when the answer ends or fails", async () => {
    // Only the keepalive's interval is fake, so the service's own deadlines run as usual.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const plan = deferred<Turn>();
    modelTurn.mockImplementationOnce(() => plan.promise);
    const service = createAgentService(host());
    const run = RunSchema.parse(await service.handle(planMessage()));
    expect(vi.getTimerCount()).toBe(1);
    // Chrome ends a worker after 30 s with no extension call; a plan may take longer.
    vi.advanceTimersByTime(60_000);
    expect(getPlatformInfo).toHaveBeenCalledTimes(3);
    plan.resolve(proposal());
    await settled(service, "approval");
    // Waiting for the person needs no worker: a restart revives the run.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    vi.advanceTimersByTime(60_000);
    expect(getPlatformInfo).toHaveBeenCalledTimes(3);

    const refusal = deferred<null>();
    modelTurn.mockImplementationOnce(async () => {
      await refusal.promise;
      throw new ModelError("model-auth");
    });
    await reply(service, run.id, "Skip the profile tab");
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(20_000);
    expect(getPlatformInfo).toHaveBeenCalledTimes(4);
    refusal.resolve(null);
    expect(await settled(service, "failed")).toMatchObject({ error: "model-auth" });
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    vi.advanceTimersByTime(60_000);
    expect(getPlatformInfo).toHaveBeenCalledTimes(4);
  });
});
