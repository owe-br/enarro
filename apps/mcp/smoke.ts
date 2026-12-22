import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  MCP_FEATURE_STATUS_HOLD,
  MCP_PROTOCOL_VERSION,
  McpBrowserMessageSchema,
  McpHoldSchema,
  McpServerMessageSchema,
  encodeMcpChunk,
  type McpBrokerInfo,
  type McpBrowserMessage,
  type McpHold,
  type McpProviderInfo,
  type McpRecordingStatus,
  type McpServerMessage,
} from "@enarro/shared";
import { z } from "zod";
import { metadataPath, privateDirectory, readBrokerMetadata } from "./src/runtime.ts";

const extensionId = "abcdefghijklmnopabcdefghijklmnop";
const origin = `chrome-extension://${extensionId}`;
const Body = z.object({ state: z.string() }).loose();
const HealthBody = z
  .object({
    connected: z.boolean(),
    port: z.number(),
    expectedExtensionId: z.string(),
    outputDirectory: z.string(),
    problem: z.string().nullable(),
    next: z.string(),
  })
  .loose();
const RequestBody = Body.extend({ requestId: z.uuid() });
const ErrorBody = Body.extend({ error: z.object({ code: z.string(), message: z.string() }) });
const SavedBody = RequestBody.extend({
  artifact: z.object({
    path: z.string(),
    bytes: z.number(),
    sha256: z.string(),
    mimeType: z.string(),
  }),
});

function mp4Bytes(total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  new DataView(bytes.buffer).setUint32(0, 24, false);
  bytes.set(Buffer.from("ftypmp42"), 4);
  bytes.fill(0x2a, 24);
  return bytes;
}

class FakeExtension {
  readonly messages: McpServerMessage[] = [];
  readonly sent: McpBrowserMessage[] = [];
  readonly statuses = new Map<string, { clientId: string; status: McpRecordingStatus }>();
  readonly closed: Promise<number>;
  readonly closedClients: string[] = [];
  brokerInfo?: McpBrokerInfo;
  providerInfo: McpProviderInfo = {
    mode: "own-key",
    ready: true,
    provider: "openai",
    model: "gpt-5",
    auth: "key",
    activeRecording: false,
  };
  private readonly waiters = new Set<() => void>();

  constructor(
    readonly socket: WebSocket,
    private readonly version = "0.1.2",
    private readonly protocolVersion = MCP_PROTOCOL_VERSION,
    private readonly helloExtensionId = extensionId,
  ) {
    this.closed = new Promise((resolveClose) =>
      socket.addEventListener("close", (event) => resolveClose(event.code), { once: true }),
    );
    socket.addEventListener("open", () => {
      this.send({
        type: "hello",
        protocolVersion: this.protocolVersion,
        extensionId: this.helloExtensionId,
        version: this.version,
      });
    });
    socket.addEventListener("message", (event: MessageEvent<unknown>) => {
      assert.equal(typeof event.data, "string");
      const raw: unknown = JSON.parse(String(event.data));
      const message = McpServerMessageSchema.parse(raw);
      this.messages.push(message);
      if (message.type === "hello-accepted") {
        this.brokerInfo = message;
      } else if (message.type === "ping") {
        this.send({ type: "pong" });
      } else if (message.type === "health-request") {
        this.send({
          type: "health-reply",
          commandId: message.commandId,
          ok: true,
          info: this.providerInfo,
        });
      } else if (message.type === "close-client") {
        this.closedClients.push(message.clientId);
        for (const entry of this.statuses.values()) {
          if (entry.clientId === message.clientId && entry.status.state === "awaiting_user") {
            entry.status = {
              ...entry.status,
              revision: entry.status.revision + 1,
              state: "stopped",
              message: "Client closed.",
              exportAllowed: false,
            };
          }
        }
        this.send({
          type: "client-closed",
          commandId: message.commandId,
          clientId: message.clientId,
        });
      } else if (message.type === "request") {
        const status: McpRecordingStatus = {
          requestId: message.request.requestId,
          revision: 0,
          state: "awaiting_user",
          message: "Review this request in Enarro's chat.",
          exportAllowed: false,
        };
        this.statuses.set(status.requestId, { clientId: message.clientId, status });
        this.send({
          type: "reply",
          clientId: message.clientId,
          commandId: message.commandId,
          requestId: status.requestId,
          ok: true,
          status,
        });
      } else if (message.type === "status-request" || message.type === "stop") {
        const entry = this.statuses.get(message.requestId);
        if (!entry || entry.clientId !== message.clientId) {
          this.send({
            type: "reply",
            clientId: message.clientId,
            commandId: message.commandId,
            requestId: message.requestId,
            ok: false,
            error: {
              code: "request-not-found",
              message: "The extension no longer has this request.",
            },
          });
        } else {
          if (message.type === "stop") {
            entry.status = {
              ...entry.status,
              revision: entry.status.revision + 1,
              state: "stopped",
              message: "Stopped by the user.",
              exportAllowed: false,
            };
          }
          this.send({
            type: "reply",
            clientId: message.clientId,
            commandId: message.commandId,
            requestId: message.requestId,
            ok: true,
            status: entry.status,
          });
        }
      }
      for (const wake of [...this.waiters]) wake();
    });
  }

