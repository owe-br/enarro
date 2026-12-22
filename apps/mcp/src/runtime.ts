import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  ExtensionIdSchema,
  EXTENSION_ID,
  MCP_DEFAULT_PORT,
  MCP_MAX_VIDEO_BYTES,
  MCP_PROTOCOL_VERSION,
  McpPortSchema,
} from "@enarro/shared";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };

export interface BridgeConfig {
  version: string;
  protocolVersion: number;
  extensionId: string;
  port: number;
  stateDir: string;
  maxRecordingBytes: number;
  pingMs: number;
  leaseMs: number;
  idleMs: number;
}

function positiveInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const value = Number(raw ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(
      `${name} must be a whole number from 1 to ${max}. Fix it and restart the MCP client.`,
    );
  }
  return value;
}

export function readConfig(
  args: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): BridgeConfig {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      broker: { type: "boolean" },
      "extension-id": { type: "string" },
      port: { type: "string" },
      "state-dir": { type: "string" },
      "max-recording-bytes": { type: "string" },
    },
  });
  const extensionId = ExtensionIdSchema.safeParse(
    values["extension-id"] ?? (env.ENARRO_EXTENSION_ID?.trim() || EXTENSION_ID),
  );
  if (!extensionId.success)
    throw new Error(
      "Pass --extension-id or set ENARRO_EXTENSION_ID with the 32-letter ID shown at chrome://extensions.",
    );
  const rawPort = values.port ?? (env.ENARRO_MCP_PORT?.trim() || undefined);
  const port = McpPortSchema.safeParse(rawPort === undefined ? MCP_DEFAULT_PORT : Number(rawPort));
  if (!port.success)
    throw new Error(
      "Pass --port or set ENARRO_MCP_PORT to a whole number from 1024 to 65535, then restart the MCP client.",
    );
  const rawMaxBytes =
    values["max-recording-bytes"] ?? (env.ENARRO_MCP_MAX_RECORDING_BYTES?.trim() || undefined);
  const maxRecordingBytes = z.coerce
    .number()
    .int()
    .positive()
    .max(MCP_MAX_VIDEO_BYTES)
    .parse(rawMaxBytes ?? MCP_MAX_VIDEO_BYTES);
  const envRuntimeDir = env.ENARRO_MCP_RUNTIME_DIR?.trim();
  const cache = env.XDG_CACHE_HOME;
  if (!values["state-dir"] && !envRuntimeDir && cache && !isAbsolute(cache))
    throw new Error("XDG_CACHE_HOME must be an absolute path.");
  return {
    version: pkg.version,
    protocolVersion: MCP_PROTOCOL_VERSION,
    extensionId: extensionId.data,
    port: port.data,
    stateDir: resolve(
      values["state-dir"] ??
        envRuntimeDir ??
        join(cache ?? join(homedir(), ".cache"), "enarro", "mcp"),
    ),
    maxRecordingBytes,
    pingMs: positiveInteger("ENARRO_MCP_PING_MS", env.ENARRO_MCP_PING_MS, 20_000),
    leaseMs: positiveInteger("ENARRO_MCP_LEASE_MS", env.ENARRO_MCP_LEASE_MS, 60_000),
    idleMs: positiveInteger("ENARRO_MCP_IDLE_MS", env.ENARRO_MCP_IDLE_MS, 10_000),
  };
}

export const BrokerMetadataSchema = z
  .object({
    kind: z.literal("enarro-mcp-broker"),
    version: z.string().min(1).max(40),
    protocolVersion: z.number().int().positive(),
    port: McpPortSchema,
    extensionId: ExtensionIdSchema,
    maxRecordingBytes: z.number().int().positive().max(MCP_MAX_VIDEO_BYTES),
    url: z.url(),
    token: z.string().regex(/^[0-9a-f]{64}$/),
    pid: z.number().int().positive(),
  })
  .strict();
