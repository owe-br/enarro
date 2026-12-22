import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  bridgeIsOlder,
  discoverBroker,
  retireBroker,
  type BridgeConfig,
  type BrokerMetadata,
} from "./runtime.ts";
import { ENARRO_MCP_INSTRUCTIONS } from "./server.ts";

/** Waits before each try to find the bridge again after losing it. */
const RELINK_DELAYS_MS = [0, 1_000, 3_000];
/**
 * After losing the bridge, how long to look for one that another client starts before starting
 * one. A handover starts the new bridge in well under a second; a crash costs this much more.
 */
const HANDOVER_WAIT_MS = 2_000;

const RESTARTED =
  "The Enarro bridge restarted while this call was running, so its result is unknown. Nothing was repeated. Call get_status for your request, or health, before you do anything again.";
const NO_ANSWER =
  "The shared Enarro MCP bridge did not answer. It may have disconnected after the request started. Call health and check Enarro before trying again.";

/** While no bridge answers, the client still sees one tool that says why. */
const UNREACHABLE_TOOLS: Tool[] = [
  {
    name: "health",
    description:
      "Check that Enarro is reachable before requesting a video. Right now this MCP client cannot reach its bridge; the result says why and what to fix.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
];

interface Link {
  metadata: BrokerMetadata;
  client: Client;
  transport: StreamableHTTPClientTransport;
  /** False once an older bridge has said it cannot hand over. */
  askToRetire: boolean;
}

const failure = (text: string): CallToolResult => ({
  isError: true,
  content: [{ type: "text", text }],
});

const reason = (error: unknown) =>
  error instanceof Error ? error.message : "The Enarro MCP bridge could not start.";

/**
 * Serves one MCP client over a link to the shared bridge that it can replace. When the bridge
 * exits, is killed or hands over to a newer one, the proxy finds or starts the bridge again and
 * keeps the stdio connection, not the old broker session. A call in flight fails and is never sent
 * again; a call that arrives while the link is being replaced waits for the new one.
 */
export function createProxy(
  config: BridgeConfig,
  discover: (waitMs: number) => Promise<BrokerMetadata>,
): { server: McpServer; close(): Promise<void> } {
  const mcp = new McpServer(
    { name: "enarro", version: config.version },
    { capabilities: { tools: { listChanged: true } }, instructions: ENARRO_MCP_INSTRUCTIONS },
  );
  const server = mcp.server;
  let link: Link | null = null;
  let linking: Promise<Link | null> | null = null;
  let checking: Promise<void> | null = null;
  let problem = "The Enarro MCP bridge could not start.";
  /** Whose tools the MCP client saw last: a bridge version, or "unreachable". */
  let listed: string | null = null;
  let closing = false;

  async function open(metadata: BrokerMetadata): Promise<Link> {
    const transport = new StreamableHTTPClientTransport(new URL(metadata.url), {
      requestInit: { headers: { authorization: `Bearer ${metadata.token}` }, redirect: "error" },
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 1,
      },
    });
    const client = new Client(server.getClientVersion() ?? { name: "", version: "" });
    try {
      await client.connect(transport, { timeout: 5_000 });
    } catch (error) {
      await transport.close().catch(() => undefined);
      throw error;
    }
    const next: Link = { metadata, client, transport, askToRetire: true };
    // The bridge ending this session (its event stream closes) is the first sign it is going.
    client.onerror = () => {
      void check();
    };
    return next;
  }

  /** Takes a new link, unless the proxy closed while it was being made. */
  async function adopt(next: Link): Promise<Link | null> {
    if (closing) {
      // End the session this link opened. Otherwise the bridge keeps it until its lease runs out
      // and stays up with no client.
      await drop(next);
      return null;
    }
    link = next;
    if (listed !== null && listed !== next.metadata.version)
      void server.sendToolListChanged().catch(() => undefined);
    return next;
  }

  function relink(tries: number, waitMs = 0): Promise<Link | null> {
    linking ??= (async () => {
      for (let attempt = 0; attempt < tries; attempt++) {
        if (attempt) await delay(RELINK_DELAYS_MS[attempt] ?? 1_000);
        // A closed proxy must not start a bridge.
        if (closing) return null;
        try {
          return await adopt(await open(await discover(attempt ? 0 : waitMs)));
        } catch (error) {
          problem = reason(error);
          console.error(`[enarro-mcp] ${problem}`);
        }
      }
      return null;
    })().finally(() => {
      linking = null;
    });
    return linking;
  }

  /** The live link, the one being made, or one new try. */
  function live(): Promise<Link | null> {
    return link ? Promise.resolve(link) : (linking ?? relink(1));
  }

  async function drop(current: Link): Promise<void> {
    // A bridge that is still alive forgets this session now instead of when its lease ends.
    await Promise.race([current.transport.terminateSession().catch(() => undefined), delay(1_000)]);
    // Closing fails every call still waiting on this link.
    await current.client.close().catch(() => undefined);
  }

  /** `waitMs`: how long to give another client to start the next bridge. */
  function lost(current: Link, message: string, waitMs: number): void {
    if (link !== current) return;
    link = null;
    console.error(`[enarro-mcp] ${message}`);
    void drop(current);
    if (!closing) void relink(RELINK_DELAYS_MS.length, waitMs);
  }

  /** Pings the bridge; asks an older one to hand over once nothing needs it. */
  function check(): Promise<void> {
    checking ??= (async () => {
      const current = link;
      if (!current || closing) return;
      const ping = () => current.client.ping({ timeout: Math.min(config.pingMs, 5_000) });
      try {
        // A stale connection on wake must not delete a valid session. Retry only the ping.
        await ping().catch(() => ping());
      } catch {
        lost(
          current,
          "The shared Enarro MCP bridge stopped answering. Finding it again. No call is repeated.",
          HANDOVER_WAIT_MS,
        );
        return;
      }
      if (!current.askToRetire || !bridgeIsOlder(config, current.metadata)) return;
      const handover = await retireBroker(config, current.metadata);
      // This client asked, so it starts the next bridge at once.
      if (handover === "retired")
        lost(
          current,
          `The shared bridge ${current.metadata.version} handed over. Starting ${config.version}.`,
          0,
        );
      else if (handover === "refused") current.askToRetire = false;
    })().finally(() => {
      checking = null;
    });
    return checking;
  }

  const pings = setInterval(() => {
    void check();
  }, config.pingMs);

  server.oninitialized = () => {
    void live();
  };

  server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const current = await live();
    if (!current) {
      listed = "unreachable";
      return { tools: UNREACHABLE_TOOLS };
    }
    const result = await current.client.listTools(request.params, { signal: extra.signal });
    listed = current.metadata.version;
    return result;
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const current = await live();
    if (!current) return failure(problem);
    try {
      return await current.client.callTool(request.params, undefined, {
        signal: extra.signal,
        timeout: 90_000,
      });
    } catch {
      await check();
      return failure(link === current ? NO_ANSWER : RESTARTED);
    }
  });

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    clearInterval(pings);
    // A link still being made closes itself when it sees `closing`.
    const current = link;
    link = null;
    if (current) await drop(current);
    await server.close();
  }

  server.onclose = () => {
    void close();
  };
  return { server: mcp, close };
}

export async function runProxy(config: BridgeConfig, rawArgs: string[]): Promise<void> {
  const proxy = createProxy(config, (waitMs) => discoverBroker(config, rawArgs, waitMs));
  const stop = () => {
    void proxy.close().then(() => process.stdin.pause());
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdin.once("end", stop);
  await proxy.server.connect(
    new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 128 * 1024 }),
  );
}
