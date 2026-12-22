import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import { link, open, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import {
  MCP_BINARY_HEADER_BYTES,
  MCP_FEATURE_STATUS_HOLD,
  MCP_FEATURES_SINCE,
  MCP_MAX_CHUNK_BYTES,
  MCP_PROTOCOL_VERSION,
  McpBrowserMessageSchema,
  McpRecordingInputSchema,
  decodeMcpChunk,
  type McpBrowserMessage,
  type McpProviderInfo,
  type McpRecordingInput,
  type McpRecordingStatus,
  type McpServerMessage,
} from "@enarro/shared";
import { MEDIA_HEADER_BYTES, mediaHeaderMatches } from "../../../packages/shared/src/media.ts";
import { compareVersions, recordingsDir, type BridgeConfig } from "./runtime.ts";

const COMMAND_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 4_000;
const EXPORT_TIMEOUT_MS = 30_000;
const MAX_REQUESTS = 100;

const NOT_CONNECTED =
  "Enarro is not connected to this bridge.\n" +
  "Cause: the bridge is turned off in Enarro, the extension is not installed, its background worker is asleep, or it uses a different port.\n" +
  "Fix: turn on Enable the bridge in Enarro under Settings -> MCP, then open Enarro's side panel once to wake it. It connects on its own within 30 seconds. Call health again then.";

/** The first Enarro release that runs setupSteps. An older one drops the connection on the field. */
const SETUP_STEPS_SINCE = [0, 1, 9];
/** The first Enarro release that reads a plan's captions. An older one drops the connection on the field. */
const CAPTIONS_SINCE = [0, 2, 0];
/** The first Enarro release that signs in with an AI app's logins. An older one drops the connection on the field. */
const LOGINS_SINCE = [0, 3, 21];

const updateNeeded = (version: string, field: string, since: readonly number[], or: string) =>
  `Enarro ${version} is connected, and ${field} need Enarro ${since.join(".")} or newer. No request was sent.\n` +
  "Fix: ask the user to update Enarro (for a developer build: load the new build, then reload Enarro in chrome://extensions). Call health to see the new version.\n" +
  `Or: ${or}`;

/** Whether an extension version such as "0.1.10" is at least `minimum`. An unreadable one is not. */
export function versionAtLeast(version: string, minimum: readonly number[]): boolean {
  return (compareVersions(version, minimum.join(".")) ?? -1) >= 0;
}

const terminal = (state: McpRecordingStatus["state"]) =>
  ["complete", "stopped", "failed", "unknown"].includes(state);

/**
 * How long a finished video that is not saved yet keeps this bridge from handing over.
 * ponytail: a video nobody saves holds every client on this release for up to 30 minutes, and
 * after the handover its AI app can no longer save it (it stays in Enarro). Moving the request to
 * the new bridge would remove both limits.
 */
const SAVE_WINDOW_MS = 30 * 60_000;

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

interface Artifact {
  path: string;
  bytes: number;
  mimeType: string;
  sha256: string;
}

export interface HealthReport {
  connected: boolean;
  port: number;
  extension: { id: string; version: string } | null;
  expectedExtensionId: string;
  outputDirectory: string;
  provider: McpProviderInfo | null;
  problem: string | null;
  next: string;
}

interface RecordingRecord {
  clientId: string;
  status: McpRecordingStatus;
  wireRevision: number;
  wireStatus?: string;
  revision: number;
  waiters: Set<() => void>;
  needsSync: boolean;
  stopSent: boolean;
  artifact?: Artifact;
  exportState: "none" | "saving" | "saved" | "failed";
  exportError?: string;
  /** When it first reached a final state. */
  endedAt?: number;
}

/**
 * Whether this request's video may still be saved through this bridge: it is complete, or its
 * state is unconfirmed since the extension dropped, it is not saved, it fits the export limit
 * and it ended less than SAVE_WINDOW_MS ago. Export permission does not matter: the person can
 * still give it, and the extension takes it back when it disconnects.
 */
export function awaitingSave(
  record: Pick<RecordingRecord, "status" | "needsSync" | "artifact" | "endedAt">,
  maxRecordingBytes: number,
  now = Date.now(),
): boolean {
  if (record.artifact) return false;
  if (record.status.state !== "complete" && !record.needsSync) return false;
  if (record.status.media && record.status.media.bytes > maxRecordingBytes) return false;
  return record.endedAt === undefined || now - record.endedAt < SAVE_WINDOW_MS;
}

interface PendingCommand {
  clientId: string;
  requestId: string;
  resolve: (status: McpRecordingStatus) => void;
  reject: (error: BridgeError) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingHealth {
  resolve: (info: McpProviderInfo | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingClose {
  clientId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SocketData {
  authenticated: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
}

interface Transfer {
  clientId: string;
  commandId: string;
  requestId: string;
  recordingId: string;
  socket: ServerWebSocket<SocketData>;
  record: RecordingRecord;
  partPath: string;
  finalPath: string;
  mimeType: string;
  expectedBytes: number;
  receivedBytes: number;
  sequence: number;
  prefix: Uint8Array;
  prefixLength: number;
  hash: Hash;
  file?: FileHandle;
  ownsPart: boolean;
  timer: ReturnType<typeof setTimeout>;
  busy: boolean;
  cancelled: boolean;
  finalizing: boolean;
  cleanup?: Promise<void>;
}

function providerAdvice(info: McpProviderInfo): string | null {
  if (info.ready) return null;
  if (!info.provider)
    return "Enarro is connected, but no AI provider is set up yet. Add one under Settings -> AI: a Google key is enough. Recording without AI still works.";
  if (info.auth === "subscription")
    return `Enarro is connected, but ${info.provider} needs a fresh sign-in. Sign in again under Settings -> AI, or pick another AI.`;
  return `Enarro is connected, but ${info.provider} has no saved API key. Add a key under Settings -> AI, or pick another AI.`;
}

/** One MCP session's view and request scope on the shared local broker. */
export class ClientRecordingBridge {
  readonly records = new Map<string, RecordingRecord>();
  activeId: string | null = null;
  closed = false;

  constructor(
    readonly clientId: string,
    readonly clientName: string | undefined,
    private readonly owner: RecordingBridge,
  ) {}

  async health(): Promise<HealthReport> {
    const provider = this.owner.connected ? await this.owner.healthInfo() : null;
    const providerNote = provider ? providerAdvice(provider) : null;
    const next = this.owner.problem
      ? this.owner.problem
      : !this.owner.connected
        ? NOT_CONNECTED
        : providerNote
          ? providerNote
          : provider?.activeRecording
            ? "Enarro is connected, and a recording is already running. Wait for it to finish before requesting a new video."
            : "Ready. Call request_recording to send a video request to Enarro's chat.";
    return {
      connected: this.owner.connected,
      port: this.owner.port,
      extension: this.owner.extension,
      expectedExtensionId: this.owner.config.extensionId,
      outputDirectory: this.owner.outputDirectory,
      provider,
      problem: this.owner.problem,
      next,
    };
  }

  requestRecording(input: McpRecordingInput) {
    return this.owner.requestRecording(this, input);
  }

  getStatus(requestId: string, waitSeconds = 0) {
    return this.owner.getStatus(this, requestId, waitSeconds);
  }

  stop(requestId: string) {
    return this.owner.stop(this, requestId);
  }

  saveRecording(requestId: string) {
    return this.owner.saveRecording(this, requestId);
  }

  wakeAll(): void {
    for (const record of this.records.values()) this.owner.bump(record);
  }
}

/** One local broker owns the extension WebSocket and routes isolated MCP clients. */
export class RecordingBridge {
  readonly brokerId = crypto.randomUUID();
  readonly outputDirectory: string;
  extension: { id: string; version: string } | null = null;
  problem: string | null = null;

  private listener: Server<SocketData> | null = null;
  private socket: ServerWebSocket<SocketData> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly clients = new Map<string, ClientRecordingBridge>();
  private readonly closing = new Map<string, () => void>();
  private readonly closingRequests = new Set<string>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly pendingHealth = new Map<string, PendingHealth>();
  private readonly pendingClose = new Map<string, PendingClose>();
  private readonly operations = new Set<Promise<void>>();
  private transfer: Transfer | null = null;
  private everConnected = false;
  private closed = false;
  private retiring = false;

  constructor(readonly config: BridgeConfig) {
    this.outputDirectory = recordingsDir(config);
  }

  get connected(): boolean {
    return this.socket?.data.authenticated === true && this.extension !== null;
  }

  get port(): number {
    return this.listener?.port ?? this.config.port;
  }

  listen(): void {
    try {
      this.listener = Bun.serve<SocketData>({
        hostname: "127.0.0.1",
        port: this.config.port,
        fetch: (request, server) => {
          const url = new URL(request.url);
          if (
            request.headers.get("host") !== `127.0.0.1:${this.config.port}` ||
            request.headers.get("origin") !== `chrome-extension://${this.config.extensionId}`
          )
            return new Response("Only the configured Enarro extension can connect.", {
              status: 403,
            });
          if (url.search || request.method !== "GET")
            return new Response("Not found", { status: 404 });
          if (url.pathname === "/health")
            return Response.json(
              {
                name: "enarro-mcp",
                version: this.config.version,
                protocolVersion: MCP_PROTOCOL_VERSION,
                connected: this.connected,
              },
              { headers: { "cache-control": "no-store" } },
            );
          if (url.pathname !== "/ws") return new Response("Not found", { status: 404 });
          if (server.upgrade(request, { data: { authenticated: false } })) return undefined;
          return new Response("WebSocket required", { status: 400 });
        },
        websocket: {
          maxPayloadLength: MCP_MAX_CHUNK_BYTES + MCP_BINARY_HEADER_BYTES,
          backpressureLimit: 1024 * 1024,
          closeOnBackpressureLimit: true,
          perMessageDeflate: false,
          open: (socket) => {
            socket.data.authTimer = setTimeout(() => {
              if (!socket.data.authenticated) socket.close(1008, "Handshake timed out");
            }, 3_000);
          },
          message: (socket, message) => this.receive(socket, message),
          close: (socket) => this.disconnected(socket),
        },
      });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EADDRINUSE")
        throw new BridgeError(
          "port-busy",
          `Port ${this.config.port} is already in use. Close the other program or choose a free ENARRO_MCP_PORT that matches Settings -> MCP. No process was stopped.`,
        );
      throw error;
    }
    this.pingTimer = setInterval(() => {
      this.ping();
      for (const clientId of this.closing.keys()) this.drainClient(clientId);
    }, this.config.pingMs);
  }

  /**
   * Whether a newer bridge has to wait. A request is active from the moment it is sent until it
   * ends, including while it waits for the person in Enarro's chat or its result is uncertain
   * (`activeId`). A video that may still be saved counts (`awaitingSave`), and so does an export
   * being written. Everything else ends with the bridge: the AI app learns the bridge restarted,
   * and saved videos stay in the recordings folder.
   */
  get busy(): boolean {
    if (this.transfer || this.operations.size > 0) return true;
    for (const client of this.clients.values()) {
      if (client.activeId) return true;
      for (const record of client.records.values())
        if (awaitingSave(record, this.config.maxRecordingBytes)) return true;
    }
    return false;
  }

  /** Agrees to hand over to a newer bridge unless busy, and takes no new command after that. */
  retire(): boolean {
    if (this.busy) return false;
    this.retiring = true;
    return true;
  }

  createClient(clientId: string, clientName?: string): ClientRecordingBridge {
    const cleanName = clientName?.trim().slice(0, 120) || undefined;
    const client = new ClientRecordingBridge(clientId, cleanName, this);
    this.clients.set(clientId, client);
    this.ping();
    return client;
  }

  closeClient(clientId: string): Promise<void> {
    const client = this.clients.get(clientId);
    if (!client) return Promise.resolve();
    this.clients.delete(clientId);
    client.closed = true;
    client.activeId = null;
    client.wakeAll();
    this.rejectPending(clientId);
    if (this.transfer?.clientId === clientId && !this.transfer.finalizing)
      this.failTransfer(
        this.transfer,
        "The MCP client closed during export. The partial file was not saved as a video.",
      );
    if (!this.everConnected && !this.socket) return Promise.resolve();
    const drained = new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(expiry);
        this.closing.delete(clientId);
        resolve();
      };
      // If the extension stays disconnected past the lease window, its own lease retires this client.
      const expiry = setTimeout(finish, this.config.leaseMs);
      this.closing.set(clientId, finish);
    });
    this.ping();
    this.drainClient(clientId);
    return drained;
  }

  private drainClient(clientId: string): void {
    if (!this.connected || this.closingRequests.has(clientId) || this.closed) return;
    this.closingRequests.add(clientId);
    const commandId = crypto.randomUUID();
    const wait = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingClose.delete(commandId);
        reject(new Error("close-timeout"));
      }, COMMAND_TIMEOUT_MS);
      this.pendingClose.set(commandId, { clientId, resolve, reject, timer });
      try {
        this.send({ type: "close-client", commandId, clientId });
      } catch (error) {
        clearTimeout(timer);
        this.pendingClose.delete(commandId);
        reject(error instanceof Error ? error : new Error("close-send-failed"));
      }
    });
    void wait
      .then(() => {
        this.closing.get(clientId)?.();
        this.closing.delete(clientId);
      })
      .catch(() => {
        // Only cleanup retries across reconnect. Never a recording request or browser action.
      })
      .finally(() => {
        this.closingRequests.delete(clientId);
      });
  }

  async healthInfo(): Promise<McpProviderInfo | null> {
    if (!this.connected || this.closed) return null;
    const commandId = crypto.randomUUID();
    return new Promise<McpProviderInfo | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingHealth.delete(commandId);
        resolve(null);
      }, HEALTH_TIMEOUT_MS);
      this.pendingHealth.set(commandId, { resolve, timer });
      try {
        this.send({ type: "health-request", commandId });
      } catch {
        clearTimeout(timer);
        this.pendingHealth.delete(commandId);
        resolve(null);
      }
    });
  }

  private requireClient(client: ClientRecordingBridge): void {
    if (this.retiring)
      throw new BridgeError(
        "bridge-restarting",
        "A newer Enarro bridge is taking over. Nothing was sent to Enarro. Call health, then try again.",
      );
    if (this.closed || client.closed)
      throw new BridgeError("closed", "This MCP session has closed. Restart the MCP client.");
    if (!this.connected) throw new BridgeError("not-connected", this.problem ?? NOT_CONNECTED);
  }

  private record(client: ClientRecordingBridge, requestId: string): RecordingRecord {
    const record = client.records.get(requestId);
    if (!record)
      throw new BridgeError(
        "unknown-request",
        "This MCP session cannot access that request. It may belong to another session, or the original connection may have expired. Check the chat and recordings in Enarro before requesting another video. Nothing was replayed.",
      );
    return record;
  }

  /** Every status change passes here. */
  bump(record: RecordingRecord): void {
    if (record.endedAt === undefined && terminal(record.status.state)) record.endedAt = Date.now();
    record.revision++;
    for (const wake of [...record.waiters]) wake();
  }

  private view(record: RecordingRecord) {
    return {
      ...record.status,
      connected: this.connected,
      statusConfirmed: !record.needsSync && record.status.state !== "unknown",
      stopRequested: record.stopSent,
      exportState: record.exportState,
      ...(record.exportError ? { exportError: record.exportError } : {}),
      ...(record.artifact ? { artifact: record.artifact } : {}),
    };
  }

  private applyStatus(clientId: string, status: McpRecordingStatus): void {
    const client = this.clients.get(clientId);
    const record = client?.records.get(status.requestId);
    if (!client || !record || status.revision < record.wireRevision) return;
    if (record.wireRevision >= 0 && terminal(record.status.state) && !terminal(status.state))
      return;
    if (record.status.runId && status.runId !== record.status.runId) return;
    if (record.status.recordingId && status.recordingId !== record.status.recordingId) return;
    const wireStatus = JSON.stringify(status);
    if (
      status.revision === record.wireRevision &&
      (!record.needsSync || wireStatus !== record.wireStatus)
    )
      return;
    record.status = status;
    record.wireRevision = status.revision;
    record.wireStatus = wireStatus;
    record.needsSync = false;
    if (terminal(status.state) && client.activeId === status.requestId) client.activeId = null;
    if (
      this.transfer?.clientId === clientId &&
      this.transfer.requestId === status.requestId &&
      (!status.exportAllowed || status.state !== "complete")
    )
      this.failTransfer(
        this.transfer,
        "Export permission changed. Review this recording in Enarro and allow export before trying again.",
      );
    this.bump(record);
  }

  private ping(): void {
    if (!this.connected || this.closed) return;
    try {
      this.send({ type: "ping", clientIds: [...this.clients.keys()] });
    } catch {
      /* A closing socket cleans itself up on close. */
    }
  }

  private send(message: McpServerMessage, socket = this.socket): void {
    if (!socket?.data.authenticated || socket.send(JSON.stringify(message)) === 0)
      throw new BridgeError(
        "connection-lost",
        "The extension connection was lost. Call health and get_status before trying again. No command will be replayed.",
      );
  }

  private command(
    message: Extract<McpServerMessage, { type: "request" | "status-request" | "stop" }>,
    requestId: string,
  ): Promise<McpRecordingStatus> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.commandId);
        reject(
          new BridgeError(
            "timeout",
            "Enarro did not confirm this command. It may already have received it. Call get_status and check Enarro before trying again. The command was not repeated.",
          ),
        );
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(message.commandId, {
        clientId: message.clientId,
        requestId,
        resolve,
        reject,
        timer,
      });
      try {
        this.send(message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(message.commandId);
        reject(
          error instanceof BridgeError
            ? error
            : new BridgeError(
                "connection-lost",
                "The extension disconnected. Check Enarro before trying again.",
              ),
        );
      }
    });
  }

  async requestRecording(client: ClientRecordingBridge, input: McpRecordingInput) {
    const { setupSteps, captions, logins, ...parsed } = McpRecordingInputSchema.parse(input);
    this.requireClient(client);
    const version = this.extension?.version ?? "";
    if (setupSteps?.length && !versionAtLeast(version, SETUP_STEPS_SINCE))
      throw new BridgeError(
        "update-needed",
        updateNeeded(
          version,
          "setupSteps",
          SETUP_STEPS_SINCE,
          "ask the user to do the setup by hand first, such as signing in, then send the request again without setupSteps.",
        ),
      );
    // Captions with no words caption nothing, so they need no update and stay off the wire.
    const captioned = captions?.some(Boolean) ? captions : undefined;
    if (captioned && !versionAtLeast(version, CAPTIONS_SINCE))
      throw new BridgeError(
        "update-needed",
        updateNeeded(
          version,
          "captions",
          CAPTIONS_SINCE,
          "send the request again without captions. The video's caption file in Enarro then names each action Enarro takes.",
        ),
      );
    if (logins?.length && !versionAtLeast(version, LOGINS_SINCE))
      throw new BridgeError(
        "update-needed",
        updateNeeded(
          version,
          "logins",
          LOGINS_SINCE,
          "send the request again without logins. If a site asks for a password, Enarro hands that sign-in to the user.",
        ),
      );
    if (client.activeId)
      throw new BridgeError(
        "busy",
        `Request ${client.activeId} is still active or its result is uncertain. Call get_status or stop for that request. No new request was sent.`,
      );
    for (const other of this.clients.values()) {
      if (other !== client && other.activeId)
        throw new BridgeError(
          "busy",
          "Another MCP client already has an active recording request in Enarro. Wait for it to finish before requesting another video. No new request was sent.",
        );
    }
    if (client.records.size >= MAX_REQUESTS)
      throw new BridgeError(
        "session-full",
        "This MCP session has kept 100 requests. Restart this client to start a new session. Saved videos stay in the recordings folder.",
      );
    const requestId = crypto.randomUUID();
    const record: RecordingRecord = {
      clientId: client.clientId,
      status: {
        requestId,
        revision: 0,
        state: "awaiting_user",
        message:
          "Sent to Enarro. Call get_status to see whether it records on its own or waits for the user in Enarro.",
        exportAllowed: false,
      },
      revision: 0,
      wireRevision: -1,
      waiters: new Set(),
      needsSync: false,
      stopSent: false,
      exportState: "none",
    };
    client.records.set(requestId, record);
    client.activeId = requestId;
    try {
      await this.command(
        {
          type: "request",
          clientId: client.clientId,
          commandId: crypto.randomUUID(),
          request: {
            ...parsed,
            // An empty list means no setup, and an older extension refuses the field itself.
            ...(setupSteps?.length ? { setupSteps } : {}),
            ...(captioned ? { captions: captioned } : {}),
            // Sent once to Enarro, never kept here or echoed in a status.
            ...(logins?.length ? { logins } : {}),
            requestId,
            ...(client.clientName ? { clientName: client.clientName } : {}),
          },
        },
        requestId,
      );
    } catch (error) {
      if (record.wireRevision >= 0 && !record.needsSync) return this.view(record);
      if (
        record.needsSync ||
        (error instanceof BridgeError && ["timeout", "connection-lost"].includes(error.code))
      ) {
        record.needsSync = true;
        record.status = {
          ...record.status,
          state: "unknown",
          exportAllowed: false,
          message:
            "Enarro has not confirmed receipt. Check Enarro's chat and get_status. This request will not be sent again.",
        };
        this.bump(record);
        return this.view(record);
      }
      record.status = {
        ...record.status,
        state: "failed",
        exportAllowed: false,
        message: error instanceof Error ? error.message : "Enarro rejected this request.",
      };
      if (client.activeId === requestId) client.activeId = null;
      this.bump(record);
      return this.view(record);
    }
    return this.view(record);
  }

  async getStatus(client: ClientRecordingBridge, requestId: string, waitSeconds = 0) {
    const record = this.record(client, requestId);
    if (record.needsSync && this.connected) this.sync(client, requestId);
    if (waitSeconds > 0) {
      const revision = record.revision;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          record.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(55, Math.max(0, waitSeconds)) * 1000);
        record.waiters.add(wake);
        if (record.revision !== revision || this.closed || client.closed) wake();
      });
    }
    return this.view(record);
  }

  async stop(client: ClientRecordingBridge, requestId: string) {
    const record = this.record(client, requestId);
    if (record.stopSent || (terminal(record.status.state) && !record.needsSync))
      return this.view(record);
    this.requireClient(client);
    record.stopSent = true;
    this.bump(record);
    try {
      await this.command(
        { type: "stop", clientId: client.clientId, commandId: crypto.randomUUID(), requestId },
        requestId,
      );
    } catch (error) {
      record.needsSync = true;
      record.status = {
        ...record.status,
        message:
          error instanceof Error
            ? error.message
            : "The stop was not confirmed. Check Enarro before trying again.",
        exportAllowed: false,
      };
      this.bump(record);
    }
    return this.view(record);
  }

  saveRecording(client: ClientRecordingBridge, requestId: string) {
    const record = this.record(client, requestId);
    if (record.artifact) return { ...this.view(record), state: "saved" };
    if (record.exportState === "saving") return { ...this.view(record), state: "saving" };
    this.requireClient(client);
    if (record.needsSync) {
      this.sync(client, requestId);
      return { ...this.view(record), state: "status_pending" };
    }
    if (record.status.state !== "complete" || !record.status.recordingId || !record.status.media)
      throw new BridgeError(
        "not-complete",
        "This request has no completed video to save. Check get_status, then finish the recording in Enarro.",
      );
    if (!record.status.exportAllowed)
      return {
        ...this.view(record),
        state: "needs_user",
        message:
          "This video needs the user's OK first: in Enarro under Settings -> MCP, they allow local export for it. Then call save_recording again. Nothing was exported.",
      };
    if (this.transfer)
      throw new BridgeError(
        "export-busy",
        "Another video is being saved. Wait for its get_status result before saving this one.",
      );
    if (record.status.media.bytes > this.config.maxRecordingBytes)
      throw new BridgeError(
        "video-too-large",
        `This video exceeds the local export limit of ${this.config.maxRecordingBytes} bytes. Choose a shorter recording or restart with a higher ENARRO_MCP_MAX_RECORDING_BYTES, up to 536870912.`,
      );
    const commandId = crypto.randomUUID();
    const fileId = crypto.randomUUID();
    const mimeType = record.status.media.mimeType.split(";")[0] ?? "";
    const transfer: Transfer = {
      clientId: client.clientId,
      commandId,
      requestId,
      recordingId: record.status.recordingId,
      socket: this.socketForExport(client),
      record,
      partPath: join(this.outputDirectory, `${fileId}.part`),
      finalPath: join(
        this.outputDirectory,
        `${fileId}.${mimeType === "video/mp4" ? "mp4" : "webm"}`,
      ),
      mimeType,
      expectedBytes: record.status.media.bytes,
      receivedBytes: 0,
      sequence: 0,
      // ponytail: inspect at most 4 KiB; stream EBML parsing if capture headers grow beyond it.
      prefix: new Uint8Array(MEDIA_HEADER_BYTES),
      prefixLength: 0,
      hash: createHash("sha256"),
      ownsPart: false,
      timer: setTimeout(
        () =>
          this.failTransfer(
            transfer,
            "The video transfer timed out. Check Enarro's connection, then call save_recording again.",
          ),
        EXPORT_TIMEOUT_MS,
      ),
      busy: false,
      cancelled: false,
      finalizing: false,
    };
    this.transfer = transfer;
    record.exportState = "saving";
    delete record.exportError;
    this.bump(record);
    try {
      this.send({
        type: "export-request",
        clientId: client.clientId,
        commandId,
        requestId,
        recordingId: transfer.recordingId,
      });
    } catch (error) {
      this.failTransfer(
        transfer,
        error instanceof Error
          ? error.message
          : "The video transfer could not start. Check Enarro's connection and try again.",
      );
      return { ...this.view(record), state: "failed" };
    }
    return { ...this.view(record), state: "saving" };
  }

  private socketForExport(client: ClientRecordingBridge): ServerWebSocket<SocketData> {
    this.requireClient(client);
    if (!this.socket) throw new BridgeError("not-connected", NOT_CONNECTED);
    return this.socket;
  }

  private sync(client: ClientRecordingBridge, requestId: string): void {
    if (
      [...this.pending.values()].some(
        (pending) => pending.clientId === client.clientId && pending.requestId === requestId,
      )
    )
      return;
    void this.command(
      {
        type: "status-request",
        clientId: client.clientId,
        commandId: crypto.randomUUID(),
        requestId,
      },
      requestId,
    ).catch((error: unknown) => {
      if (!(error instanceof BridgeError) || error.code !== "request-not-found") return;
      const record = client.records.get(requestId);
      // A live status can arrive while this read is pending. Never replace it with an older miss.
      if (!record?.needsSync) return;
      record.needsSync = false;
      const message =
        "The extension could not confirm this request for this session. Check the chat and recordings in Enarro. Do not repeat the request or any action that may have run.";
      record.status = {
        ...record.status,
        state: "unknown",
        exportAllowed: false,
        message,
        error: { code: error.code, message },
      };
      delete record.status.hold;
      if (client.activeId === requestId) client.activeId = null;
      this.bump(record);
    });
  }

  private receive(socket: ServerWebSocket<SocketData>, raw: string | Buffer): void {
    if (typeof raw !== "string") {
      if (socket !== this.socket || !socket.data.authenticated) {
        socket.close(1008, "Handshake required");
        return;
      }
      this.receiveChunk(socket, raw);
      return;
    }
    if (Buffer.byteLength(raw) > 16 * 1024) {
      socket.close(1009, "Message too large");
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      socket.close(1008, "Invalid JSON");
      return;
    }
    const parsed = McpBrowserMessageSchema.safeParse(body);
    if (!parsed.success) {
      socket.close(1008, "Invalid bridge message");
      return;
    }
    const message = parsed.data;
    if (message.type === "hello") {
      this.handleHello(socket, message);
      return;
    }
    if (socket !== this.socket || !socket.data.authenticated) {
      socket.close(1008, "Handshake required");
      return;
    }
    if (message.type === "pong") return;
    if (message.type === "health-reply") {
      const pending = this.pendingHealth.get(message.commandId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingHealth.delete(message.commandId);
      pending.resolve(message.ok ? message.info : null);
      return;
    }
    if (message.type === "client-closed") {
      const pending = this.pendingClose.get(message.commandId);
      if (!pending || pending.clientId !== message.clientId) return;
      clearTimeout(pending.timer);
      this.pendingClose.delete(message.commandId);
      pending.resolve();
      return;
    }
    if (message.type === "status") {
      this.applyStatus(message.clientId, message.status);
      return;
    }
    if (message.type === "reply") {
      const transfer = this.transfer;
      if (transfer?.commandId === message.commandId) {
        if (
          transfer.clientId !== message.clientId ||
          transfer.requestId !== message.requestId ||
          (message.ok && message.status.requestId !== message.requestId)
        ) {
          this.rejectTransfer(
            transfer,
            "Enarro answered for a different export request. No video was saved.",
          );
          return;
        }
        if (message.ok) this.applyStatus(message.clientId, message.status);
        else this.failTransfer(transfer, message.error.message);
        return;
      }
      const pending = this.pending.get(message.commandId);
      if (pending?.clientId !== message.clientId || pending.requestId !== message.requestId) return;
      if (message.ok && message.status.requestId !== message.requestId) {
        socket.close(1008, "Wrong request status");
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(message.commandId);
      if (message.ok) {
        this.applyStatus(message.clientId, message.status);
        pending.resolve(message.status);
      } else pending.reject(new BridgeError(message.error.code, message.error.message));
      return;
    }
    const transfer = this.transfer;
    if (
      transfer?.socket !== socket ||
      transfer.clientId !== message.clientId ||
      transfer.commandId !== message.commandId ||
      transfer.requestId !== message.requestId
    ) {
      socket.close(1008, "Unexpected export");
      return;
    }
    if (message.type === "export-begin") this.beginExport(transfer, message);
    else this.finishExport(transfer);
  }

  private handleHello(
    socket: ServerWebSocket<SocketData>,
    message: Extract<McpBrowserMessage, { type: "hello" }>,
  ): void {
    clearTimeout(socket.data.authTimer);
    if (
      message.extensionId !== this.config.extensionId ||
      message.protocolVersion !== MCP_PROTOCOL_VERSION ||
      !this.listener
    ) {
      if (!this.connected) {
        this.problem =
          message.extensionId !== this.config.extensionId
            ? `Enarro connected with extension ID ${message.extensionId}, but this bridge expects ${this.config.extensionId}. Set ENARRO_EXTENSION_ID to match, or use the official Enarro extension.`
            : `Enarro's extension (protocol ${message.protocolVersion}) and MCP bridge (protocol ${MCP_PROTOCOL_VERSION}) do not match. Update both and reconnect.`;
      }
      socket.close(1008, "Extension ID or protocol version mismatch");
      return;
    }
    const previous = this.socket;
    if (previous && previous !== socket) {
      this.dropActiveSocket(previous);
      previous.close(1000, "Replaced by newer extension connection");
    }
    socket.data.authenticated = true;
    this.socket = socket;
    this.everConnected = true;
    this.extension = { id: message.extensionId, version: message.version };
    this.problem = null;
    this.send(
      {
        type: "hello-accepted",
        protocolVersion: MCP_PROTOCOL_VERSION,
        brokerId: this.brokerId,
        port: this.port,
        extensionId: this.config.extensionId,
        maxChunkBytes: MCP_MAX_CHUNK_BYTES,
        maxRecordingBytes: this.config.maxRecordingBytes,
        outputDirectory: this.outputDirectory,
        // An older extension refuses a field it does not know, so only a new one hears of these.
        ...(versionAtLeast(message.version, MCP_FEATURES_SINCE)
          ? { features: [MCP_FEATURE_STATUS_HOLD] }
          : {}),
      },
      socket,
    );
    this.ping();
    for (const client of this.clients.values()) {
      for (const [requestId, record] of client.records) {
        if (record.needsSync) this.sync(client, requestId);
      }
    }
    for (const clientId of this.closing.keys()) this.drainClient(clientId);
  }

  private rejectPending(clientId?: string): void {
    for (const [id, pending] of this.pending) {
      if (clientId !== undefined && pending.clientId !== clientId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(
        new BridgeError(
          "connection-lost",
          "Enarro disconnected before confirming the command. Check get_status and the page. No command will be replayed.",
        ),
      );
    }
  }

  private dropActiveSocket(socket: ServerWebSocket<SocketData>): void {
    if (socket !== this.socket) return;
    this.socket = null;
    this.extension = null;
    this.rejectPending();
    for (const [id, pending] of this.pendingHealth) {
      clearTimeout(pending.timer);
      this.pendingHealth.delete(id);
      pending.resolve(null);
    }
    for (const [id, pending] of this.pendingClose) {
      clearTimeout(pending.timer);
      this.pendingClose.delete(id);
      pending.reject(new Error("connection-lost"));
    }
    for (const client of this.clients.values()) {
      for (const record of client.records.values()) {
        // Final failures and stops have no export grant to renew or further status to fetch.
        const ended = record.status.state === "stopped" || record.status.state === "failed";
        record.needsSync = !record.artifact && !ended;
        record.status = { ...record.status, exportAllowed: false };
        this.bump(record);
      }
    }
    if (this.transfer && !this.transfer.finalizing)
      this.failTransfer(
        this.transfer,
        "Enarro disconnected during export. The partial file was not saved as a video. Reconnect and call save_recording again.",
      );
  }

  private disconnected(socket: ServerWebSocket<SocketData>): void {
    clearTimeout(socket.data.authTimer);
    if (socket !== this.socket) return;
    this.dropActiveSocket(socket);
  }

  private beginExport(
    transfer: Transfer,
    message: Extract<McpBrowserMessage, { type: "export-begin" }>,
  ): void {
    if (
      transfer.file ||
      transfer.busy ||
      message.recordingId !== transfer.recordingId ||
      message.media.bytes !== transfer.expectedBytes ||
      message.media.mimeType.split(";")[0] !== transfer.mimeType
    ) {
      this.rejectTransfer(
        transfer,
        "The export metadata does not match this recording. Review the recording in Enarro before trying again.",
      );
      return;
    }
    this.operate(transfer, async () => {
      transfer.file = await open(
        transfer.partPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      transfer.ownsPart = true;
      if (transfer.cancelled) return;
      this.ack(transfer, -1);
    });
  }

  private receiveChunk(socket: ServerWebSocket<SocketData>, bytes: Buffer): void {
    const transfer = this.transfer;
    const frame = decodeMcpChunk(bytes);
    if (
      transfer?.socket !== socket ||
      !transfer.file ||
      transfer.busy ||
      transfer.finalizing ||
      frame?.commandId !== transfer.commandId ||
      frame.sequence !== transfer.sequence
    ) {
      if (transfer)
        this.rejectTransfer(
          transfer,
          "The video chunks arrived out of order or before the last write finished. No partial video was saved. Reconnect and try again.",
        );
      else socket.close(1008, "Unexpected binary frame");
      return;
    }
    const chunk = frame.payload;
    if (
      transfer.receivedBytes + chunk.length > transfer.expectedBytes ||
      transfer.receivedBytes + chunk.length > this.config.maxRecordingBytes
    ) {
      this.rejectTransfer(
        transfer,
        "The video transfer exceeded its declared size. No partial video was saved.",
      );
      return;
    }
    const file = transfer.file;
    this.operate(transfer, async () => {
      let offset = 0;
      while (offset < chunk.length && !transfer.cancelled) {
        const result = await file.write(
          chunk,
          offset,
          chunk.length - offset,
          transfer.receivedBytes + offset,
        );
        if (result.bytesWritten === 0) throw new Error("zero-byte-write");
        offset += result.bytesWritten;
      }
      if (transfer.cancelled) return;
      const prefixBytes = Math.min(chunk.length, transfer.prefix.length - transfer.prefixLength);
      transfer.prefix.set(chunk.subarray(0, prefixBytes), transfer.prefixLength);
      transfer.prefixLength += prefixBytes;
      transfer.hash.update(chunk);
      transfer.receivedBytes += chunk.length;
      const sequence = transfer.sequence++;
      this.ack(transfer, sequence);
    });
  }

  private ack(transfer: Transfer, sequence: number): void {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(
      () =>
        this.failTransfer(
          transfer,
          "The video transfer timed out. No partial video was saved. Reconnect Enarro and try again.",
        ),
      EXPORT_TIMEOUT_MS,
    );
    this.send(
      {
        type: "export-ack",
        clientId: transfer.clientId,
        commandId: transfer.commandId,
        requestId: transfer.requestId,
        sequence,
        receivedBytes: transfer.receivedBytes,
      },
      transfer.socket,
    );
  }

  private finishExport(transfer: Transfer): void {
    if (
      !transfer.file ||
      transfer.busy ||
      transfer.receivedBytes !== transfer.expectedBytes ||
      !mediaHeaderMatches(
        transfer.prefix.subarray(0, transfer.prefixLength),
        transfer.mimeType,
        transfer.expectedBytes,
      )
    ) {
      this.rejectTransfer(
        transfer,
        "The video is incomplete or its bytes do not match its MP4/WebM format. No partial video was saved. Check the recording in Enarro.",
      );
      return;
    }
    transfer.finalizing = true;
    clearTimeout(transfer.timer);
    const file = transfer.file;
    this.operate(transfer, async () => {
      await file.sync();
      await file.close();
      delete transfer.file;
      if (transfer.cancelled) return;
      // link is atomic and fails if the UUID filename already exists; rename would overwrite it.
      await link(transfer.partPath, transfer.finalPath);
      transfer.record.artifact = {
        path: transfer.finalPath,
        bytes: transfer.receivedBytes,
        mimeType: transfer.mimeType,
        sha256: transfer.hash.digest("hex"),
      };
      await unlink(transfer.partPath)
        .then(() => {
          transfer.ownsPart = false;
        })
        .catch(() => {
          console.error(
            "[enarro-mcp] A saved video's private partial link could not be removed. The completed video is safe.",
          );
        });
      transfer.record.exportState = "saved";
      if (this.transfer === transfer) this.transfer = null;
      this.bump(transfer.record);
      if (this.connected && this.socket === transfer.socket)
        this.send(
          {
            type: "export-result",
            clientId: transfer.clientId,
            commandId: transfer.commandId,
            requestId: transfer.requestId,
            ok: true,
            bytes: transfer.receivedBytes,
            sha256: transfer.record.artifact.sha256,
          },
          transfer.socket,
        );
    });
  }

  private operate(transfer: Transfer, action: () => Promise<void>): void {
    if (transfer.busy || transfer.cancelled) {
      this.rejectTransfer(
        transfer,
        "Only one export write can run at a time. Reconnect Enarro and try again.",
      );
      return;
    }
    transfer.busy = true;
    const operation = (async () => {
      try {
        await action();
      } catch {
        this.failTransfer(
          transfer,
          "The video could not be written to the private recordings folder. Check free disk space and folder access, then try again.",
        );
      } finally {
        transfer.busy = false;
        if (transfer.cancelled) await this.cleanup(transfer);
      }
    })();
    this.operations.add(operation);
    void operation.finally(() => this.operations.delete(operation));
  }

  private rejectTransfer(transfer: Transfer, message: string): void {
    this.failTransfer(transfer, message);
    transfer.socket.close(1008, "Export rejected");
  }

  private failTransfer(transfer: Transfer, message: string): void {
    if (transfer.cancelled || transfer.record.artifact) return;
    transfer.cancelled = true;
    clearTimeout(transfer.timer);
    if (this.transfer === transfer) this.transfer = null;
    transfer.record.exportState = "failed";
    transfer.record.exportError = message;
    this.bump(transfer.record);
    try {
      this.send(
        {
          type: "export-result",
          clientId: transfer.clientId,
          commandId: transfer.commandId,
          requestId: transfer.requestId,
          ok: false,
          error: { code: "export-failed", message },
        },
        transfer.socket,
      );
    } catch {
      /* The status result keeps the failure if the socket is gone. */
    }
    if (!transfer.busy) {
      const cleanup = this.cleanup(transfer);
      this.operations.add(cleanup);
      void cleanup.finally(() => this.operations.delete(cleanup));
    }
  }

  private cleanup(transfer: Transfer): Promise<void> {
    transfer.cleanup ??= (async () => {
      await transfer.file?.close().catch(() => {
        console.error("[enarro-mcp] A partial export file handle did not close cleanly.");
      });
      if (transfer.ownsPart)
        await unlink(transfer.partPath).catch(() => {
          console.error(
            "[enarro-mcp] A private partial export could not be removed. It was not marked as a completed video.",
          );
        });
    })();
    return transfer.cleanup;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.transfer && !this.transfer.finalizing)
      this.failTransfer(
        this.transfer,
        "The MCP bridge closed during export. The partial file was not saved as a video.",
      );
    this.socket?.close(1001, "MCP bridge closed");
    this.socket = null;
    this.extension = null;
    this.rejectPending();
    for (const [id, pending] of this.pendingHealth) {
      clearTimeout(pending.timer);
      this.pendingHealth.delete(id);
      pending.resolve(null);
    }
    for (const [id, pending] of this.pendingClose) {
      clearTimeout(pending.timer);
      this.pendingClose.delete(id);
      pending.reject(new Error("closed"));
    }
    for (const resolve of this.closing.values()) resolve();
    this.closing.clear();
    for (const client of this.clients.values()) {
      client.closed = true;
      client.wakeAll();
    }
    await Promise.all(this.operations);
    await this.listener?.stop(true);
    this.listener = null;
  }
}
