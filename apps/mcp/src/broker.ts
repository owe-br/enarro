import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeError, RecordingBridge } from "./bridge.ts";
import {
  compareVersions,
  privateDirectory,
  publishBrokerMetadata,
  recordingsDir,
  removeBrokerMetadata,
  RetireRequestSchema,
  sameToken,
  type BridgeConfig,
  type BrokerMetadata,
  type RetireAnswer,
} from "./runtime.ts";
import { createMcpServer } from "./server.ts";

interface Session {
  clientId: string;
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  expiresAt: number;
}

/** Give existing clients a chance to ping if the computer slept through a whole sweep. */
export function watchLeases<T extends { expiresAt: number }>(
  config: Pick<BridgeConfig, "leaseMs" | "pingMs">,
  sessions: ReadonlyMap<string, T>,
  expire: (session: T) => Promise<void>,
): ReturnType<typeof setInterval> {
  const interval = Math.min(config.pingMs, config.leaseMs);
  let lastSweep = Date.now();
  return setInterval(() => {
    const now = Date.now();
    const missedSweep = now - lastSweep >= 2 * interval;
    lastSweep = now;
    for (const session of sessions.values()) {
      // On wake, the broker timer can run before any stdio proxy gets CPU time.
      if (missedSweep) session.expiresAt = now + config.leaseMs;
      else if (session.expiresAt <= now) void expire(session);
    }
  }, interval);
}

const InitClientInfoSchema = z.object({
  params: z
    .object({
      clientInfo: z
        .object({
          name: z.string().trim().min(1).max(120),
        })
        .optional(),
    })
    .optional(),
});

function authorized(header: string | undefined, expectedToken: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  return sameToken(header.slice("Bearer ".length), expectedToken);
}