  send(message: McpBrowserMessage): void {
    const parsed = McpBrowserMessageSchema.parse(message);
    this.sent.push(parsed);
    this.socket.send(JSON.stringify(parsed));
  }

  update(requestId: string, patch: Partial<McpRecordingStatus>): McpRecordingStatus {
    const entry = this.statuses.get(requestId);
    assert(entry, "Unknown fake request");
    entry.status = { ...entry.status, ...patch, revision: entry.status.revision + 1 };
    this.send({ type: "status", clientId: entry.clientId, status: entry.status });
    return entry.status;
  }

  async wait<T extends McpServerMessage["type"]>(
    type: T,
    since = 0,
  ): Promise<Extract<McpServerMessage, { type: T }>> {
    const find = (): Extract<McpServerMessage, { type: T }> | undefined => {
      for (const item of this.messages.slice(since)) {
        if (item.type === type) return item as Extract<McpServerMessage, { type: T }>;
      }
      return undefined;
    };
    const existing = find();
    if (existing) return existing;
    return new Promise<Extract<McpServerMessage, { type: T }>>((resolveWait, rejectWait) => {
      const check = () => {
        const found = find();
        if (!found) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolveWait(found);
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        rejectWait(new Error(`Timed out waiting for ${type}`));
      }, 3_000);
      this.waiters.add(check);
    });
  }
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
  const port = probe.port;
  assert(port);
  await probe.stop(true);
  return port;
}

function connectSocket(port: number, headers: Record<string, string> = { origin }): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
}