export type BrokerMetadata = z.infer<typeof BrokerMetadataSchema>;

export function metadataPath(config: Pick<BridgeConfig, "stateDir" | "port">): string {
  return join(config.stateDir, `broker-${config.port}.json`);
}

export function recordingsDir(config: Pick<BridgeConfig, "stateDir">): string {
  return join(config.stateDir, "recordings");
}

export function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function privateDirectory(path: string): Promise<void> {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const segment of absolute.slice(current.length).split("/").filter(Boolean)) {
    current = join(current, segment);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error(
        "The MCP folder path contains a file or symbolic link. Choose a real private folder with --state-dir or ENARRO_MCP_RUNTIME_DIR.",
      );
  }
  const stat = await lstat(absolute);
  if ((stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.())
    throw new Error(
      "The MCP folder must be owned by you with mode 700. Choose a private folder with --state-dir or ENARRO_MCP_RUNTIME_DIR.",
    );
}

async function readMetadataEntry(
  config: Pick<BridgeConfig, "stateDir" | "port">,
): Promise<{ metadata: BrokerMetadata; ino: number; dev: number } | null> {
  const path = metadataPath(config);
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return null;
    throw new Error(
      "The MCP runtime file cannot be opened safely. Choose another --state-dir or ENARRO_MCP_RUNTIME_DIR. No file was changed.",
    );
  }
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > 4096
    )
      throw new Error(
        "The MCP runtime file is not a private mode-600 file owned by you. Choose another --state-dir or ENARRO_MCP_RUNTIME_DIR. No file was changed.",
      );
    let body: unknown;
    try {
      body = JSON.parse(await file.readFile("utf8"));
    } catch {
      throw new Error(
        "The MCP runtime file is not valid JSON. Choose another --state-dir or ENARRO_MCP_RUNTIME_DIR. No file was changed.",
      );
    }
    const result = BrokerMetadataSchema.safeParse(body);
    if (!result.success)
      throw new Error(
        "This runtime file was not created by Enarro MCP. Choose another --state-dir or ENARRO_MCP_RUNTIME_DIR. No file was changed.",
      );
    const metadata = result.data;
    const url = new URL(metadata.url);
    if (
      url.hostname !== "127.0.0.1" ||
      url.protocol !== "http:" ||
      url.pathname !== "/mcp" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.port ||
      metadata.port !== config.port
    )
      throw new Error(
        "The MCP runtime file points outside this local bridge. Choose another --state-dir or ENARRO_MCP_RUNTIME_DIR. No file was changed.",
      );
    return { metadata, ino: stat.ino, dev: stat.dev };
  } finally {
    await file.close();
  }
}

export async function readBrokerMetadata(
  config: Pick<BridgeConfig, "stateDir" | "port">,
): Promise<BrokerMetadata | null> {
  return (await readMetadataEntry(config))?.metadata ?? null;
}