/** The request body, or null once it passes `maxBytes`. */
async function readBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  let body = "";
  for await (const chunk of req) {
    body += String(chunk);
    if (Buffer.byteLength(body) > maxBytes) return null;
  }
  return body;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export async function runBroker(config: BridgeConfig): Promise<void> {
  await privateDirectory(config.stateDir);
  await privateDirectory(recordingsDir(config));
  const bridge = new RecordingBridge(config);
  try {
    // The fixed WS bind elects one winner. Losers exit without touching metadata or listeners.
    bridge.listen();
  } catch (error) {
    if (error instanceof BridgeError && error.code === "port-busy") return;
    throw error;
  }

  const sessions = new Map<string, Session>();
  const draining = new Set<Promise<void>>();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let stopping = false;
  let metadata: BrokerMetadata | null = null;

  function armIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    if (sessions.size || draining.size || stopping) return;
    idleTimer = setTimeout(() => {
      void shutdown();
    }, config.idleMs);
  }

  function closeSession(session: Session): Promise<void> {
    if (!sessions.delete(session.clientId)) return Promise.resolve();
    const drained = (async () => {
      const cleanup = bridge.closeClient(session.clientId);
      await session.server.close().catch((error: unknown) => {
        console.error(
          `[enarro-mcp] MCP session close failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      await cleanup;
    })();
    draining.add(drained);
    void drained.finally(() => {
      draining.delete(drained);
      armIdle();
    });
    return drained;
  }

  function respond(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end(body);
  }

  function answerRetire(res: ServerResponse, status: number, answer: RetireAnswer): Promise<void> {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    return new Promise((resolve) => res.end(JSON.stringify(answer), resolve));
  }

  /**
   * A newer client asks this bridge to hand over. It agrees only for a later release on the same
   * protocol (see `bridgeIsOlder`), and only while no recording needs it (`RecordingBridge.busy`).
   * It answers yes once its extension port is free and its runtime file is gone, so the client
   * can start the new bridge at once.
   */
  async function retire(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, 4096);
    const ask = RetireRequestSchema.safeParse(body === null ? undefined : parseJson(body));
    if (!ask.success) {
      respond(res, 400, "Send the newer client's version and protocol.");
      return;
    }
    if (
      ask.data.protocolVersion !== config.protocolVersion ||
      compareVersions(ask.data.version, config.version) !== 1
    ) {
      await answerRetire(res, 409, { retired: false, reason: "not-newer" });
      return;
    }
    // It may have started shutting down while the body arrived.
    if (stopping) {
      respond(res, 503, "The bridge is shutting down. Reconnect your MCP client.");
      return;
    }
    if (!bridge.retire()) {
      await answerRetire(res, 409, { retired: false, reason: "busy" });
      return;
    }
    await shutdown(() => answerRetire(res, 200, { retired: true }));
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!metadata || stopping) {
      respond(res, 503, "The bridge is shutting down. Reconnect your MCP client.");
      return;
    }
    const host = new URL(metadata.url).host;
    if (
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)
    ) {
      respond(res, 403, "This bridge accepts only local MCP clients.");
      return;
    }
    if (!authorized(req.headers.authorization, metadata.token)) {
      respond(res, 401, "The bridge token is missing or wrong. Reconnect your MCP client.");
      return;
    }
    if (req.url === "/health" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(metadata));
      return;
    }
    if (req.url === "/retire" && req.method === "POST") {
      await retire(req, res);
      return;
    }
    if (req.url !== "/mcp") {
      respond(res, 404, "Not found");
      return;
    }
    const sessionId = req.headers["mcp-session-id"];
    if (Array.isArray(sessionId)) {
      respond(res, 400, "Use one MCP session id.");
      return;
    }
    if (sessionId) {
      const session = sessions.get(sessionId);
      if (!session) {
        respond(res, 404, "This MCP session expired. Reconnect your MCP client.");
        return;
      }
      if (req.method === "DELETE") {
        void closeSession(session);
        respond(res, 200, "Session closed");
        return;
      }
      session.expiresAt = Date.now() + config.leaseMs;
      await session.transport.handleRequest(req, res);
      return;
    }
    if (req.method !== "POST") {
      respond(res, 400, "Initialize a new MCP session first.");
      return;
    }
    const body = await readBody(req, 2 * 1024 * 1024);
    if (body === null) {
      respond(res, 413, "The MCP request exceeds 2 MB. Send a smaller request.");
      return;
    }
    const parsed = parseJson(body);
    if (parsed === undefined) {
      respond(res, 400, "The MCP request is not valid JSON.");
      return;
    }
    if (!isInitializeRequest(parsed)) {
      respond(res, 400, "Initialize a new MCP session first.");
      return;
    }
    const clientInfo = InitClientInfoSchema.safeParse(parsed);
    const clientName = clientInfo.success ? clientInfo.data.params?.clientInfo?.name : undefined;
    const clientId = crypto.randomUUID();
    const client = bridge.createClient(clientId, clientName);
    const server = createMcpServer(client);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => clientId,
      enableJsonResponse: true,
    });
    const session: Session = {
      clientId,
      server,
      transport,
      expiresAt: Date.now() + config.leaseMs,
    };
    sessions.set(clientId, session);
    if (idleTimer) clearTimeout(idleTimer);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
      if (!transport.sessionId) void closeSession(session);
    } catch (error) {
      void closeSession(session);
      throw error;
    }
  }

  const http = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      console.error(
        `[enarro-mcp] broker request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.headersSent)
        respond(
          res,
          500,
          "The local bridge could not handle this request. Reconnect your MCP client and check get_status before trying again.",
        );
      else res.end();
    });
  });

  const leases = watchLeases(config, sessions, closeSession);

  /** `beforeHttpCloses` answers the request that asked for this, after the extension port is free. */
  async function shutdown(beforeHttpCloses?: () => Promise<void>): Promise<void> {
    if (stopping) return;
    stopping = true;
    if (idleTimer) clearTimeout(idleTimer);
    clearInterval(leases);
    if (metadata) await removeBrokerMetadata(config, metadata.token);
    for (const session of [...sessions.values()]) void closeSession(session);
    if (draining.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([...draining]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    // Closes the extension's WebSocket with 1001 (going away): it reconnects on its own.
    await bridge.close();
    await beforeHttpCloses?.();
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    // A call still open belongs to a closed session and can never be answered. Dropping it lets
    // its client see the bridge is gone instead of waiting for a timeout.
    http.closeAllConnections();
    await closed;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, "127.0.0.1", () => {
        http.off("error", reject);
        resolve();
      });
    });
    const address = http.address();
    if (!address || typeof address === "string")
      throw new Error("The local MCP HTTP port could not be opened. Restart the client.");
    metadata = {
      kind: "enarro-mcp-broker",
      version: config.version,
      protocolVersion: config.protocolVersion,
      port: config.port,
      extensionId: config.extensionId,
      maxRecordingBytes: config.maxRecordingBytes,
      url: `http://127.0.0.1:${address.port}/mcp`,
      token: randomBytes(32).toString("hex"),
      pid: process.pid,
    };
    await publishBrokerMetadata(config, metadata);
    armIdle();
    process.once("SIGTERM", () => {
      void shutdown();
    });
    process.once("SIGINT", () => {
      void shutdown();
    });
  } catch (error) {
    clearInterval(leases);
    http.close();
    await bridge.close();
    throw error;
  }
}