async function waitFor<T>(fn: () => Promise<T | null> | T | null, label: string): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== null) return value;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function run(): Promise<void> {
  const base = join(homedir(), ".cache", "enarro", "mcp-check", `smoke-${crypto.randomUUID()}`);
  const stateDir = join(base, "state");
  await privateDirectory(base);
  const port = await freePort();

  const env = {
    ...process.env,
    ENARRO_EXTENSION_ID: extensionId,
    ENARRO_MCP_PORT: String(port),
    ENARRO_MCP_RUNTIME_DIR: stateDir,
    ENARRO_MCP_PING_MS: "2000",
    ENARRO_MCP_LEASE_MS: "10000",
    ENARRO_MCP_IDLE_MS: "500",
    ENARRO_MCP_MAX_RECORDING_BYTES: String(1024 * 1024),
  };

  const logA = createWriteStream(join(base, "stdio-a.log"), { flags: "wx", mode: 0o600 });
  const logB = createWriteStream(join(base, "stdio-b.log"), { flags: "wx", mode: 0o600 });
  const entry = resolve(import.meta.dirname, "src/index.ts");

  const transportA = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env,
    stderr: "pipe",
  });
  transportA.stderr?.pipe(logA);
  const clientA = new Client({ name: "Claude Code", version: "1.0.0" });

  const transportB = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env,
    stderr: "pipe",
  });
  transportB.stderr?.pipe(logB);
  const clientB = new Client({ name: "Cursor", version: "1.0.0" });

  let ext: FakeExtension | undefined;
  let ext2: FakeExtension | undefined;
  let ext3: FakeExtension | undefined;

  try {
    // 1. Both MCP clients share ONE broker on the same port.
    await clientA.connect(transportA);
    await clientB.connect(transportB);
    // A proxy links to the bridge once its client is initialized; listing tools waits for that.
    const tools = await clientA.listTools();
    await clientB.listTools();

    const metaFile = metadataPath({ stateDir, port });
    const meta = await readBrokerMetadata({ stateDir, port });
    assert(meta, "Broker metadata file was not published");
    assert.equal((await lstat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await lstat(metaFile)).mode & 0o777, 0o600);
    assert.equal((await lstat(join(stateDir, "recordings"))).mode & 0o777, 0o700);

    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      "get_status",
      "health",
      "request_recording",
      "save_recording",
      "stop",
      "video_template",
    ]);
    for (const tool of tools.tools) {
      assert(tool.title, `Tool ${tool.name} is missing title`);
      assert(tool.annotations?.title, `Tool ${tool.name} is missing annotations.title`);
    }

    // 2. Health before extension connects explains the fix and never leaks the broker token.
    const disconnectedHealth = await clientA.callTool({ name: "health", arguments: {} });
    assert(!JSON.stringify(disconnectedHealth).includes(meta.token));
    assert.notEqual(disconnectedHealth.isError, true);
    const parsedDisconnected = HealthBody.parse(disconnectedHealth.structuredContent);
    assert.equal(parsedDisconnected.connected, false);
    assert(parsedDisconnected.next.includes("Settings -> MCP"));

    // 3. Reject wrong Origin, wrong Host, wrong protocol version.
    const wrongOrigin = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { origin: "https://evil.example" },
    });
    assert.equal(wrongOrigin.status, 403);
    const badProto = new FakeExtension(connectSocket(port), "0.1.2", 1, extensionId);
    assert.equal(await badProto.closed, 1008);
    const mismatchHealth = HealthBody.parse(
      (await clientA.callTool({ name: "health", arguments: {} })).structuredContent,
    );
    assert(mismatchHealth.problem?.includes("protocol"));

    // 4. Real extension connects with protocol v2.
    ext = new FakeExtension(connectSocket(port));
    const accepted = await ext.wait("hello-accepted");
    assert.equal(accepted.extensionId, extensionId);
    assert.equal(accepted.port, port);
    assert.equal(accepted.outputDirectory, join(stateDir, "recordings"));
    // 0.1.2 refuses a field it does not know, so it hears of no features.
    assert.equal(accepted.features, undefined);

    const connectedHealth = HealthBody.parse(
      (await clientA.callTool({ name: "health", arguments: {} })).structuredContent,
    );
    assert.equal(connectedHealth.connected, true);
    assert.equal(connectedHealth.problem, null);
    assert.deepEqual(connectedHealth.extension, { id: extensionId, version: "0.1.2" });
    assert(connectedHealth.next.includes("Ready"));

    // 5. An extension older than 0.1.9 gets no setupSteps: nothing is sent and the slot stays free.
    const tooOld = await clientA.callTool({
      name: "request_recording",
      arguments: {
        goal: "Show the Instagram login",
        site: "https://example.test/",
        title: "Instagram login",
        setupSteps: ["Sign in to the app"],
        steps: ["Open the app"],
      },
    });
    assert.equal(tooOld.isError, true);
    const tooOldError = ErrorBody.parse(tooOld.structuredContent).error;
    assert.equal(tooOldError.code, "update-needed");
    assert(tooOldError.message.includes("Enarro 0.1.2 is connected"));
    assert(tooOldError.message.includes("without setupSteps"));
    // Captions need 0.2.0 or newer, the same way.
    const uncaptioned = await clientA.callTool({
      name: "request_recording",
      arguments: {
        goal: "Show the Instagram login",
        title: "Instagram login",
        steps: ["Open the app"],
        captions: ["The app's home page."],
      },
    });
    assert.equal(uncaptioned.isError, true);
    const uncaptionedError = ErrorBody.parse(uncaptioned.structuredContent).error;
    assert.equal(uncaptionedError.code, "update-needed");
    assert(uncaptionedError.message.includes("captions need Enarro 0.2.0 or newer"));
    assert(uncaptionedError.message.includes("without captions"));
    assert.equal(ext.messages.filter((m) => m.type === "request").length, 0);

    // Client A requests a recording; Client B sees busy (not Client A's ID) and cannot read/stop it.
    const reqA = RequestBody.parse(
      (
        await clientA.callTool({
          name: "request_recording",
          arguments: { goal: "Show invite flow", site: "https://example.test/team" },
        })
      ).structuredContent,
    );
    assert.equal(reqA.state, "awaiting_user");
    const wireRequest = await ext.wait("request");
    assert.equal(wireRequest.request.clientName, "Claude Code");

    // What the request waits for reaches get_status as data, and goes once it is given.
    const hold: McpHold = { reason: "site-access", origins: ["https://example.test"] };
    ext.update(reqA.requestId, {
      hold,
      message: "Chrome does not let Enarro open example.test yet.",
    });
    const held = Body.extend({ hold: McpHoldSchema })
      .loose()
      .parse(
        (
          await clientA.callTool({
            name: "get_status",
            arguments: { requestId: reqA.requestId, waitSeconds: 2 },
          })
        ).structuredContent,
      );
    assert.deepEqual(held.hold, hold);
    ext.update(reqA.requestId, { hold: undefined, message: "Getting ready." });

    const busyB = await clientB.callTool({
      name: "request_recording",
      arguments: { goal: "Second concurrent request" },
    });
    assert.equal(busyB.isError, true);
    assert(!JSON.stringify(busyB).includes(reqA.requestId));

    const foreignStatus = await clientB.callTool({
      name: "get_status",
      arguments: { requestId: reqA.requestId },
    });
    assert.equal(foreignStatus.isError, true);
    assert.equal(Body.parse(foreignStatus.structuredContent).state, "unknown");

    // 6. get_status waits for change without polling.
    const waiting = clientA.callTool({
      name: "get_status",
      arguments: { requestId: reqA.requestId, waitSeconds: 5 },
    });
    await Bun.sleep(40);
    const recordingId = crypto.randomUUID();
    const video = mp4Bytes(300 * 1024);
    ext.update(reqA.requestId, {
      state: "complete",
      runId: recordingId,
      recordingId,
      message: "Complete.",
      media: { mimeType: "video/mp4", bytes: video.length, durationMs: 1200 },
      exportAllowed: false,
    });
    const woke = RequestBody.parse((await waiting).structuredContent);
    assert.equal(woke.state, "complete");

    // 7. save_recording requires explicit export consent first.
    const needsUser = RequestBody.parse(
      (await clientA.callTool({ name: "save_recording", arguments: { requestId: reqA.requestId } }))
        .structuredContent,
    );
    assert.equal(needsUser.state, "needs_user");
    assert.deepEqual(await readdir(join(stateDir, "recordings")), []);

    // 8. Export with consent: 2 chunks, ack per chunk, verified SHA-256 and mode 0600.
    ext.update(reqA.requestId, { exportAllowed: true });
    const exportStart = ext.messages.length;
    const saving = RequestBody.parse(
      (await clientA.callTool({ name: "save_recording", arguments: { requestId: reqA.requestId } }))
        .structuredContent,
    );
    assert.equal(saving.state, "saving");
    const exportReq = await ext.wait("export-request", exportStart);
    assert.equal(exportReq.recordingId, recordingId);
    ext.send({
      type: "export-begin",
      clientId: exportReq.clientId,
      commandId: exportReq.commandId,
      requestId: reqA.requestId,
      recordingId,
      media: { mimeType: "video/mp4", bytes: video.length, durationMs: 1200 },
    });
    const beginAck = await ext.wait("export-ack", exportStart);
    assert.equal(beginAck.sequence, -1);

    const chunkSize = accepted.maxChunkBytes;
    for (let offset = 0, seq = 0; offset < video.length; offset += chunkSize, seq++) {
      const since = ext.messages.length;
      const slice = video.subarray(offset, Math.min(video.length, offset + chunkSize));
      ext.socket.send(encodeMcpChunk(exportReq.commandId, seq, slice));
      const ack: Extract<McpServerMessage, { type: "export-ack" }> = await ext.wait(
        "export-ack",
        since,
      );
      assert.equal(ack.sequence, seq);
    }
    const finishSince = ext.messages.length;
    ext.send({
      type: "export-finish",
      clientId: exportReq.clientId,
      commandId: exportReq.commandId,
      requestId: reqA.requestId,
    });
    const result = await ext.wait("export-result", finishSince);
    assert.equal(result.ok, true);

    const saved = SavedBody.parse(
      (await clientA.callTool({ name: "get_status", arguments: { requestId: reqA.requestId } }))
        .structuredContent,
    );
    const savedBytes = await readFile(saved.artifact.path);
    assert.equal(savedBytes.length, video.length);
    assert.equal(saved.artifact.sha256, createHash("sha256").update(video).digest("hex"));
    assert.equal((await lstat(saved.artifact.path)).mode & 0o777, 0o600);

    // 9. Client B can now request a recording; closing Client B sends close-client cleanup!
    const reqB = RequestBody.parse(
      (
        await clientB.callTool({
          name: "request_recording",
          arguments: { goal: "Show billing page" },
        })
      ).structuredContent,
    );
    assert.equal(reqB.state, "awaiting_user");

    // 10. Reconnect sends only status-request (never replays request_recording).
    const requestCountBeforeReconnect = ext.messages.filter((m) => m.type === "request").length;
    ext.socket.close(1000, "Simulate worker restart");
    await ext.closed;
    ext2 = new FakeExtension(connectSocket(port), "0.2.0");
    const savedReqB = ext.statuses.get(reqB.requestId);
    assert(savedReqB);
    ext2.statuses.set(reqB.requestId, savedReqB);
    assert.deepEqual((await ext2.wait("hello-accepted")).features, [MCP_FEATURE_STATUS_HOLD]);
    const synced = await ext2.wait("status-request");
    assert.equal(synced.requestId, reqB.requestId);
    assert.equal(
      ext2.messages.filter((m) => m.type === "request").length,
      0,
      "Reconnect replayed a recording request",
    );
    assert.equal(requestCountBeforeReconnect, 2);

    // 11. Closing Client B notifies extension via close-client and frees Client A to request again.
    const closeSince = ext2.messages.length;
    await clientB.close();
    await transportB.close();
    await ext2.wait("close-client", closeSince);
    assert.equal(ext2.closedClients.length, 1);

    // Enarro 0.2.0 gets the setup steps and the captions.
    const requestSince = ext2.messages.length;
    const reqA2 = RequestBody.parse(
      (
        await clientA.callTool({
          name: "request_recording",
          arguments: {
            goal: "Show settings after Client B closed",
            site: "https://example.test/",
            title: "Settings",
            setupSteps: ["Sign in to the app"],
            steps: ["Open settings"],
            captions: ["Settings show the connected account."],
          },
        })
      ).structuredContent,
    );
    assert.equal(reqA2.state, "awaiting_user");
    const wireSetup = await ext2.wait("request", requestSince);
    assert.deepEqual(wireSetup.request.setupSteps, ["Sign in to the app"]);
    assert.deepEqual(wireSetup.request.captions, ["Settings show the connected account."]);
    const stoppedA2 = RequestBody.parse(
      (await clientA.callTool({ name: "stop", arguments: { requestId: reqA2.requestId } }))
        .structuredContent,
    );
    assert.equal(stoppedA2.state, "stopped");

    // A reconnect without a matching entry cannot tell whether the recording itself failed.
    const missing = RequestBody.parse(
      (
        await clientA.callTool({
          name: "request_recording",
          arguments: { goal: "Show the inbox", site: "https://example.test/" },
        })
      ).structuredContent,
    );
    ext2.socket.close(1000, "Simulate lost extension session");
    await ext2.closed;
    ext2 = new FakeExtension(connectSocket(port), "0.2.0");
    await ext2.wait("hello-accepted");
    await ext2.wait("status-request");
    const lost = await waitFor(async () => {
      const status = Body.parse(
        (
          await clientA.callTool({
            name: "get_status",
            arguments: { requestId: missing.requestId },
          })
        ).structuredContent,
      );
      return ["failed", "unknown"].includes(status.state) ? status : null;
    }, "missing extension request");
    assert.equal(lost.state, "unknown");
    assert.equal(ErrorBody.parse(lost).error.code, "request-not-found");
    assert.equal(lost.statusConfirmed, false);
    assert.equal(lost.exportAllowed, false);
    const prior = RequestBody.parse(
      (await clientA.callTool({ name: "get_status", arguments: { requestId: reqA2.requestId } }))
        .structuredContent,
    );
    assert.equal(prior.state, "stopped");
    assert.equal(
      ext2.messages.some((m) => m.type === "request" || m.type === "stop"),
      false,
    );

    // 12. A newer client may retire this bridge only while nothing needs it. Then the same stdio
    // session finds the next bridge on its own, and nothing is replayed.
    const retire = (version: string, token = meta.token, protocolVersion = MCP_PROTOCOL_VERSION) =>
      fetch(new URL("/retire", meta.url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ version, protocolVersion }),
      });
    const RetireAnswer = z.object({ retired: z.boolean(), reason: z.string().optional() });
    assert.equal((await retire("999.0.0", "0".repeat(64))).status, 401);
    const reqA3 = RequestBody.parse(
      (
        await clientA.callTool({
          name: "request_recording",
          arguments: { goal: "Keep the bridge busy" },
        })
      ).structuredContent,
    );
    const olderAsk = await retire("0.0.1");
    assert.equal(olderAsk.status, 409);
    assert.deepEqual(RetireAnswer.parse(await olderAsk.json()), {
      retired: false,
      reason: "not-newer",
    });
    // Never across protocols, even for a later release.
    const otherProtocol = await retire("999.0.0", meta.token, MCP_PROTOCOL_VERSION + 1);
    assert.equal(otherProtocol.status, 409);
    assert.deepEqual(RetireAnswer.parse(await otherProtocol.json()), {
      retired: false,
      reason: "not-newer",
    });
    const busyAsk = await retire("999.0.0");
    assert.equal(busyAsk.status, 409);
    assert.deepEqual(RetireAnswer.parse(await busyAsk.json()), { retired: false, reason: "busy" });
    assert(existsSync(metaFile), "A busy bridge left");
    // A finished video stays busy before the person allows its export: the AI app may save it.
    const finishedId = crypto.randomUUID();
    ext2.update(reqA3.requestId, {
      state: "complete",
      runId: finishedId,
      recordingId: finishedId,
      message: "Complete.",
      media: { mimeType: "video/mp4", bytes: 1024, durationMs: 1000 },
      exportAllowed: false,
    });
    await waitFor(async () => {
      const status = await clientA.callTool({
        name: "get_status",
        arguments: { requestId: reqA3.requestId },
      });
      return Body.parse(status.structuredContent).state === "complete" ? true : null;
    }, "the finished video");
    const unsavedAsk = await retire("999.0.0");
    assert.equal(unsavedAsk.status, 409);
    assert.deepEqual(RetireAnswer.parse(await unsavedAsk.json()), {
      retired: false,
      reason: "busy",
    });
    // One too large for this bridge to export can never be saved, so it does not count.
    ext2.update(reqA3.requestId, {
      media: { mimeType: "video/mp4", bytes: 2 * 1024 * 1024, durationMs: 1000 },
    });
    await waitFor(async () => {
      const status = await clientA.callTool({
        name: "get_status",
        arguments: { requestId: reqA3.requestId },
      });
      return JSON.stringify(status.structuredContent).includes(String(2 * 1024 * 1024))
        ? true
        : null;
    }, "the larger video");
    const idleAsk = await retire("999.0.0");
    assert.equal(idleAsk.status, 200);
    assert.deepEqual(RetireAnswer.parse(await idleAsk.json()), { retired: true });
    // It answers only once its runtime file is gone and the extension heard it is going away.
    assert(!existsSync(metaFile), "The retired bridge kept its runtime file");
    assert.equal(await ext2.closed, 1001);
    const nextMeta = await waitFor(async () => {
      const found = await readBrokerMetadata({ stateDir, port });
      return found && found.token !== meta.token ? found : null;
    }, "the next bridge");
    assert.notEqual(nextMeta.pid, meta.pid);
    const afterHealth = await clientA.callTool({ name: "health", arguments: {} });
    assert.notEqual(afterHealth.isError, true);
    assert.equal(HealthBody.parse(afterHealth.structuredContent).connected, false);
    const forgotten = await clientA.callTool({
      name: "get_status",
      arguments: { requestId: reqA3.requestId },
    });
    assert.equal(forgotten.isError, true);
    ext3 = new FakeExtension(connectSocket(port), "0.1.9");
    assert.notEqual((await ext3.wait("hello-accepted")).brokerId, accepted.brokerId);
    await Bun.sleep(100);
    assert.equal(ext3.messages.filter((m) => m.type === "request").length, 0);

    // 13. Closing the last client lets the idle broker exit cleanly and remove its metadata file.
    await clientA.close();
    await transportA.close();
    await waitFor(() => (!existsSync(metaFile) ? true : null), "broker idle shutdown");
    assert.deepEqual(await readdir(join(stateDir, "recordings")), [
      saved.artifact.path.split("/").at(-1),
    ]);
    console.log("HTTP, WebSocket and multi-client MCP stdio smoke passed");
  } finally {
    ext?.socket.close();
    ext2?.socket.close();
    ext3?.socket.close();
    await clientA.close().catch(() => undefined);
    await clientB.close().catch(() => undefined);
    await transportA.close().catch(() => undefined);
    await transportB.close().catch(() => undefined);
    logA.end();
    logB.end();
  }
}

await run();
