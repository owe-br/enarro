import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MCP_PROTOCOL_VERSION, type McpRecordingStatus } from "@enarro/shared";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { awaitingSave } from "./bridge.ts";
import { watchLeases } from "./broker.ts";
import { createProxy } from "./proxy.ts";
import {
  brokerReady,
  readConfig,
  retireBroker,
  type BridgeConfig,
  type BrokerMetadata,
} from "./runtime.ts";

const extensionId = "abcdefghijklmnopabcdefghijklmnop";

function testConfig(): BridgeConfig {
  return readConfig(
    [
      "--state-dir",
      join(homedir(), ".cache", "enarro", "mcp-check", `check-${crypto.randomUUID()}`),
      "--port",
      "43131",
      "--extension-id",
      extensionId,
    ],
    { ENARRO_MCP_PING_MS: "200" },
  );
}

interface StubBroker {
  metadata: BrokerMetadata;
  /** Tool names in the order they reached this bridge. */
  calls: string[];
  /** Bodies of the retire requests it got, with their bearer token checked. */
  retires: unknown[];
  /** Sessions a client ended. */
  ended: string[];
  close(): Promise<void>;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return JSON.parse(body);
}

/** A bridge on a random loopback port: health, retire and a real MCP endpoint, never 43129. */
async function stubBroker(
  config: BridgeConfig,
  options: {
    version: string;
    protocolVersion?: number;
    /** "drop": cut the connection without an answer, and keep answering /health. */
    retire?: { status: number; body?: unknown } | "drop";
  },
): Promise<StubBroker> {
  const token = randomBytes(32).toString("hex");
  const calls: string[] = [];
  const retires: unknown[] = [];
  const ended: string[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const http = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401).end();
        return;
      }
      if (request.url === "/health") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(metadata));
        return;
      }
      if (request.url === "/retire") {
        retires.push(await readJson(request));
        if (options.retire === "drop") {
          request.socket.destroy();
          return;
        }
        const answer = options.retire ?? { status: 404 };
        response.writeHead(answer.status, { "content-type": "application/json" });
        response.end(answer.body === undefined ? "Not found" : JSON.stringify(answer.body));
        return;
      }
      const sessionId = request.headers["mcp-session-id"];
      if (request.method === "DELETE" && typeof sessionId === "string") ended.push(sessionId);
      let transport = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (!transport) {
        if (sessionId) {
          response.writeHead(404).end();
          return;
        }
        const created = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            sessions.set(id, created);
          },
        });
        const mcp = new McpServer({ name: "stub", version: options.version });
        mcp.registerTool("echo", { description: "Says which bridge answered." }, () => {
          calls.push("echo");
          return { content: [{ type: "text", text: options.version }] };
        });
        mcp.registerTool("hang", { description: "Never answers." }, () => {
          calls.push("hang");
          return new Promise<never>(() => undefined);
        });
        await mcp.connect(created);
        transport = created;
      }
      await transport.handleRequest(request, response);
    })();
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  const metadata: BrokerMetadata = {
    kind: "enarro-mcp-broker",
    version: options.version,
    protocolVersion: options.protocolVersion ?? config.protocolVersion,
    port: config.port,
    extensionId: config.extensionId,
    maxRecordingBytes: config.maxRecordingBytes,
    url: `http://127.0.0.1:${address.port}/mcp`,
    token,
    pid: process.pid,
  };
  return {
    metadata,
    calls,
    retires,
    ended,
    async close() {
      for (const transport of sessions.values()) await transport.close();
      const closed = new Promise((done) => http.close(done));
      http.closeAllConnections();
      await closed;
    },
  };
}

const stubs: StubBroker[] = [];
async function stub(...args: Parameters<typeof stubBroker>): Promise<StubBroker> {
  const made = await stubBroker(...args);
  stubs.push(made);
  return made;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(stubs.splice(0).map((made) => made.close().catch(() => undefined)));
});

const busy = { status: 409, body: { retired: false, reason: "busy" } };
const retired = { status: 200, body: { retired: true } };