export async function publishBrokerMetadata(
  config: Pick<BridgeConfig, "stateDir" | "port">,
  metadata: BrokerMetadata,
): Promise<void> {
  const path = metadataPath(config);
  // Inspect any existing file first so a foreign or unsafe file is never replaced.
  await readMetadataEntry(config);
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(JSON.stringify(BrokerMetadataSchema.parse(metadata)));
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function removeBrokerMetadata(
  config: Pick<BridgeConfig, "stateDir" | "port">,
  token: string,
): Promise<void> {
  const path = metadataPath(config);
  const current = await readMetadataEntry(config).catch(() => null);
  if (!current || !sameToken(current.metadata.token, token)) return;
  const stat = await lstat(path).catch(() => null);
  if (stat && stat.ino === current.ino && stat.dev === current.dev && !stat.isSymbolicLink())
    await unlink(path).catch(() => undefined);
}

/** The order of two plain versions such as "0.1.10" (1, 0 or -1), or null when one is unreadable. */
export function compareVersions(a: string, b: string): number | null {
  const plain = /^\d+(?:\.\d+){0,3}$/;
  if (!plain.test(a) || !plain.test(b)) return null;
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export const RetireRequestSchema = z
  .object({
    version: z.string().min(1).max(40),
    protocolVersion: z.number().int().positive(),
  })
  .strict();

const RetireAnswerSchema = z.discriminatedUnion("retired", [
  z.object({ retired: z.literal(true) }).strict(),
  z.object({ retired: z.literal(false), reason: z.enum(["busy", "not-newer"]) }).strict(),
]);
export type RetireAnswer = z.infer<typeof RetireAnswerSchema>;

/**
 * Whether this client is a later release than the bridge on the same protocol.
 * ponytail: a handover stays within one protocol. A bridge accepts only an extension that speaks
 * its own protocol, and older clients cannot start a bridge of theirs while a newer one runs, so
 * a handover across protocols could cut off an extension that has not updated yet. Once a second
 * protocol exists, let a bridge accept both, then hand over across them.
 */
export function bridgeIsOlder(
  config: Pick<BridgeConfig, "version" | "protocolVersion">,
  bridge: Pick<BrokerMetadata, "version" | "protocolVersion">,
): boolean {
  return (
    bridge.protocolVersion === config.protocolVersion &&
    compareVersions(config.version, bridge.version) === 1
  );
}

/** The bridge's own answer for the runtime file that names it, or null when nothing answers. */
async function readHealth(metadata: BrokerMetadata): Promise<BrokerMetadata | null> {
  let response: Response;
  try {
    response = await fetch(new URL("/health", metadata.url), {
      headers: { authorization: `Bearer ${metadata.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(500),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const parsed = BrokerMetadataSchema.safeParse(await response.json().catch(() => null));
  if (
    !parsed.success ||
    !sameToken(parsed.data.token, metadata.token) ||
    parsed.data.url !== metadata.url
  )
    return null;
  return parsed.data;
}

/**
 * Asks an older bridge to hand over to this client. It agrees only while no recording needs it,
 * and is gone (its port free, its runtime file removed) by the time it says yes. Bridges up to
 * 0.1.9 have no such request and answer 404, like any other refusal. `no-answer`: the request
 * failed but the bridge still answers, so it stays and is asked again later.
 */
export async function retireBroker(
  config: Pick<BridgeConfig, "version" | "protocolVersion">,
  metadata: BrokerMetadata,
): Promise<"retired" | "busy" | "refused" | "no-answer"> {
  let response: Response;
  try {
    response = await fetch(new URL("/retire", metadata.url), {
      method: "POST",
      headers: {
        authorization: `Bearer ${metadata.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: config.version, protocolVersion: config.protocolVersion }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // A failed request proves nothing: a bridge that is still there may be running a recording.
    return (await readHealth(metadata)) ? "no-answer" : "retired";
  }
  // A bridge that is already shutting down answers 503: it is leaving either way.
  if (response.status === 503) return "retired";
  const answer = RetireAnswerSchema.safeParse(await response.json().catch(() => null));
  if (!answer.success) return "refused";
  if (answer.data.retired) return "retired";
  return answer.data.reason === "busy" ? "busy" : "refused";
}

/**
 * Whether this client can use the bridge a runtime file names: `ready`, `absent` when nothing
 * answers for it, or `retired` when it was older and left for this client. Throws when it can
 * never be used, and says why.
 */
export async function brokerReady(
  config: BridgeConfig,
  metadata: BrokerMetadata,
): Promise<"ready" | "absent" | "retired"> {
  const bridge = await readHealth(metadata);
  if (!bridge) return "absent";
  if (
    metadata.extensionId !== config.extensionId ||
    bridge.extensionId !== config.extensionId ||
    metadata.maxRecordingBytes !== config.maxRecordingBytes ||
    bridge.maxRecordingBytes !== config.maxRecordingBytes
  ) {
    throw new Error(
      `Another Enarro MCP broker on port ${config.port} uses a different extension ID or recording limit. Use matching settings, or pick a separate --port and --state-dir. The running broker was left alone.`,
    );
  }
  if (bridge.protocolVersion !== config.protocolVersion) {
    throw new Error(
      `An Enarro MCP bridge that speaks another protocol is already using port ${config.port}. This client is ${config.version} (protocol ${config.protocolVersion}); the bridge is ${bridge.version} (protocol ${bridge.protocolVersion}). Update enarro-mcp in every MCP client that uses it (for Claude Code, the Enarro plugin), restart them and reconnect. The running bridge was left alone.`,
    );
  }
  const handover = bridgeIsOlder(config, bridge) ? await retireBroker(config, metadata) : null;
  if (handover === "retired") return "retired";
  // The protocol is the contract between clients, the bridge and the extension, so a bridge from
  // another release still works while it is busy, or when it predates handing over (0.1.9 and
  // older). The proxy asks a busy one again on every ping and takes over once it is free.
  // ponytail: a bridge from 0.1.9 or older cannot hand over, so it stays until every client using
  // it has restarted. When a newer bridge takes over, a client from 0.1.9 or older loses its link
  // for good (it predates reconnecting) and needs one manual reconnect.
  if (bridge.version !== config.version) {
    let note = `Both speak protocol ${config.protocolVersion}, so this client uses it.`;
    if (handover === "busy")
      note = `A recording is using it right now, so this client uses it too and moves it to ${config.version} after that recording.`;
    else if (handover === "refused")
      note += ` The bridge moves to ${config.version} once every Enarro MCP client has restarted.`;
    else if (handover === "no-answer")
      note += ` It did not answer a request to move to ${config.version}, so this client asks again soon.`;
    console.error(
      `[enarro-mcp] The shared bridge on port ${config.port} is ${bridge.version} and this client is ${config.version}. ${note}`,
    );
  }
  return "ready";
}

function spawnBroker(rawArgs: string[]): { error: Error | null } {
  const entry = process.argv[1];
  if (!entry) throw new Error("The MCP entry file is missing. Reinstall enarro-mcp and reconnect.");
  const forwardArgs = rawArgs.filter((arg) => arg !== "--broker");
  const child = spawn(process.execPath, [resolve(entry), "--broker", ...forwardArgs], {
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  const launch: { error: Error | null } = { error: null };
  child.on("error", (error) => {
    launch.error = error;
  });
  child.unref();
  return launch;
}

/**
 * Finds the shared bridge, or starts one. `waitMs` first gives another client that long to start
 * it: after a handover, the newer client starts the bridge and every other client finds it.
 */
export async function discoverBroker(
  config: BridgeConfig,
  rawArgs: string[],
  waitMs = 0,
): Promise<BrokerMetadata> {
  await privateDirectory(config.stateDir);
  let spawnAt = Date.now() + waitMs;
  const deadline = spawnAt + 8_000;
  let launch: { error: Error | null } | null = null;
  while (Date.now() < deadline) {
    if (launch?.error) throw launch.error;
    const metadata = await readBrokerMetadata(config);
    const state = metadata ? await brokerReady(config, metadata) : "absent";
    if (metadata && state === "ready") return metadata;
    // An older bridge left for this client, maybe after it won the port from the one this client
    // started: start the next one now.
    if (state === "retired") {
      launch = null;
      spawnAt = 0;
    }
    if (!launch && Date.now() >= spawnAt) launch = spawnBroker(rawArgs);
    await Bun.sleep(50);
  }
  throw new Error(
    `Enarro could not start or find its shared MCP bridge on port ${config.port}. Another program may own that port, or the broker could not start. Close the other program or use a free ENARRO_MCP_PORT that matches Settings -> MCP, then reconnect. No listener was stopped.`,
  );
}
