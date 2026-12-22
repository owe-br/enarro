import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MCP_DEFAULT_PORT,
  MCP_FEATURE_STATUS_HOLD,
  MCP_PROTOCOL_VERSION,
  McpBrowserMessageSchema,
  decodeMcpChunk,
  type McpBrokerInfo,
  type McpBrowserMessage,
  type McpHold,
  type McpProviderInfo,
  type McpServerMessage,
} from "@enarro/shared";
import type { AgentRun } from "../../shared/agent.ts";
import type { JournalEntry, Recording } from "../../shared/protocol.ts";
import { MCP_BRIDGE_ALARM, createMcpClient, type McpClientHost, type McpSocket } from "./client.ts";

const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
const OUTPUT_DIR = "/private/enarro/recordings";

class FakeSocket implements McpSocket {
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly textSent: McpBrowserMessage[] = [];
  readonly binarySent: Uint8Array[] = [];
  closed = false;

  constructor(readonly url: string) {}

  send(data: string | Uint8Array<ArrayBuffer>): void {
    if (typeof data === "string")
      this.textSent.push(McpBrowserMessageSchema.parse(JSON.parse(data)));
    else this.binarySent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  receive(message: McpServerMessage | Record<string, unknown>): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close"));
  }
}

function makeBrokerInfo(overrides: Partial<McpBrokerInfo> = {}): McpBrokerInfo {
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    brokerId: crypto.randomUUID(),
    port: MCP_DEFAULT_PORT,
    extensionId: EXTENSION_ID,
    maxChunkBytes: 4,
    maxRecordingBytes: 1024,
    outputDirectory: OUTPUT_DIR,
    ...overrides,
  };
}

function makeRun(id: string, mcpRequestId: string, overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id,
    mcpRequestId,
    recordingId: id,
    status: "complete",
    draft: {
      goal: "Show invite flow",
      instructions: "",
      language: "en",
      allowedOrigins: ["https://example.test"],
    },
    title: "Invite",
    plan: ["Click invite"],
    setup: [],
    captions: [],
    consequentialSteps: [],
    tabId: 1,
    source: null,
    startedAt: 1_000,
    updatedAt: 1_000,
    turns: 1,
    inputTokens: 10,
    outputTokens: 10,
    usageUnknown: false,
    chat: [],
    pending: null,
    message: "Done",
    error: null,
    errorDetail: null,
    ...overrides,
  };
}

function makeRecording(id: string, bytes: number, overrides: Partial<Recording> = {}): Recording {
  return {
    id,
    title: "Invite",
    status: "complete",
    source: "tab",
    tabId: 1,
    startedAt: 1000,
    endedAt: 2000,
    durationMs: 1000,
    bytes,
    mimeType: "video/mp4",
    error: null,
    language: "en",
    ...overrides,
  } as Recording;
}

interface Harness {
  local: Record<string, unknown>;
  session: Record<string, unknown>;
  sockets: FakeSocket[];
  alarmsCreated: { name: string; info: chrome.alarms.AlarmCreateInfo }[];
  alarmsCleared: string[];
  fireAlarm: (name: string) => void;
  setFailSessionWrite: (fail: boolean) => void;
  setRun: (run: AgentRun | null) => void;
  setJournal: (entries: JournalEntry[]) => void;
  setRecording: (rec: Recording | undefined) => void;
  setBlob: (blob: Blob) => void;
  host: McpClientHost;
  client: ReturnType<typeof createMcpClient>;
  connectBroker: (
    broker?: McpBrokerInfo,
    autonomous?: boolean,
  ) => Promise<{ socket: FakeSocket; broker: McpBrokerInfo }>;
}