describe("handing the shared bridge to a newer client", () => {
  it("asks an older, idle bridge to retire, with its token and this client's version", async () => {
    const config = testConfig();
    const older = await stub(config, { version: "0.0.1", retire: retired });
    // The bridge has left: the caller starts its own.
    await expect(brokerReady(config, older.metadata)).resolves.toBe("retired");
    expect(older.retires).toEqual([
      { version: config.version, protocolVersion: config.protocolVersion },
    ]);
  });

  it("uses a busy older bridge for now and says it moves after the recording", async () => {
    const config = testConfig();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const older = await stub(config, { version: "0.0.1", retire: busy });
    await expect(brokerReady(config, older.metadata)).resolves.toBe("ready");
    expect(older.retires).toHaveLength(1);
    expect(String(log.mock.calls[0]?.[0])).toContain(
      `moves it to ${config.version} after that recording`,
    );
  });

  it("keeps a bridge that drops the request but still answers, and only a closed one is gone", async () => {
    const config = testConfig();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dropping = await stub(config, { version: "0.0.1", retire: "drop" });
    await expect(retireBroker(config, dropping.metadata)).resolves.toBe("no-answer");
    await expect(brokerReady(config, dropping.metadata)).resolves.toBe("ready");
    expect(String(log.mock.calls[0]?.[0])).toContain("asks again soon");

    const gone = await stub(config, { version: "0.0.1", retire: retired });
    await gone.close();
    await expect(retireBroker(config, gone.metadata)).resolves.toBe("retired");
  });

  it("keeps today's behavior when an older bridge has no way to retire (404)", async () => {
    const config = testConfig();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const older = await stub(config, { version: "0.0.1" });
    await expect(brokerReady(config, older.metadata)).resolves.toBe("ready");
    expect(older.retires).toHaveLength(1);
    expect(String(log.mock.calls[0]?.[0])).toContain("once every Enarro MCP client has restarted");
  });

  it("never asks a newer bridge to retire", async () => {
    const config = testConfig();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const newer = await stub(config, { version: "99.0.0", retire: retired });
    await expect(brokerReady(config, newer.metadata)).resolves.toBe("ready");
    expect(String(log.mock.calls[0]?.[0])).not.toContain("moves");

    // Same release, or one it cannot read, is never older either.
    const same = await stub(config, { version: config.version, retire: retired });
    const unreadable = await stub(config, { version: "0.1.0-beta", retire: retired });
    await expect(brokerReady(config, same.metadata)).resolves.toBe("ready");
    await expect(brokerReady(config, unreadable.metadata)).resolves.toBe("ready");
    for (const bridge of [newer, same, unreadable]) expect(bridge.retires).toEqual([]);
  });

  it("never hands over across protocols, and says what to update", async () => {
    const config = testConfig();
    const olderProtocol = await stub(config, {
      version: "0.0.1",
      protocolVersion: MCP_PROTOCOL_VERSION - 1,
      retire: retired,
    });
    const newerProtocol = await stub(config, {
      version: "99.0.0",
      protocolVersion: MCP_PROTOCOL_VERSION + 1,
      retire: retired,
    });
    for (const bridge of [olderProtocol, newerProtocol]) {
      await expect(brokerReady(config, bridge.metadata)).rejects.toThrow(
        /speaks another protocol.*Update enarro-mcp/,
      );
      expect(bridge.retires).toEqual([]);
    }
  });
});

describe("what keeps a bridge from handing over", () => {
  const now = Date.now();
  const endedMinutesAgo = (minutes: number) => now - minutes * 60_000;
  function record(state: McpRecordingStatus["state"], exportAllowed = false) {
    return {
      status: {
        requestId: crypto.randomUUID(),
        revision: 1,
        state,
        message: "Done.",
        exportAllowed,
        media: { mimeType: "video/mp4", bytes: 1024, durationMs: 1000 },
      },
      needsSync: false,
      endedAt: endedMinutesAgo(1),
    };
  }

  it("counts a finished, unsaved video whatever its export permission, for 30 minutes", () => {
    expect(awaitingSave(record("complete"), 2048, now)).toBe(true);
    expect(awaitingSave(record("complete", true), 2048, now)).toBe(true);
    expect(awaitingSave({ ...record("complete"), endedAt: endedMinutesAgo(29) }, 2048, now)).toBe(
      true,
    );
    expect(awaitingSave({ ...record("complete"), endedAt: endedMinutesAgo(31) }, 2048, now)).toBe(
      false,
    );
    const artifact = { path: "/v.mp4", bytes: 1024, mimeType: "video/mp4", sha256: "0" };
    expect(awaitingSave({ ...record("complete"), artifact }, 2048, now)).toBe(false);
    // Too large for this bridge to export: save_recording refuses it, so nothing waits for it.
    expect(awaitingSave(record("complete"), 1023, now)).toBe(false);
  });

  it("counts a request whose state is unconfirmed since the extension dropped", () => {
    expect(awaitingSave(record("stopped"), 2048, now)).toBe(false);
    expect(awaitingSave({ ...record("stopped"), needsSync: true }, 2048, now)).toBe(true);
    expect(
      awaitingSave(
        { ...record("stopped"), needsSync: true, endedAt: endedMinutesAgo(31) },
        2048,
        now,
      ),
    ).toBe(false);
  });
});

describe("broker leases", () => {
  it("lets clients ping after sleep, then reaps only clients that stayed silent", () => {
    vi.useFakeTimers({ now: 0 });
    const active = { expiresAt: 60_000 };
    const silent = { expiresAt: 60_000 };
    const sessions = new Map([
      ["active", active],
      ["silent", silent],
    ]);
    const expire = vi.fn(() => Promise.resolve());
    const timer = watchLeases({ pingMs: 20_000, leaseMs: 60_000 }, sessions, expire);
    try {
      vi.advanceTimersByTime(20_000);
      vi.setSystemTime(900_000);
      vi.advanceTimersByTime(20_000);
      expect(expire).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10_000);
      active.expiresAt = Date.now() + 60_000;
      vi.advanceTimersByTime(50_000);
      expect(expire).toHaveBeenCalledExactlyOnceWith(silent);
    } finally {
      clearInterval(timer);
      vi.useRealTimers();
    }
  });
});

describe("a proxy that loses its bridge", () => {
  async function connect(config: BridgeConfig, discover: () => Promise<BrokerMetadata>) {
    const proxy = createProxy(config, discover);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await proxy.server.connect(serverSide);
    const client = new Client({ name: "check", version: "0" });
    await client.connect(clientSide);
    return { proxy, client };
  }

  it("retries one lost heartbeat without replacing the session or repeating a tool", async () => {
    const config = testConfig();
    const first = await stub(config, { version: config.version });
    const discover = vi.fn(() => Promise.resolve(first.metadata));
    const ping = vi.spyOn(Client.prototype, "ping").mockRejectedValueOnce(new Error("Timeout"));
    const { proxy, client } = await connect(config, discover);
    try {
      await client.callTool({ name: "echo", arguments: {} });
      await vi.waitFor(() => expect(ping.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(discover).toHaveBeenCalledTimes(1);
      expect(first.ended).toEqual([]);
      expect(first.calls).toEqual(["echo"]);
    } finally {
      ping.mockRestore();
      await client.close();
      await proxy.close();
    }
  });

  it("keeps stdio connected to the next bridge and never repeats the call it lost", async () => {
    const config = testConfig();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = await stub(config, { version: config.version });
    let current: BrokerMetadata | null = first.metadata;
    const { proxy, client } = await connect(config, () =>
      current ? Promise.resolve(current) : Promise.reject(new Error("No bridge yet.")),
    );
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["echo", "hang"]);
      expect(await client.callTool({ name: "echo", arguments: {} })).toMatchObject({
        content: [{ text: config.version }],
      });
      const changed = new Promise<void>((done) => {
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => done());
      });

      const lostCall = client.callTool({ name: "hang", arguments: {} });
      await vi.waitFor(() => expect(first.calls).toContain("hang"));
      current = null;
      await first.close();
      const lost = await lostCall;
      expect(lost.isError).toBe(true);
      expect(JSON.stringify(lost.content)).toContain("restarted while this call was running");

      const second = await stub(config, { version: "99.0.0" });
      current = second.metadata;
      // The proxy finds the new bridge on its own and tells the client its tools changed.
      await changed;
      expect(await client.callTool({ name: "echo", arguments: {} })).toMatchObject({
        content: [{ text: "99.0.0" }],
      });
      expect(second.calls).toEqual(["echo"]);
    } finally {
      await client.close();
      await proxy.close();
    }
  });

  it("lists every tool when asked right after connecting, while the bridge still starts", async () => {
    const config = testConfig();
    const bridge = await stub(config, { version: config.version });
    // The client is answered before the bridge exists; listing the tools waits for it.
    const { proxy, client } = await connect(config, () => delay(300).then(() => bridge.metadata));
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["echo", "hang"]);
    } finally {
      await client.close();
      await proxy.close();
    }
  });

  it("ends the session of a link that finishes after it closed", async () => {
    const config = testConfig();
    const bridge = await stub(config, { version: config.version });
    let found: (metadata: BrokerMetadata) => void = () => undefined;
    const { proxy, client } = await connect(
      config,
      () => new Promise<BrokerMetadata>((resolve) => (found = resolve)),
    );
    // The client leaves while the proxy is still finding the bridge.
    await client.close();
    await proxy.close();
    found(bridge.metadata);
    // Otherwise the bridge keeps the session for its lease and stays up with no client.
    await vi.waitFor(() => expect(bridge.ended).toHaveLength(1));
  });

  it("starts no bridge once it is closed", async () => {
    const config = testConfig();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const first = await stub(config, { version: config.version });
    let discoveries = 0;
    const { proxy, client } = await connect(config, () => {
      discoveries++;
      return discoveries === 1
        ? Promise.resolve(first.metadata)
        : Promise.reject(new Error("No bridge yet."));
    });
    await client.listTools();
    await first.close();
    // It notices, tries once at once, then waits a second before the next try.
    await vi.waitFor(() => expect(discoveries).toBe(2));
    await client.close();
    await proxy.close();
    await delay(1_500);
    expect(discoveries).toBe(2);
  });

  it("answers with one health tool that says why while no bridge can start", async () => {
    const config = testConfig();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reason = "An Enarro MCP bridge that speaks another protocol is already using port 43131.";
    const { proxy, client } = await connect(config, () => Promise.reject(new Error(reason)));
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["health"]);
      expect(await client.callTool({ name: "health", arguments: {} })).toMatchObject({
        isError: true,
        content: [{ type: "text", text: reason }],
      });
    } finally {
      await client.close();
      await proxy.close();
    }
  });
});