function setup(
  initialLocal: Record<string, unknown> = {},
  initialSession: Record<string, unknown> = {},
): Harness {
  const local: Record<string, unknown> = structuredClone(initialLocal);
  const session: Record<string, unknown> = structuredClone(initialSession);
  const sockets: FakeSocket[] = [];
  const alarmsCreated: { name: string; info: chrome.alarms.AlarmCreateInfo }[] = [];
  const alarmsCleared: string[] = [];
  const alarmListeners: ((alarm: chrome.alarms.Alarm) => void)[] = [];
  let failSessionWrite = false;
  let currentRun: AgentRun | null = null;
  let currentRecording: Recording | undefined;
  let currentBlob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], { type: "video/mp4" });

  vi.stubGlobal("chrome", {
    runtime: {
      id: EXTENSION_ID,
      getManifest: () => ({ version: "0.1.2" }),
    },
    alarms: {
      create: (name: string, info: chrome.alarms.AlarmCreateInfo) => {
        alarmsCreated.push({ name, info });
        return Promise.resolve();
      },
      clear: (name: string) => {
        alarmsCleared.push(name);
        return Promise.resolve(true);
      },
      onAlarm: {
        addListener: (fn: (alarm: chrome.alarms.Alarm) => void) => {
          alarmListeners.push(fn);
        },
      },
    },
    storage: {
      local: {
        setAccessLevel: () => Promise.resolve(),
        get: (key: string) => Promise.resolve({ [key]: local[key] }),
        set: (patch: Record<string, unknown>) => {
          Object.assign(local, structuredClone(patch));
          return Promise.resolve();
        },
      },
      session: {
        setAccessLevel: () => Promise.resolve(),
        get: (key: string) => Promise.resolve({ [key]: session[key] }),
        set: (patch: Record<string, unknown>) => {
          if (failSessionWrite) return Promise.reject(new Error("quota"));
          Object.assign(session, structuredClone(patch));
          return Promise.resolve();
        },
      },
    },
  });

  let journal: JournalEntry[] = [];
  const providerInfo: McpProviderInfo = {
    mode: "own-key",
    ready: true,
    provider: "openai",
    model: "gpt-5",
    auth: "key",
    activeRecording: false,
  };

  const host: McpClientHost = {
    getRun: () => Promise.resolve(currentRun),
    getSavedRun: () => Promise.resolve(currentRun),
    getJournal: () => Promise.resolve(journal),
    cancelPlan: vi.fn(() => Promise.resolve()),
    stopRun: vi.fn(() => Promise.resolve()),
    getRecording: () => Promise.resolve(currentRecording),
    getBlob: () => Promise.resolve(currentBlob),
    planVideo: () => Promise.resolve(null),
    getProviderInfo: vi.fn(() => Promise.resolve(providerInfo)),
    notify: vi.fn(),
    socketFactory: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    listening: vi.fn((_port: number) => Promise.resolve(true)),
  };

  const client = createMcpClient(host);

  // The older cases cover the flow where the person presses each step, so the switch is off there.
  async function connectBroker(broker = makeBrokerInfo(), autonomous = false) {
    await client.handleUi({
      target: "mcp",
      type: "set-config",
      enabled: true,
      port: broker.port,
      autonomous,
    });
    const socket = sockets.at(-1);
    if (!socket) throw new Error("Expected outbound socket");
    socket.open();
    expect(socket.textSent.at(-1)).toEqual({
      type: "hello",
      protocolVersion: MCP_PROTOCOL_VERSION,
      extensionId: EXTENSION_ID,
      version: "0.1.2",
    });
    socket.receive({ type: "hello-accepted", ...broker });
    await vi.waitFor(async () => {
      expect((await client.state()).connection).toBe("connected");
    });
    return { socket, broker };
  }

  return {
    local,
    session,
    sockets,
    alarmsCreated,
    alarmsCleared,
    fireAlarm: (name) => {
      for (const listener of alarmListeners)
        listener({ name, scheduledTime: Date.now(), persistAcrossSessions: true });
    },
    setFailSessionWrite: (fail) => {
      failSessionWrite = fail;
    },
    setRun: (run) => {
      currentRun = run;
    },
    setJournal: (entries: JournalEntry[]) => {
      journal = entries;
    },
    setRecording: (rec) => {
      currentRecording = rec;
    },
    setBlob: (blob) => {
      currentBlob = blob;
    },
    host,
    client,
    connectBroker,
  };
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MCP extension client v2", () => {
  it("starts disabled with zero sockets and zero alarms, and reconciles cleanly when toggled", async () => {
    const h = setup();
    h.client.start();
    await vi.waitFor(async () => expect((await h.client.state()).connection).toBe("disabled"));
    expect(h.sockets).toHaveLength(0);
    expect(h.alarmsCreated).toHaveLength(0);

    const { socket } = await h.connectBroker();
    expect(h.alarmsCreated.at(-1)).toEqual({
      name: MCP_BRIDGE_ALARM,
      info: { periodInMinutes: 0.5 },
    });
    expect((await h.client.state()).outputDirectory).toBe(OUTPUT_DIR);

    // Alarm while connected sends a keepalive pong without opening a second socket.
    h.fireAlarm(MCP_BRIDGE_ALARM);
    await vi.waitFor(() => expect(socket.textSent.some((m) => m.type === "pong")).toBe(true));
    expect(h.sockets).toHaveLength(1);

    // Turning off clears the alarm and closes the socket cleanly.
    const next = await h.client.handleUi({
      target: "mcp",
      type: "set-config",
      enabled: false,
      port: MCP_DEFAULT_PORT,
      autonomous: false,
    });
    expect(next.enabled).toBe(false);
    expect(next.connection).toBe("disabled");
    expect(socket.closed).toBe(true);
    expect(h.alarmsCleared).toContain(MCP_BRIDGE_ALARM);
  });

  it("waits quietly on a refused port until the 30s alarm, and uses a 2s fast retry only after an established drop", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.client.start();
    await h.client.handleUi({
      target: "mcp",
      type: "set-config",
      enabled: true,
      port: MCP_DEFAULT_PORT,
      autonomous: false,
    });
    expect(h.sockets).toHaveLength(1);
    // Refused before opening -> calm waiting state, NO 2s retry loop.
    h.sockets[0]?.drop();
    expect((await h.client.state()).connection).toBe("waiting");
    expect((await h.client.state()).error).toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sockets).toHaveLength(1);

    // Alarm wakes and tries again.
    h.fireAlarm(MCP_BRIDGE_ALARM);
    await vi.waitFor(() => expect(h.sockets).toHaveLength(2));
    const broker = makeBrokerInfo();
    h.sockets[1]?.open();
    h.sockets[1]?.receive({ type: "hello-accepted", ...broker });
    await vi.waitFor(async () => expect((await h.client.state()).connection).toBe("connected"));

    // Established connection drops -> ONE fast 2s retry!
    h.sockets[1]?.drop();
    expect((await h.client.state()).connection).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.sockets).toHaveLength(3);
  });

  it("opens no socket while nothing listens on the port, so Chrome logs no refused connection", async () => {
    const h = setup();
    const listening = vi.fn((_port: number) => Promise.resolve(false));
    h.host.listening = listening;
    h.client.start();
    await h.client.handleUi({
      target: "mcp",
      type: "set-config",
      enabled: true,
      port: MCP_DEFAULT_PORT,
      autonomous: false,
    });
    expect(h.sockets).toHaveLength(0);
    expect(await h.client.state()).toMatchObject({ connection: "waiting", error: null });

    // An AI app opened: the next alarm finds the bridge and connects.
    listening.mockResolvedValue(true);
    h.fireAlarm(MCP_BRIDGE_ALARM);
    await vi.waitFor(() => expect(h.sockets).toHaveLength(1));
    expect(listening).toHaveBeenLastCalledWith(MCP_DEFAULT_PORT);
  });

  it("rejects commands before hello-accepted and mismatched broker extension IDs", async () => {
    const h = setup();
    await h.client.handleUi({
      target: "mcp",
      type: "set-config",
      enabled: true,
      port: MCP_DEFAULT_PORT,
      autonomous: false,
    });
    const socket = h.sockets[0];
    if (!socket) throw new Error("missing socket");
    socket.open();
    socket.receive({
      type: "hello-accepted",
      ...makeBrokerInfo({ extensionId: "p".repeat(32) }),
    });
    await vi.waitFor(async () => {
      const ui = await h.client.state();
      expect(ui.connection).toBe("error");
      expect(ui.error).toBe("protocol");
    });
    expect(socket.closed).toBe(true);
  });

  it("answers health-request with saved provider state", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const commandId = crypto.randomUUID();
    socket.receive({ type: "health-request", commandId });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "health-reply" && m.commandId === commandId),
      ).toEqual({
        type: "health-reply",
        commandId,
        ok: true,
        info: {
          mode: "own-key",
          ready: true,
          provider: "openai",
          model: "gpt-5",
          auth: "key",
          activeRecording: false,
        },
      }),
    );
  });

  it("isolates requests per clientId and cleans up unstarted drafts on close-client without stopping started runs", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const clientA = crypto.randomUUID();
    const clientB = crypto.randomUUID();
    const reqA = crypto.randomUUID();

    socket.receive({
      type: "request",
      clientId: clientA,
      commandId: crypto.randomUUID(),
      request: { requestId: reqA, goal: "Show billing", clientName: "Claude Code" },
    });
    await vi.waitFor(async () => expect((await h.client.state()).requests).toHaveLength(1));

    // Client B cannot inspect or stop Client A's request.
    const probeCmd = crypto.randomUUID();
    socket.receive({
      type: "status-request",
      clientId: clientB,
      commandId: probeCmd,
      requestId: reqA,
    });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "reply" && m.commandId === probeCmd),
      ).toMatchObject({ ok: false, error: { code: "request-not-found" } }),
    );

    // Closing Client A cancels its unstarted awaiting_user draft so Client B can send a request.
    const closeCmd = crypto.randomUUID();
    socket.receive({ type: "close-client", commandId: closeCmd, clientId: clientA });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "client-closed" && m.commandId === closeCmd),
      ).toEqual({ type: "client-closed", commandId: closeCmd, clientId: clientA }),
    );
    expect((await h.client.state()).requests[0]?.status.state).toBe("stopped");

    // Client B can now send a request and start recording; closing Client B must NOT stop an active run!
    const reqB = crypto.randomUUID();
    socket.receive({
      type: "request",
      clientId: clientB,
      commandId: crypto.randomUUID(),
      request: { requestId: reqB, goal: "Show settings", clientName: "Cursor" },
    });
    await vi.waitFor(async () => expect((await h.client.state()).requests).toHaveLength(2));
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId: reqB });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, reqB, { status: "running", recordingId: null }));
    await h.client.bindRun(reqB, runId);

    const closeB = crypto.randomUUID();
    socket.receive({ type: "close-client", commandId: closeB, clientId: clientB });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "client-closed" && m.commandId === closeB),
      ).toBeDefined(),
    );
    expect(h.host.stopRun).not.toHaveBeenCalled();
    expect(
      (await h.client.state()).requests.find((r) => r.request.requestId === reqB)?.status.state,
    ).toBe("running");
  });

  it.each([true, false])(
    "streams only the verified download after consent (plan captions: %s)",
    async (captioned) => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const clientId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const runId = crypto.randomUUID();

      socket.receive({
        type: "request",
        clientId,
        commandId: crypto.randomUUID(),
        request: { requestId, goal: "Record demo" },
      });
      await vi.waitFor(async () => expect((await h.client.state()).requests).toHaveLength(1));
      await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
      h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
      await h.client.bindRun(requestId, runId);

      // Finish the run with a 6-byte video (chunk size is 4 -> 2 chunks).
      h.setRun(
        makeRun(runId, requestId, {
          status: "complete",
          recordingId: runId,
          captions: captioned ? ["Invite"] : [],
        }),
      );
      h.setRecording(makeRecording(runId, captioned ? 100 : 6));
      if (captioned) {
        h.host.planVideo = () => Promise.resolve("pending");
        await h.client.refreshRun();
        expect((await h.client.state()).requests[0]?.status).toMatchObject({
          state: "running",
          exportAllowed: false,
        });
        const copy = await h.host.getBlob(runId);
        h.host.getBlob = () => Promise.reject(new Error("raw video must not be sent"));
        h.host.planVideo = () => Promise.resolve(copy);
      }
      await h.client.refreshRun();
      expect((await h.client.state()).requests[0]?.status.media?.bytes).toBe(6);

      // Without consent, export-request is refused.
      const deniedCmd = crypto.randomUUID();
      socket.receive({
        type: "export-request",
        clientId,
        commandId: deniedCmd,
        requestId,
        recordingId: runId,
      });
      await vi.waitFor(() =>
        expect(
          socket.textSent.find((m) => m.type === "reply" && m.commandId === deniedCmd),
        ).toMatchObject({ ok: false, error: { code: "consent-required" } }),
      );

      // Wrong destination folder is rejected.
      await expect(
        h.client.handleUi({
          target: "mcp",
          type: "allow-export",
          requestId,
          recordingId: runId,
          allowed: true,
          outputDirectory: "/wrong/folder",
        }),
      ).rejects.toThrow("mcp-export-changed");

      // Grant export for verified outputDirectory, then stream 2 chunks with ack-per-chunk.
      await h.client.handleUi({
        target: "mcp",
        type: "allow-export",
        requestId,
        recordingId: runId,
        allowed: true,
        outputDirectory: OUTPUT_DIR,
      });
      const exportCmd = crypto.randomUUID();
      socket.receive({
        type: "export-request",
        clientId,
        commandId: exportCmd,
        requestId,
        recordingId: runId,
      });
      await vi.waitFor(() =>
        expect(
          socket.textSent.find((m) => m.type === "export-begin" && m.commandId === exportCmd),
        ).toBeDefined(),
      );
      socket.receive({
        type: "export-ack",
        clientId,
        commandId: exportCmd,
        requestId,
        sequence: -1,
        receivedBytes: 0,
      });
      await vi.waitFor(() => expect(socket.binarySent).toHaveLength(1));
      const chunk0 = socket.binarySent[0];
      if (!chunk0) throw new Error("missing chunk 0");
      const frame0 = decodeMcpChunk(chunk0);
      expect(frame0?.sequence).toBe(0);
      expect(frame0?.payload).toEqual(Uint8Array.of(1, 2, 3, 4));
      // Must NOT send chunk 1 before chunk 0 is acked.
      expect(socket.binarySent).toHaveLength(1);

      socket.receive({
        type: "export-ack",
        clientId,
        commandId: exportCmd,
        requestId,
        sequence: 0,
        receivedBytes: 4,
      });
      await vi.waitFor(() => expect(socket.binarySent).toHaveLength(2));
      const chunk1 = socket.binarySent[1];
      if (!chunk1) throw new Error("missing chunk 1");
      const frame1 = decodeMcpChunk(chunk1);
      expect(frame1?.sequence).toBe(1);
      expect(frame1?.payload).toEqual(Uint8Array.of(5, 6));

      socket.receive({
        type: "export-ack",
        clientId,
        commandId: exportCmd,
        requestId,
        sequence: 1,
        receivedBytes: 6,
      });
      await vi.waitFor(() =>
        expect(
          socket.textSent.find((m) => m.type === "export-finish" && m.commandId === exportCmd),
        ).toBeDefined(),
      );
      socket.receive({
        type: "export-result",
        clientId,
        commandId: exportCmd,
        requestId,
        ok: true,
        bytes: 6,
        sha256: "a".repeat(64),
      });
      await vi.waitFor(async () => {
        const entry = (await h.client.state()).requests[0];
        expect(entry?.exportState).toBe("saved");
        expect(entry?.status.exportAllowed).toBe(false);
      });
    },
  );

  it.each(["takeover", "failed"] as const)(
    "reports the original run's %s after the worker restarts",
    async (status) => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const requestId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      socket.receive({
        type: "request",
        clientId: crypto.randomUUID(),
        commandId: crypto.randomUUID(),
        request: { requestId, goal: "Show the account" },
      });
      await vi.waitFor(async () => expect((await h.client.state()).requests).toHaveLength(1));
      await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
      h.setRun(makeRun(runId, requestId, { status: "running", recordingId: null }));
      await h.client.bindRun(requestId, runId);
      const after = setup(h.local, h.session);
      after.setRun(
        makeRun(runId, requestId, {
          status,
          plan: ["private"],
          planStep: 1,
          error: status === "failed" ? "agent-interrupted" : null,
          errorDetail: "private",
          notice: { kind: "agent-help", blocker: "control-unavailable" },
          videoClock: { paused: true, at: 1001, elapsedMs: 1 },
        }),
      );
      const entry = (await after.client.state()).requests[0];
      expect(entry?.status.state).toBe(status);
      expect(entry?.selected).toBe(status === "takeover");
      expect(entry?.status.exportAllowed).toBe(false);
      if (status === "failed") {
        expect(entry?.status.error?.code).toBe("agent-interrupted");
        expect(entry?.status.error?.message).toContain("Video step 1 of 1");
      }
      expect(JSON.stringify(entry?.status)).not.toContain("private");
    },
  );

  it("lets the app save a video the run finished while the worker was away", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const requestId = crypto.randomUUID();
    socket.receive({
      type: "request",
      clientId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      request: { requestId, goal: "Show the account" },
    });
    await vi.waitFor(async () => expect((await h.client.state()).requests).toHaveLength(1));
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(makeRun(runId, requestId, { status: "running", recordingId: runId }));
    h.setRecording(makeRecording(runId, 0, { status: "recording" }));
    await h.client.refreshRun();
    const after = setup(h.local, h.session);
    after.setRun(makeRun(runId, requestId, { status: "complete", recordingId: runId }));
    after.setRecording(makeRecording(runId, 4_100_000));
    expect((await after.client.state()).requests[0]?.status.state).not.toBe("failed");
    await after.client.refreshRun();
    const entry = (await after.client.state()).requests[0];
    expect(entry?.status.state).toBe("complete");
    expect(entry?.status.error).toBeUndefined();
  });

  describe("a plan whose AI app went away", () => {
    async function waitingPlan(h: Harness, socket: FakeSocket) {
      const clientId = crypto.randomUUID();
      const requestId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      await ask(h, socket, clientId, requestId);
      await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
      h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
      await h.client.bindRun(requestId, runId);
      return { clientId, requestId, runId };
    }

    async function ask(h: Harness, socket: FakeSocket, clientId: string, requestId: string) {
      const commandId = crypto.randomUUID();
      socket.receive({
        type: "request",
        clientId,
        commandId,
        request: { requestId, goal: "Show settings" },
      });
      return vi.waitFor(() => {
        const reply = socket.textSent.find((m) => m.type === "reply" && m.commandId === commandId);
        if (!reply) throw new Error("No reply yet");
        return reply;
      });
    }

    async function close(socket: FakeSocket, clientId: string) {
      const commandId = crypto.randomUUID();
      socket.receive({ type: "close-client", commandId, clientId });
      await vi.waitFor(() =>
        expect(
          socket.textSent.find((m) => m.type === "client-closed" && m.commandId === commandId),
        ).toBeDefined(),
      );
    }

    const entryOf = async (h: Harness, requestId: string) =>
      (await h.client.state()).requests.find((item) => item.request.requestId === requestId);

    it("still runs: the yes is for the plan, not for the connection", async () => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const { clientId, requestId, runId } = await waitingPlan(h, socket);

      await close(socket, clientId);
      expect(await entryOf(h, requestId)).toMatchObject({
        owned: false,
        status: { state: "approval", exportAllowed: false },
      });
      await expect(h.client.assertRunConsent(requestId, runId)).resolves.toBeUndefined();

      socket.close();
      await expect(h.client.assertRunConsent(requestId, runId)).resolves.toBeUndefined();
      await expect(h.client.assertRunConsent(requestId, crypto.randomUUID())).rejects.toThrow(
        "mcp-request-used",
      );

      await h.client.handleUi({ target: "mcp", type: "cancel-request", requestId });
      await expect(h.client.assertRunConsent(requestId, runId)).rejects.toThrow("mcp-request-used");
    });

    it("follows its run when another bridge takes over", async () => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const { requestId, runId } = await waitingPlan(h, socket);
      socket.close();
      await h.connectBroker(makeBrokerInfo());
      expect(await entryOf(h, requestId)).toMatchObject({
        owned: false,
        status: { state: "approval" },
      });
      h.setRun(makeRun(runId, requestId, { status: "running", recordingId: null }));
      await h.client.refreshRun();
      expect((await entryOf(h, requestId))?.status.state).toBe("running");
      await expect(h.client.assertRunConsent(requestId, runId)).resolves.toBeUndefined();
    });

    it("keeps waiting after the worker restarts, for the same AI app", async () => {
      const h = setup();
      const { socket, broker } = await h.connectBroker();
      const { requestId, runId } = await waitingPlan(h, socket);
      const restarted = setup(h.local, h.session);
      restarted.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
      await restarted.connectBroker(broker);
      expect(await entryOf(restarted, requestId)).toMatchObject({
        owned: true,
        selected: true,
        status: { state: "approval" },
      });
      await expect(restarted.client.assertRunConsent(requestId, runId)).resolves.toBeUndefined();
    });

    it("gives its place to the next request, and a plan an AI app still follows does not", async () => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const { clientId, requestId, runId } = await waitingPlan(h, socket);
      const other = crypto.randomUUID();
      expect(await ask(h, socket, other, crypto.randomUUID())).toMatchObject({
        ok: false,
        error: { code: "session-busy" },
      });
      expect(h.host.stopRun).not.toHaveBeenCalled();

      await close(socket, clientId);
      expect(await ask(h, socket, other, crypto.randomUUID())).toMatchObject({ ok: true });
      expect(h.host.stopRun).toHaveBeenCalledExactlyOnceWith(runId);
      expect((await entryOf(h, requestId))?.status.state).toBe("stopped");
    });

    it("gives its place even when a reload of Enarro forgot the request", async () => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const forgotten = crypto.randomUUID();
      h.setRun(makeRun(crypto.randomUUID(), forgotten, { status: "approval", recordingId: null }));
      expect(await ask(h, socket, crypto.randomUUID(), crypto.randomUUID())).toMatchObject({
        ok: true,
      });
      expect(h.host.cancelPlan).toHaveBeenCalledExactlyOnceWith(forgotten);
    });

    it("never gives up a video that records", async () => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const { clientId, requestId, runId } = await waitingPlan(h, socket);
      h.setRun(makeRun(runId, requestId, { status: "running", recordingId: null }));
      await h.client.refreshRun();
      await close(socket, clientId);
      expect(await ask(h, socket, crypto.randomUUID(), crypto.randomUUID())).toMatchObject({
        ok: false,
        error: { code: "session-busy" },
      });
      expect(h.host.stopRun).not.toHaveBeenCalled();
    });
  });

  it("marks unfinished requests failed on worker restart and fails closed on storage write errors", async () => {
    const broker = makeBrokerInfo();
    const requestId = crypto.randomUUID();
    const h = setup(
      { "enarro-mcp-config": { enabled: true, port: MCP_DEFAULT_PORT } },
      {
        "enarro-mcp-requests": [
          {
            request: { requestId, goal: "In flight before restart" },
            owner: {
              brokerId: broker.brokerId,
              clientId: crypto.randomUUID(),
              port: MCP_DEFAULT_PORT,
              extensionId: EXTENSION_ID,
            },
            selected: true,
            stopping: false,
            exportState: "sending",
            sentBytes: 12,
            status: {
              requestId,
              revision: 2,
              state: "running",
              message: "Recording",
              exportAllowed: true,
            },
          },
        ],
      },
    );
    const ui = await h.client.state();
    expect(ui.requests[0]?.status.state).toBe("failed");
    expect(ui.requests[0]?.status.exportAllowed).toBe(false);
    expect(ui.requests[0]?.exportState).toBe("failed");
    expect(ui.requests[0]?.selected).toBe(false);

    h.setFailSessionWrite(true);
    const { socket } = await h.connectBroker();
    socket.receive({
      type: "request",
      clientId: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      request: { requestId: crypto.randomUUID(), goal: "Storage will fail" },
    });
    await vi.waitFor(async () => {
      const failed = await h.client.state();
      expect(failed.connection).toBe("error");
      expect(failed.error).toBe("storage");
    });
  });
});

describe("recording without asking", () => {
  async function arrive(socket: FakeSocket) {
    const clientId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    socket.receive({
      type: "request",
      clientId,
      commandId,
      request: { requestId, goal: "Record demo", site: "https://example.test/" },
    });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "reply" && m.commandId === commandId),
      ).toBeDefined(),
    );
    return { clientId, requestId };
  }

  it("hands planning the AI app's steps with the ones that act for the user", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const requestId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const steps = ["Open the app", "Sign in with Facebook", "Click Allow"];
    socket.receive({
      type: "request",
      clientId: crypto.randomUUID(),
      commandId,
      request: {
        requestId,
        goal: "Show the Facebook login for App Review",
        site: "https://example.test/",
        title: "Facebook login",
        steps,
        consequentialSteps: [3, 2],
        capture: "screen",
      },
    });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "reply" && m.commandId === commandId),
      ).toMatchObject({ ok: true }),
    );
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    // The background builds the plan from this; the marked steps then run without asking.
    expect(await h.client.assertCanPlan(requestId)).toMatchObject({
      steps,
      consequentialSteps: [3, 2],
      capture: "screen",
    });
  });

  it("keeps an AI app's demo sign-in for Start and shows pages only its site and account", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const requestId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const logins = [
      { site: "example.test", username: "demo@example.test", password: "demo-secret" },
    ];
    socket.receive({
      type: "request",
      clientId: crypto.randomUUID(),
      commandId,
      request: { requestId, goal: "Sign in to the demo", site: "https://example.test/", logins },
    });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "reply" && m.commandId === commandId),
      ).toMatchObject({ ok: true }),
    );
    const view = await h.client.state();
    expect(view.requests[0]?.request.logins).toEqual([
      { site: "example.test", username: "demo@example.test" },
    ]);
    expect(JSON.stringify(view)).not.toContain("demo-secret");
    expect(await h.client.appLogins(requestId)).toEqual(logins);
    expect(await h.client.appLogins(crypto.randomUUID())).toEqual([]);
  });

  it("is on by default, also for a bridge saved before the switch existed", async () => {
    expect((await setup().client.state()).autonomous).toBe(true);
    const saved = setup({ "enarro-mcp-config": { enabled: false, port: MCP_DEFAULT_PORT } });
    expect((await saved.client.state()).autonomous).toBe(true);
  });

  it("leaves each step to the person when the switch is off", async () => {
    const h = setup();
    const begin = vi.fn(() => Promise.resolve());
    const startRun = vi.fn(() => Promise.resolve());
    h.host.begin = begin;
    h.host.startRun = startRun;
    const { socket } = await h.connectBroker(undefined, false);
    const { requestId } = await arrive(socket);
    expect(begin).not.toHaveBeenCalled();
    const [entry] = (await h.client.state()).requests;
    expect(entry?.autonomous).toBe(false);

    const runId = crypto.randomUUID();
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    await h.client.refreshRun();
    expect(startRun).not.toHaveBeenCalled();

    h.setRun(makeRun(runId, requestId, { status: "complete", recordingId: runId }));
    h.setRecording(makeRecording(runId, 6));
    await h.client.refreshRun();
    const done = (await h.client.state()).requests[0]?.status;
    expect(done?.state).toBe("complete");
    expect(done?.exportAllowed).toBe(false);
  });

  it("leaves the save to the person when Enarro typed a password while recording", async () => {
    const h = setup();
    h.host.begin = vi.fn(() => Promise.resolve());
    h.host.startRun = vi.fn(() => Promise.resolve());
    const { socket } = await h.connectBroker(undefined, true);
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(
      makeRun(runId, requestId, { status: "complete", recordingId: runId, passwordRecorded: true }),
    );
    h.setRecording(makeRecording(runId, 6));
    await h.client.refreshRun();
    const entry = (await h.client.state()).requests[0];
    expect(entry?.status).toMatchObject({ state: "complete", exportAllowed: false });
    expect(entry?.status.message).toContain("typed a password while it recorded");
    expect(entry?.passwordRecorded).toBe(true);
    // Turning the switch off and on again, which gives other videos their OK back, doesn't either.
    for (const autonomous of [false, true])
      await h.client.handleUi({
        target: "mcp",
        type: "set-config",
        enabled: true,
        port: MCP_DEFAULT_PORT,
        autonomous,
      });
    expect((await h.client.state()).requests[0]?.status.exportAllowed).toBe(false);
  });

  it("holds a supplied sensitive plan for review, even after the plan changes", async () => {
    const h = setup();
    const startRun = vi.fn(() => Promise.resolve());
    h.host.startRun = startRun;
    const { socket } = await h.connectBroker(undefined, true);
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    const approval = { status: "approval", recordingId: null } as const;
    h.setRun(makeRun(runId, requestId, { ...approval, consequentialSteps: [1] }));
    await h.client.bindRun(requestId, runId);
    await h.client.refreshRun();
    const message = (await h.client.state()).requests[0]?.status.message;
    expect(message).toContain("whole plan once");
    expect(message).toContain("uncheck steps");
    expect(message).toContain("Approve plan and record");
    expect(startRun).not.toHaveBeenCalled();
    h.setRun(makeRun(runId, requestId, approval));
    await h.client.refreshRun();
    expect(startRun).not.toHaveBeenCalled();
  });

  it("begins, presses Start once and lets the AI app save the video when the switch is on", async () => {
    const h = setup();
    const begin = vi.fn(() => Promise.resolve());
    const startRun = vi.fn(() => Promise.resolve());
    const moved = vi.fn();
    h.host.begin = begin;
    h.host.startRun = startRun;
    h.host.moved = moved;
    const { socket } = await h.connectBroker(undefined, true);
    const { clientId, requestId } = await arrive(socket);
    await vi.waitFor(() => expect(begin).toHaveBeenCalledWith(requestId));
    expect(await h.client.unattendedRequest(requestId)).toMatchObject({ requestId });
    // A request the broker sends again never begins again.
    socket.receive({
      type: "request",
      clientId,
      commandId: crypto.randomUUID(),
      request: { requestId, goal: "Record demo", site: "https://example.test/" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(begin).toHaveBeenCalledTimes(1);

    // The background presses what the person would: use the request, plan, bind.
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    expect(await h.client.unattendedRequest(requestId)).toBeNull();
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
    await h.client.refreshRun();
    expect(startRun).toHaveBeenCalledTimes(1);
    expect((await h.client.state()).requests[0]?.status.message).toContain("The plan is ready");

    h.setRun(
      makeRun(runId, requestId, {
        status: "running",
        recordingId: runId,
        plan: ["Open settings", "Pick Dark"],
        planStep: 2,
      }),
    );
    h.setRecording(makeRecording(runId, 6, { status: "recording" }));
    await h.client.refreshRun();
    // The calling app can follow the plan as the AI reports each step.
    expect((await h.client.state()).requests[0]?.status.message).toMatch(/Step 2 of 2: Pick Dark$/);
    h.setRun(makeRun(runId, requestId, { status: "complete", recordingId: runId }));
    h.setRecording(makeRecording(runId, 6));
    await h.client.refreshRun();
    expect(moved).toHaveBeenCalledWith(
      expect.objectContaining({ requestId }),
      "approval",
      "running",
      expect.objectContaining({ id: runId }),
    );
    expect(moved).toHaveBeenLastCalledWith(
      expect.objectContaining({ requestId }),
      "running",
      "complete",
      expect.objectContaining({ id: runId, status: "complete" }),
    );
    const done = (await h.client.state()).requests[0]?.status;
    expect(done?.state).toBe("complete");
    expect(done?.exportAllowed).toBe(true);

    // save_recording goes through with no prompt.
    const exportCmd = crypto.randomUUID();
    socket.receive({
      type: "export-request",
      clientId,
      commandId: exportCmd,
      requestId,
      recordingId: runId,
    });
    await vi.waitFor(() =>
      expect(
        socket.textSent.find((m) => m.type === "export-begin" && m.commandId === exportCmd),
      ).toBeDefined(),
    );

    // Turning the switch off takes the automatic OK back for a video not saved yet.
    const off = await h.client.handleUi({
      target: "mcp",
      type: "set-config",
      enabled: true,
      port: MCP_DEFAULT_PORT,
      autonomous: false,
    });
    expect(off.requests[0]?.status.exportAllowed).toBe(false);
    expect(off.requests[0]?.autonomous).toBe(false);
  });

  it("says a start nobody clicked waits for the person to allow the plan's sites", async () => {
    const h = setup();
    h.host.begin = vi.fn(() => Promise.resolve());
    h.host.startRun = vi.fn(() => Promise.resolve());
    const { socket } = await h.connectBroker(undefined, true);
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    await vi.waitFor(() => expect(h.host.startRun).toHaveBeenCalledTimes(1));
    h.setRun(
      makeRun(runId, requestId, {
        status: "approval",
        recordingId: null,
        error: "browser-site-access",
        errorDetail: "Chrome has not let Enarro open www.instagram.com yet.",
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.message).toContain("press Start recording in Enarro and choose Allow");
    expect(status?.error).toEqual({
      code: "browser-site-access",
      message: "Chrome has not let Enarro open www.instagram.com yet.",
    });
  });

  it("sends a hold only to a broker that reads it, and drops it once the chat takes the request", async () => {
    const h = setup();
    h.host.begin = vi.fn(() => Promise.resolve());
    const { socket } = await h.connectBroker(undefined, true);
    const { requestId } = await arrive(socket);
    await h.client.hold(requestId, { reason: "no-ai" });
    const statuses = () => socket.textSent.filter((m) => m.type === "status");
    // An older broker closes the connection on a field it does not know.
    expect(statuses().at(-1)?.status.message).toContain("no AI ready");
    expect(statuses().some((m) => m.status.hold)).toBe(false);

    // The chat's Plan this video takes it: the AI app stops reading the reason it waited.
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    expect(statuses().at(-1)?.status.message).toBe(
      "Enarro is getting this request ready on its own.",
    );
    // A begin woken by that click's own site grant sees the chat's run: not another video.
    expect(await h.client.hold(requestId, { reason: "busy" })).toBe(false);
    const taken = (await h.client.state()).requests[0];
    expect(taken?.selected).toBe(true);
    expect(taken?.hold).toBeUndefined();
    // A begin that failed after taking it gives it back.
    expect(await h.client.hold(requestId, { reason: "failed" })).toBe(true);
    expect((await h.client.state()).requests[0]?.selected).toBe(false);
  });

  it("reports a planning timeout on the existing wire contract and clears it on retry", async () => {
    const h = setup();
    const { socket } = await h.connectBroker(
      makeBrokerInfo({ features: [MCP_FEATURE_STATUS_HOLD] }),
      true,
    );
    const { requestId } = await arrive(socket);
    const hold = { reason: "failed", cause: "browser-timeout" } as const;
    expect(await h.client.hold(requestId, hold)).toBe(true);
    expect((await h.client.state()).requests[0]?.hold).toEqual(hold);
    const latest = () => socket.textSent.filter((m) => m.type === "status").at(-1)?.status;
    expect(latest()?.hold).toEqual({ reason: "failed" });
    expect(latest()?.error?.code).toBe("browser-timeout");
    expect(latest()?.message).toContain("60 seconds");
    expect(latest()?.message).toContain("Do not resend");
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    expect(latest()?.error).toBeUndefined();
    expect(latest()?.hold).toBeUndefined();
  });

  it("names the setup step while Enarro prepares, before the recording starts", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(
      makeRun(runId, requestId, {
        status: "running",
        recordingId: null,
        preparing: true,
        setup: ["Sign in to the app", "Sign in to Instagram"],
        plan: ["Open settings"],
        planStep: 2,
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.state).toBe("running");
    expect(status?.message).toBe(
      "Enarro is preparing before the recording starts. Nothing is recorded yet. Setup step 2 of 2: Sign in to Instagram",
    );
  });

  it("distinguishes a setup handoff from approval, listing actions but not the agent's message", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const id = crypto.randomUUID();
    h.setRun(makeRun(id, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, id);
    h.setRun(
      makeRun(id, requestId, {
        status: "takeover",
        preparing: true,
        recordingId: null,
        controlTabId: 2,
        setup: ["Check the private account"],
        planStep: 1,
        deadlineAt: Date.UTC(2026, 0, 1, 12),
        message: "private page contents",
        notice: { kind: "agent-help", blocker: "account-unverified" },
        setupLog: [
          {
            id: crypto.randomUUID(),
            recordingId: id,
            atMs: 0,
            durationMs: 25,
            kind: "navigate",
            outcome: "ok",
            error: null,
            label: "private label",
            url: "https://example.test/private",
          },
        ],
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.message).toContain("expires at 2026-01-01T12:00:00.000Z");
    expect(status?.message).toContain("already approved");
    expect(status?.message).toContain("another run tab");
    expect(status?.message).toContain("Last setup action: navigate (ok)");
    expect(status?.message).toContain("could not verify the active account");
    expect(status?.message).toContain("Nothing is recorded yet.");
    expect(status?.message).toContain("Setup step 1 of 1");
    // The action log names controls and pages, as the panel does. The agent's words stay out.
    expect(status?.message).toContain(
      'navigate ok "private label" on https://example.test/private',
    );
    expect(status?.message).not.toContain("private page contents");
    expect(status?.message).not.toContain("Check the private account");
  });

  it("reports the actual video clock on a blocked step and a request for approval", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const id = crypto.randomUUID();
    h.setRun(makeRun(id, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, id);
    for (const [blocker, paused, reason] of [
      ["account-unavailable", true, "selector did not list"],
      ["control-unavailable", true, "No browser error was reported"],
      ["approval", false, "outside the approved plan"],
    ] as const) {
      h.setRun(
        makeRun(id, requestId, {
          status: "takeover",
          message: "private page contents",
          notice: { kind: "agent-help", blocker },
          videoClock: { paused, at: 2_000, elapsedMs: 1_000 },
        }),
      );
      await h.client.refreshRun();
      const message = (await h.client.state()).requests[0]?.status.message;
      expect(message).not.toContain("private");
      expect(message).toContain(reason);
      expect(message).toContain(paused ? "Recording is paused." : "Recording continues.");
    }
    h.setRun(
      makeRun(id, requestId, {
        status: "takeover",
        notice: { kind: "agent-help", blocker: "outcome-unknown", pressIssue: "moved" },
        message: "private page contents",
        preparing: true,
        planStep: 1,
        setup: ["private setup"],
      }),
    );
    await h.client.refreshRun();
    const checked = (await h.client.state()).requests[0]?.status.message;
    expect(checked).toContain("withheld release (moved)");
    expect(checked).toContain("Do not repeat the click");
    expect(checked).not.toContain("private");
  });

  it.each([
    ["agent-setup-missing", "did not find the required item"],
    ["agent-setup-unreadable", "could not read enough"],
  ] as const)(
    "reports a planned stop (%s) separately from unsent attempts and help",
    async (setupCause, explanation) => {
      const h = setup();
      const { socket } = await h.connectBroker();
      const { requestId } = await arrive(socket);
      await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
      const id = crypto.randomUUID();
      h.setRun(makeRun(id, requestId, { status: "approval", recordingId: null }));
      await h.client.bindRun(requestId, id);
      h.setRun(
        makeRun(id, requestId, {
          status: "takeover",
          recordingId: null,
          preparing: true,
          notice: {
            kind: "agent-help",
            blocker: "control-unavailable",
            controlIssue: "stale",
            controlAttempts: 3,
          },
          message: "private contents",
        }),
      );
      await h.client.refreshRun();
      expect((await h.client.state()).requests[0]?.status.message).toContain(
        "3 attempts were blocked before execution",
      );
      h.setRun(
        makeRun(id, requestId, {
          status: "stopped",
          recordingId: null,
          error: "agent-setup-stopped",
          setupCause,
          errorDetail: "private diagnostic",
          message: "private chat",
          planStep: 2,
          setup: ["Open", "Check private page"],
        }),
      );
      await h.client.refreshRun();
      const status = (await h.client.state()).requests[0]?.status;
      expect(status).toMatchObject({
        state: "stopped",
        exportAllowed: false,
        error: { code: setupCause },
      });
      expect(status?.message).toContain(explanation);
      expect(status?.message).toContain("Setup step 2 of 2");
      expect(JSON.stringify(status)).not.toContain("private");
    },
  );

  it("explains an uncertain setup click and lists it, without the step's own words", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const id = crypto.randomUUID();
    h.setRun(makeRun(id, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, id);
    h.setRun(
      makeRun(id, requestId, {
        status: "failed",
        recordingId: null,
        error: "agent-setup-failed",
        setupCause: "browser-click-unknown",
        planStep: 3,
        setup: ["Read", "Open", "Check private account"],
        setupLog: [
          {
            id: crypto.randomUUID(),
            recordingId: id,
            atMs: 1200,
            durationMs: 40,
            kind: "click",
            label: "private name",
            url: "https://private.test",
            outcome: "unknown",
            error: "browser-click-unknown",
          },
        ],
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.error?.code).toBe("browser-click-unknown");
    expect(status?.message).toContain("Setup step 3 of 3");
    expect(status?.message).toContain("Do not click again");
    expect(status?.message).toContain("click (unknown)");
    expect(status?.message).toContain('click unknown "private name" on https://private.test/');
    expect(JSON.stringify(status)).not.toContain("Check private account");
  });

  it("reports the AI connection failure that stopped setup", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const id = crypto.randomUUID();
    h.setRun(makeRun(id, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, id);
    h.setRun(
      makeRun(id, requestId, {
        status: "failed",
        recordingId: null,
        error: "agent-setup-failed",
        setupCause: "model-unavailable",
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.error?.code).toBe("model-unavailable");
    expect(status?.message).toContain("model was unavailable");
    expect(status?.message).toContain("Nothing was recorded.");
    expect(status?.message).toContain("reconnect or switch AI");
  });

  it("reports the model limit instead of a generic setup failure", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(
      makeRun(runId, requestId, {
        status: "failed",
        recordingId: null,
        error: "agent-setup-failed",
        errorDetail: "Setup step 1 of 2 failed. Claude returned HTTP 429.",
        modelLimit: { code: "model-rate-limited", provider: "claude" },
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status).toMatchObject({
      state: "failed",
      error: { code: "model-rate-limited" },
    });
    expect(status?.error?.message).toContain("HTTP 429");
    expect(status?.message).toContain("Nothing was recorded.");
    expect(status?.message).toContain("switch AI in Enarro or record without AI");
  });

  it("lists the newest actions and the browser's own error, so the app can explain a failure", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    const action = (
      kind: JournalEntry["kind"],
      label: string,
      url: string,
      outcome: JournalEntry["outcome"] = "ok",
      error: string | null = null,
    ): JournalEntry => ({
      id: crypto.randomUUID(),
      recordingId: runId,
      atMs: 0,
      durationMs: 10,
      kind,
      label,
      outcome,
      url,
      error,
      planStep: 3,
    });
    h.setJournal([
      ...Array.from({ length: 30 }, () =>
        action("click", "Conectar", "https://app.example.com/instagram?token=secret"),
      ),
      action(
        "inspect",
        "screenshot",
        "https://www.instagram.com/accounts/login/?next=secret",
        "failed",
        "browser-browser",
      ),
    ]);
    h.setRun(
      makeRun(runId, requestId, {
        status: "failed",
        recordingId: runId,
        error: "browser-browser",
        errorDetail:
          "browser-browser during screenshot on https://www.instagram.com/accounts/login/. Chrome said: Unable to capture screenshot",
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.error?.message).toContain("Chrome said: Unable to capture screenshot");
    expect(status?.message.length).toBeLessThanOrEqual(1000);
    expect(status?.message).toContain(
      'inspect failed "screenshot" on https://www.instagram.com/accounts/login/ (browser-browser).',
    );
    expect(status?.message).toContain('click ok "Conectar" on https://app.example.com/instagram');
    expect(status?.message).not.toContain("secret");
  });

  it("says which site needs a password saved in Enarro when a sign-in hands control over", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(
      makeRun(runId, requestId, {
        status: "takeover",
        recordingId: null,
        preparing: true,
        setup: ["Sign in to the app"],
        notice: { kind: "password", site: "app.example.com" },
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.state).toBe("takeover");
    expect(status?.message).toContain("The sign-in on app.example.com needs a password");
    expect(status?.message).toContain("Nothing is recorded yet.");
    expect(status?.message).toContain("Settings, Passwords");
  });

  it("tells the caller to retry a read, not to open another tab or redo the account check", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(
      makeRun(runId, requestId, {
        status: "takeover",
        preparing: true,
        recordingId: null,
        setup: ["Verify account"],
        planStep: 1,
        notice: { kind: "tab-read", reason: "loading", tabId: 99999 },
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.message).toContain("approved tab (loading)");
    expect(status?.message).toContain("read that same tab");
    expect(status?.message).not.toMatch(/99999|user has taken control/);
  });

  it("distinguishes a navigation cycle in setup from a recording in progress", async () => {
    const h = setup();
    const { socket } = await h.connectBroker();
    const { requestId } = await arrive(socket);
    await h.client.handleUi({ target: "mcp", type: "use-request", requestId });
    const runId = crypto.randomUUID();
    h.setRun(makeRun(runId, requestId, { status: "approval", recordingId: null }));
    await h.client.bindRun(requestId, runId);
    h.setRun(
      makeRun(runId, requestId, {
        status: "takeover",
        recordingId: null,
        preparing: true,
        setup: ["Check settings"],
        planStep: 1,
        notice: { kind: "action-cycle" },
      }),
    );
    await h.client.refreshRun();
    const status = (await h.client.state()).requests[0]?.status;
    expect(status?.state).toBe("takeover");
    expect(status?.message).toContain("blocked repeated navigation");
    expect(status?.message).toContain("Nothing is recorded yet.");
  });

  it("tells the AI app why a request waits, and begins again once a site is allowed", async () => {
    const h = setup();
    const begin = vi.fn(() => Promise.resolve());
    h.host.begin = begin;
    const { socket } = await h.connectBroker(
      makeBrokerInfo({ features: [MCP_FEATURE_STATUS_HOLD] }),
      true,
    );
    const { requestId } = await arrive(socket);
    await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(1));

    const hold: McpHold = { reason: "site-access", origins: ["https://example.test"] };
    expect(await h.client.hold(requestId, hold)).toBe(true);
    expect(await h.client.hold(requestId, hold)).toBe(false);
    const waiting = (await h.client.state()).requests[0];
    expect(waiting?.hold).toEqual(hold);
    expect(waiting?.status.message).toContain("example.test");
    // A broker that reads holds gets the reason as data, beside the words.
    const sent = socket.textSent.filter((m) => m.type === "status");
    expect(sent.at(-1)).toMatchObject({ status: { state: "awaiting_user", hold } });
    expect(sent.at(-1)?.status.message).toContain("example.test");

    await h.client.resumeUnattended();
    expect(begin).toHaveBeenCalledTimes(2);
    // A reason only the person can fix waits for them, not for a new grant.
    await h.client.hold(requestId, { reason: "no-ai" });
    await h.client.resumeUnattended();
    expect(begin).toHaveBeenCalledTimes(2);
  });
});
