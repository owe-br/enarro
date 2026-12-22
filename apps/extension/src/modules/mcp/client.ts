import {
  MCP_FEATURE_STATUS_HOLD,
  MCP_MAX_VIDEO_BYTES,
  MCP_PROTOCOL_VERSION,
  McpBrokerInfoSchema,
  McpRecordingRequestSchema,
  McpServerMessageSchema,
  encodeMcpChunk,
  mcpEndpoint,
  requestView,
  type McpBrokerInfo,
  type McpBrowserMessage,
  type McpHold,
  type McpLogin,
  type McpProviderInfo,
  type McpRecordingStatus,
  type McpServerMessage,
} from "@enarro/shared";
import {
  planNeedsReview,
  waitsForPerson,
  type AgentRun,
  type RunNotice,
} from "../../shared/agent.ts";
import type { JournalEntry, Recording } from "../../shared/protocol.ts";
import { withoutQueries } from "../browser/safety.ts";
import {
  McpConfigSchema,
  McpUiRequestSchema,
  McpUiStateSchema,
  type McpConfig,
  type PlanningIssue,
  type RequestHold,
  type McpRecordingRequest,
  type McpUiRequest,
  type McpUiState,
} from "../../shared/mcp.ts";
import {
  DEFAULT_MCP_CONFIG,
  MAX_REQUESTS,
  readMcpStore,
  saveMcpConfig,
  saveMcpEntries,
  type McpEntry,
  type McpOwner,
} from "./store.ts";

export const MCP_BRIDGE_ALARM = "enarro-mcp-bridge";
const HANDSHAKE_MS = 5_000;
const MESSAGE_MS = 5_000;
const HEALTH_MS = 3_000;
const FRAME_MS = 30_000;
/** States in which the agent has acted, so a status lists what it did. */
const ACTING: readonly McpRecordingStatus["state"][] = [
  "running",
  "action",
  "takeover",
  "complete",
  "stopped",
  "failed",
  "unknown",
];
const RECONNECT_MS = 2_000;
const CLIENT_LEASE_MS = 60_000;
const MAX_BUFFERED_BYTES = 512 * 1024;

const terminal = (state: McpRecordingStatus["state"]) =>
  ["complete", "stopped", "failed", "unknown"].includes(state);

const messages: Record<McpRecordingStatus["state"], string> = {
  awaiting_user: "Review this request in Enarro's chat. Planning and capture need your approval.",
  planning: "Enarro is preparing the plan for the user to review.",
  question:
    "Enarro's agent asked the user a question about the video. Wait for their answer in Enarro.",
  approval: "Review the proposed plan in Enarro.",
  starting: "Enarro is waiting for capture or finishing the video.",
  running:
    "The approved run is recording. Enarro does the plan's steps and asks the user only when it needs them.",
  action: "A step the plan did not name needs the user's OK in Enarro.",
  takeover: "The user has taken control. Continue in Enarro.",
  complete: "The video is complete. Local export needs separate approval in Enarro.",
  stopped: "This request was stopped. It will not be replayed.",
  failed:
    "This request could not finish. Check Enarro and the page before starting another request. Nothing was replayed.",
  unknown: "This request is no longer available. Check Enarro and the page. Nothing was replayed.",
};

/** The same states when the user lets AI apps record without asking. */
const unattended: Partial<Record<McpRecordingStatus["state"], string>> = {
  awaiting_user: "Enarro is getting this request ready on its own.",
  planning: "Enarro is writing the plan. Wait with get_status.",
  question: "Enarro asked the user about the video. Wait for their answer in Enarro.",
  approval: "The plan is ready. If it does not start on its own, review it in Enarro.",
  starting: "Enarro is starting the recording.",
  running: "Recording. The AI is driving the browser on the plan's sites.",
  takeover: "The user has taken control. The recording continues; wait for them in Enarro.",
  complete: "The video is complete. Call save_recording to save it.",
};

const holds: Record<Exclude<McpHold["reason"], "site-access"> | PlanningIssue, string> = {
  "no-ai":
    "Enarro has no AI ready, so this request waits in Enarro's chat for the user. Call health to see what to fix.",
  "no-site":
    "The request has no site, so Enarro cannot record it on its own. It waits in Enarro's chat for the user. Send site to skip this.",
  busy: "Enarro is busy with another video, so this request waits in Enarro's chat for the user.",
  failed: "Enarro couldn't prepare the plan.",
  "browser-window": "Enarro couldn't open the starting tab.",
  "browser-timeout": "The starting page didn't load within 60 seconds. Wait for that tab to load.",
  "browser-tab-site": "The starting tab closed, moved or changed sites. Check the starting page.",
  "browser-permission": "Chrome didn't allow access. Check site and AI permissions in Enarro.",
  "agent-instructions-unavailable": "Enarro couldn't read saved instructions. Check Settings, AI.",
  "agent-plan-too-long":
    "The plan and instructions exceed the limit. Shorten the instructions first.",
  "mcp-connection":
    "Enarro couldn't link this request to its plan. Check the connection with health.",
};

function holdMessage(hold: RequestHold): string {
  if (hold.reason === "failed") {
    const reason = "cause" in hold ? hold.cause : hold.reason;
    return `${holds[reason]} Nothing was recorded. Use Plan this video on the same request in Enarro. Do not resend it.`;
  }
  if (hold.reason !== "site-access") return holds[hold.reason];
  const hosts = hold.origins.map((origin) => new URL(origin).host).join(", ");
  return `Chrome does not let Enarro open ${hosts} yet. A notification asked the user to allow it in Enarro; recording starts on its own once they do. Wait with get_status.`;
}

/** The same states while the setup steps run, before the recording starts. */
const preparing: Partial<Record<McpRecordingStatus["state"], string>> = {
  running: "Enarro is preparing before the recording starts. Nothing is recorded yet.",
  action:
    "Enarro is preparing before the recording starts, and a setup step needs the user's OK in Enarro. Nothing is recorded yet.",
  takeover:
    "Enarro is preparing before the recording starts, and the user has taken control. Wait for them in Enarro. Nothing is recorded yet.",
};

/** Only the reason selected by the agent can cross this boundary, not free text from the page. */
const blockers: Record<NonNullable<RunNotice["blocker"]>, string> = {
  "account-unverified":
    "The agent could not verify the active account. Check the account selector before switching or signing in.",
  "account-unavailable":
    "The agent reports that the account selector did not list the planned account. Check the available sessions. Do not start a new sign-in.",
  "login-required":
    "The agent could not finish sign-in within the plan. Check the sign-in screen and the plan before continuing.",
  verification:
    "The site needs a verification code or CAPTCHA. The user must handle it on the site. Never ask for the code.",
  "control-unavailable":
    "The agent needs help with a page check. No browser error was reported for this request for help. See the exact instruction in Enarro.",
  "unexpected-page":
    "The page still differs from the plan. Check the page and tell the agent how to proceed in Enarro.",
  "outcome-unknown":
    "The agent could not confirm an action's result. Check what changed and tell Enarro. Do not repeat the action.",
  approval: "The proposed action is outside the approved plan. The user must review it in Enarro.",
};

/**
 * A sign-in that needs a password Enarro was never given: the AI app tells the user where to save
 * it, and never handles it itself.
 */
function passwordNeeded(run: AgentRun, capture: string): string {
  const site = run.notice?.site ?? "this site";
  return `The sign-in on ${site} needs a password Enarro doesn't have, so the user has control.${capture} Wait for them in Enarro. Tell the user to save the password for ${site} in Enarro (Settings, Passwords): every run on that site uses it from then on, unattended ones included. Never ask for the password or handle it yourself.`;
}

/** No labels, page text or account details in failure messages. */
const controlIssues: Record<NonNullable<RunNotice["controlIssue"]>, string> = {
  stale: "The selected item was no longer available. The action did not run.",
  covered: "Another element covers the button. No click was sent.",
  "target-moved": "The button moved before the press. No click was sent.",
  "target-blocked": "The browser could not verify the click target. No click was sent.",
  "tab-unavailable": "The selected tab is no longer available to the agent.",
};
const setupFailures: Record<NonNullable<AgentRun["setupCause"]>, string> = {
  "agent-setup-missing": "The agent checked the page but did not find the required item.",
  "agent-setup-unreadable":
    "The agent could not read enough of the page to tell whether the required item was there.",
  "model-auth": "The AI provider rejected the credentials.",
  "model-unavailable":
    "The AI provider failed or the model was unavailable, even after Enarro tried again for 45 seconds.",
  "model-timeout": "The AI provider did not respond in time.",
  "model-invalid-response": "The AI returned an invalid response.",
  "model-unknown-tab": "The AI selected a tab that was not listed.",
  "model-bad-arguments": "The AI sent invalid action parameters.",
  "model-empty": "The AI returned an empty response.",
  "model-blocked": "The AI declined this request.",
  "model-output-limit": "The AI reached its reply length limit.",
  "model-context-limit": "The conversation exceeded the AI context limit.",
  "agent-no-progress":
    "Enarro stopped before repeating a click that already opened a tab. Check the result there.",
  "agent-turn-limit": "The run reached its turn limit.",
  "agent-token-limit": "The run reached its token limit.",
  "agent-usage-unknown": "The AI did not report usage.",
  "agent-secret-blocked": "Enarro blocked an action containing a saved secret.",
  "browser-control": "The browser could not confirm the action.",
  "browser-stale": controlIssues.stale,
  "browser-covered": controlIssues.covered,
  "browser-target-blocked": controlIssues["target-blocked"],
  "browser-target-moved": controlIssues["target-moved"],
  "browser-tab-unavailable": controlIssues["tab-unavailable"],
  "browser-click-unknown":
    "The mouse press was sent. The click may have taken effect. Do not click again.",
  "browser-field-unknown": "The field may already have been filled. Check it before typing again.",
  "browser-tab-limit": "The run reached its tab limit.",
  "browser-read-changed": "The page changed during both reads.",
  "browser-scroll": "The browser could not confirm the scroll.",
  "browser-origin": "The page is outside the approved sites.",
  "browser-permission": "Chrome did not allow access to the site.",
  "browser-credential": "The saved password could not be used. Check Enarro's password settings.",
  "browser-used": "The saved password was already used for this site.",
  "browser-timeout": "The browser did not respond in time.",
  "browser-page": "The current page no longer matched the page the agent read.",
  "browser-input": "The browser rejected the requested input.",
  "browser-attach": "The browser did not allow control of the tab.",
  "browser-busy": "Another browser operation was still running.",
  "browser-owner": "Enarro lost control of the tab.",
  "browser-journal": "Enarro could not save the action log.",
  "browser-browser": "The browser did not confirm the operation.",
};

function interruptedMessage(run: AgentRun): string {
  const phase = run.preparing ? "Setup" : run.recordingId ? "Video" : "Plan";
  const step = run.planStep
    ? ` step ${run.planStep} of ${run.preparing ? run.setup.length : run.plan.length}`
    : "";
  const video = run.recordingId ? " Check the partial video in Enarro." : "";
  return `${phase}${step} was interrupted.${video} Check the page before any further action. Do not repeat a message, login or request.`;
}

/**
 * Where the run is in its plan, for a caller following it: "Step 2 of 5: Open settings", or
 * "Setup step 1 of 2: Sign in to the app" while it prepares.
 */
function stepLine(run: AgentRun | null | undefined): string {
  const step = run?.planStep;
  if (!run || !step) return "";
  const steps = run.preparing ? run.setup : run.plan;
  const label = run.preparing ? "Setup step" : "Step";
  const text = steps[step - 1];
  if (!text) return "";
  const position = ` ${label} ${step} of ${steps.length}`;
  return run.status === "takeover" ? `${position}.` : `${position}: ${text}`;
}

/** The most actions a status lists. */
const RECENT_ACTIONS = 20;

/**
 * The newest actions as the panel's log lists them, oldest first, for an AI app that cannot see
 * Enarro: the step, the action, its result, the control it named, the page (origin and path, only
 * when it changes) and the browser's error. It fits in room characters.
 */
function recentActions(entries: readonly JournalEntry[], room: number): string {
  const kept = entries.slice(-RECENT_ACTIONS);
  // With no room left, an empty list fits nowhere either.
  while (kept.length) {
    let page = "";
    const lines = kept.map((entry) => {
      const url = withoutQueries(entry.url);
      const where = url && url !== page ? ` on ${url}` : "";
      page = url || page;
      const step = entry.planStep ? `step ${entry.planStep} ` : "";
      const label = entry.label ? ` "${withoutQueries(entry.label)}"` : "";
      const error = entry.error ? ` (${entry.error})` : "";
      return `${step}${entry.kind} ${entry.outcome}${label}${where}${error}`;
    });
    const text = ` Latest actions, oldest first: ${lines.join("; ")}.`;
    if (text.length <= room) return text;
    kept.shift();
  }
  return "";
}

export interface McpSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send: (data: string | Uint8Array<ArrayBuffer>) => void;
  close: (code?: number, reason?: string) => void;
}

export interface McpClientHost {
  getRun: () => Promise<AgentRun | null>;
  getSavedRun: (recordingId: string) => Promise<AgentRun | null>;
  cancelPlan: (requestId: string) => Promise<void>;
  stopRun: (id: string) => Promise<unknown>;
  getRecording: (id: string) => Promise<Recording | undefined>;
  /** The recording's action log, as the panel lists it. */
  getJournal: (id: string) => Promise<readonly JournalEntry[]>;
  getBlob: (id: string) => Promise<Blob>;
  planVideo: (
    recording: Recording,
    captions?: readonly string[],
  ) => Promise<Blob | "pending" | null>;
  getProviderInfo: () => Promise<McpProviderInfo>;
  notify: () => void;
  /** A request that arrived while AI apps may record without asking: plan it with no click. */
  begin?: (requestId: string) => Promise<void>;
  /** Press Start once for an unattended run whose plan is ready. */
  startRun?: (run: AgentRun, request: McpRecordingRequest) => Promise<void>;
  /** An unattended request moved, so the person can hear that it records or needs them. */
  moved?: (
    request: McpRecordingRequest,
    from: McpRecordingStatus["state"],
    to: McpRecordingStatus["state"],
    run: AgentRun,
  ) => void;
  socketFactory?: (endpoint: string) => McpSocket;
  /** Whether anything answers on the bridge's port. */
  listening?: (port: number) => Promise<boolean>;
}

/**
 * Whether anything answers on the bridge's port. Chrome puts every refused WebSocket on its
 * extensions page as an error, and no code can catch that; a no-cors fetch that fails stays quiet.
 * Any answer counts, a 403 from the bridge included, so every published bridge passes.
 */
async function bridgeListening(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/health`, {
      mode: "no-cors",
      cache: "no-store",
      signal: AbortSignal.timeout(HANDSHAKE_MS),
    });
    return true;
  } catch {
    return false;
  }
}

interface Connection {
  socket: McpSocket;
  controller: AbortController;
  port: number;
  phase: "hello" | "connected";
  established: boolean;
  broker?: McpBrokerInfo;
  timer?: ReturnType<typeof setTimeout>;
  queued: number;
  queue: Promise<void>;
  cancelledExports: Map<string, string>;
}

type ExportMessage = Extract<McpServerMessage, { type: "export-ack" | "export-result" }>;

interface Transfer {
  connection: Connection;
  entry: McpEntry;
  commandId: string;
  recordingId: string;
  controller: AbortController;
  waiter?: { receive: (message: ExportMessage) => void; reject: () => void };
}

function deadline<T>(operation: () => Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => finish({ error: new Error("mcp-cancelled") });
    const timer = setTimeout(() => finish({ error: new Error("mcp-timeout") }), ms);
    const finish = (result: { value: T } | { error: unknown }) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if ("error" in result)
        reject(result.error instanceof Error ? result.error : new Error("mcp-failed"));
      else resolve(result.value);
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal?.throwIfAborted();
        return operation();
      })
      .then(
        (value) => finish({ value }),
        (error: unknown) => finish({ error }),
      );
  });
}

function sameBroker(owner: McpOwner, broker: McpBrokerInfo): boolean {
  return (
    owner.brokerId === broker.brokerId &&
    owner.port === broker.port &&
    owner.extensionId === broker.extensionId
  );
}

function sameClient(owner: McpOwner, broker: McpBrokerInfo, clientId: string): boolean {
  return sameBroker(owner, broker) && owner.clientId === clientId;
}

function extensionVersion(): string {
  try {
    return chrome.runtime.getManifest().version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Outbound WebSocket bridge to the shared local `enarro-mcp` broker, with a 30s MV3 alarm
 * reconcile loop, per-client request ownership, operator inbox and consent-bound video export.
 */
export function createMcpClient(host: McpClientHost) {
  const entries = new Map<string, McpEntry>();
  const commands = new Map<string, string>();
  const retiredClients = new Set<string>();
  const clientLastSeen = new Map<string, number>();

  let config: McpConfig = { ...DEFAULT_MCP_CONFIG };
  let connection: Connection | null = null;
  let connectionState: McpUiState["connection"] = "disabled";
  let error: McpUiState["error"] = null;
  let transfer: Transfer | null = null;
  let writes: Promise<void> = Promise.resolve();
  let initialized: Promise<void> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let refresh: Promise<void> | undefined;
  let refreshRevision = 0;
  let storageFailed = false;
  let started = false;
  let probing = false;

  function notify(): void {
    host.notify();
  }

  function persist(): Promise<void> {
    // Snapshot now and serialize writes so an old save cannot restore revoked consent.
    const snapshot = structuredClone([...entries.values()]);
    const work = writes.then(() => {
      if (storageFailed) throw new Error("mcp-storage");
      return saveMcpEntries(snapshot);
    });
    writes = work.catch(() => undefined);
    return deadline(() => work, MESSAGE_MS).catch(() => {
      storageFailed = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      if (connection) drop(connection, "storage");
      error = "storage";
      connectionState = "error";
      notify();
      throw new Error("mcp-storage");
    });
  }

  function ready(): Promise<void> {
    initialized ??= (async () => {
      try {
        const saved = await deadline(readMcpStore, MESSAGE_MS);
        config = saved.config;
        for (const entry of saved.entries) {
          entry.status.exportAllowed = false;
          if (entry.exportState === "sending") entry.exportState = "failed";
          if (!terminal(entry.status.state)) {
            // Ask the executor first: an acknowledged help pause can survive a worker change.
            // A matching run and original selection are both required. Never press Start again.
            const run =
              entry.selected && entry.status.runId && !entry.stopping
                ? await deadline(host.getRun, MESSAGE_MS).catch(() => null)
                : null;
            const same =
              run &&
              run.id === entry.status.runId &&
              run.mcpRequestId === entry.request.requestId &&
              run.startedAt === entry.runStartedAt;
            if (
              same &&
              run.status === "takeover" &&
              run.videoClock?.paused &&
              run.recordingId === run.id
            ) {
              entry.autoStarted = true;
              entry.status.state = "takeover";
              entry.status.recordingId = run.id;
              entry.status.message = describe(entry, "takeover", run);
            } else if (same && waitsForPerson(run)) {
              entry.status.state = run.status;
              entry.status.message = describe(entry, run.status, run);
            } else if (same && run.status === "complete") {
              // The run finished while the worker was away, as when a long caption copy outlasts
              // it. The next refresh completes the request, so its saved video can still be sent.
            } else {
              entry.status.state = "failed";
              const message =
                same && run.error === "agent-interrupted"
                  ? interruptedMessage(run)
                  : "The connection to this run was interrupted. Check the page and any saved video in Enarro. Do not repeat the request or any unconfirmed action.";
              entry.status.message = message;
              entry.status.error = {
                code:
                  same && run.error === "agent-interrupted"
                    ? "agent-interrupted"
                    : "mcp-interrupted",
                message,
              };
            }
          }
          if (terminal(entry.status.state)) entry.selected = false;
          entry.status.revision++;
          entries.set(entry.request.requestId, entry);
        }
        await persist();
        error = null;
        connectionState = config.enabled ? "waiting" : "disabled";
      } catch {
        initialized = undefined;
        error = "storage";
        connectionState = "error";
        throw new Error("mcp-storage");
      }
    })();
    return initialized;
  }

  function active(ctx: Connection): boolean {
    return connection === ctx && !ctx.controller.signal.aborted && ctx.socket.readyState === 1;
  }

  function linked(): Connection {
    const ctx = connection;
    if (!ctx || !active(ctx) || ctx.phase !== "connected" || !ctx.broker)
      throw new Error("mcp-not-connected");
    return ctx;
  }

  function isLiveOwner(entry: McpEntry, broker: McpBrokerInfo): boolean {
    return sameBroker(entry.owner, broker) && !retiredClients.has(entry.owner.clientId);
  }

  function ownedByBroker(requestId: string): McpEntry {
    const ctx = linked();
    const entry = entries.get(requestId);
    if (!entry || !ctx.broker || !isLiveOwner(entry, ctx.broker))
      throw new Error("mcp-request-not-found");
    return entry;
  }

  function planningEntry(requestId: string): McpEntry {
    const entry = ownedByBroker(requestId);
    if (
      !entry.selected ||
      entry.status.state !== "awaiting_user" ||
      entry.status.runId ||
      entry.stopping
    )
      throw new Error("mcp-request-used");
    return entry;
  }

  function send(ctx: Connection, message: McpBrowserMessage): void {
    if (!active(ctx) || ctx.socket.bufferedAmount > MAX_BUFFERED_BYTES)
      throw new Error("mcp-connection");
    ctx.socket.send(JSON.stringify(message));
  }

  function sendStatus(entry: McpEntry): void {
    const ctx = connection;
    if (ctx?.phase === "connected" && ctx.broker && active(ctx) && isLiveOwner(entry, ctx.broker))
      send(ctx, {
        type: "status",
        clientId: entry.owner.clientId,
        status: wired(entry, ctx.broker),
      });
  }

  /**
   * The status with what the request waits for, for a broker that reads it. Each hold change also
   * rewords the message, so the revision moves with it.
   */
  function wired(entry: McpEntry, broker: McpBrokerInfo): McpRecordingStatus {
    const { hold } = entry;
    if (!hold || entry.status.state !== "awaiting_user" || !auto(entry)) return entry.status;
    // Protocol 3 parses hold strictly. Put the code in its existing error field instead.
    const status = { ...entry.status };
    if (hold.reason === "failed") {
      const code = "cause" in hold ? hold.cause : "agent-plan-failed";
      status.error = { code, message: status.message };
    }
    if (broker.features?.includes(MCP_FEATURE_STATUS_HOLD))
      status.hold = hold.reason === "failed" ? { reason: "failed" } : hold;
    return status;
  }

  /** A patch's `error: null` clears the error the status showed. */
  function setStatus(
    entry: McpEntry,
    patch: Partial<Omit<McpRecordingStatus, "error">> & {
      error?: McpRecordingStatus["error"] | null;
    },
  ): boolean {
    const { error, ...rest } = patch;
    const next: McpRecordingStatus = { ...entry.status, ...rest };
    if (error === null) delete next.error;
    else if (error) next.error = error;
    if (JSON.stringify(next) === JSON.stringify(entry.status)) return false;
    next.revision++;
    entry.status = next;
    return true;
  }

  /** The person lets AI apps record without asking, and this request came while they did. */
  function auto(entry: McpEntry): boolean {
    return entry.autonomous && config.autonomous;
  }

  /**
   * The video is saved for the AI app with no separate yes. Not after Enarro typed a password
   * while it recorded: the video may show it, so the person watches it and decides.
   */
  function autoExport(entry: McpEntry): boolean {
    return auto(entry) && !entry.passwordRecorded;
  }

  /** What the calling AI app reads for this state, so it can follow the run. */
  function describe(
    entry: McpEntry,
    state: McpRecordingStatus["state"],
    run?: AgentRun | null,
  ): string {
    let text: string;
    const setup = run?.preparing ? preparing[state] : undefined;
    const capture = run?.preparing
      ? " Nothing is recorded yet."
      : run?.videoClock?.paused
        ? " Recording is paused."
        : " Recording continues.";
    if (state === "takeover" && run?.notice?.kind === "action-cycle")
      text = `Enarro blocked repeated navigation on the same step. Ask the user to check the page and give guidance in Enarro. Do not restart the request.${capture}${stepLine(run)}`;
    else if (state === "takeover" && run?.notice?.kind === "manual-step")
      text = `The user chose to do this step. Wait for them to mark it done in Enarro.${capture}${stepLine(run)}`;
    else if (state === "takeover" && run?.notice?.kind === "tab-read") {
      const reason = run.notice.reason ?? "snapshot";
      if (reason === "off-plan")
        text = `The run's tab went to ${run.notice.site ?? "a site"}, which is not in the plan, and stayed there for 10 seconds. The user brings it back to a plan site and chooses Retry in Enarro. If the flow needs that site, add it to sites in the next request. Do not restart this request.${capture}${stepLine(run)}`;
      else {
        const advice = reason === "permission" ? "Check browser site access first. " : "";
        text = `Enarro could not read its own approved tab (${reason}). ${advice}Use Retry in Enarro to read that same tab. Do not ask the user to switch accounts, sign in, reopen the tab or repeat a click.${capture}${stepLine(run)}`;
      }
    } else if (
      state === "takeover" &&
      (run?.notice?.kind === "other-tab" || run?.notice?.kind === "tab-recording")
    ) {
      const reason =
        run.notice.kind === "tab-recording"
          ? "Only the original tab is being recorded."
          : run.notice.site
            ? "The new tab is outside the plan."
            : "Enarro could not verify or control the new tab.";
      text = `${reason} Check the notice in Enarro. Do not reopen the tab or repeat the click.${capture}${stepLine(run)}`;
    } else if (
      state === "takeover" &&
      run &&
      (run.notice?.kind === "agent-help" || (run.message && !run.notice))
    ) {
      const blocker = run.notice?.blocker;
      const issue = run.notice?.controlIssue;
      let reason = blocker ? blockers[blocker] : "Check the agent's message in Enarro.";
      if (issue) {
        reason = controlIssues[issue];
        if (run.notice?.controlAttempts)
          reason += ` ${run.notice.controlAttempts} attempts were blocked before execution. The user can ask Enarro to check the page again without confirming the step.`;
      }
      if (run.notice?.pressIssue) {
        const next = run.notice.confirmOnly
          ? "Enarro restarted. The user must confirm the step if complete or stop."
          : "The user can ask Enarro to check again or confirm the step if it worked.";
        reason = `Enarro pressed the button but withheld release (${run.notice.pressIssue}). It checked the page without repeating the click. ${next} Do not repeat the click.`;
      }
      const tab =
        run.controlTabId !== undefined && run.controlTabId !== run.tabId
          ? "another run tab"
          : "the starting tab";
      const last = run.preparing ? run.setupLog?.at(-1) : undefined;
      const action = last ? ` Last setup action: ${last.kind} (${last.outcome}).` : "";
      const approval = blocker === "approval" ? "" : " The plan is already approved.";
      text = `The agent paused for help on ${tab}.${capture} ${reason}${approval} Wait for the user in Enarro. Do not restart the request.${action}${stepLine(run)}`;
    } else if (state === "takeover" && run?.notice?.kind === "password")
      text = passwordNeeded(run, capture);
    else if (state === "takeover" && run?.notice?.kind === "browser-dialog") {
      text = `A browser dialog is open. The user must answer the dialog or close it, then give control back in Enarro.${capture}`;
    } else if (state === "takeover" && run?.notice?.kind === "browser-input-blocked")
      text = `The click didn't go through. The user should check for a browser prompt and give control back in Enarro when done.${capture}`;
    else if (state === "failed" && run?.error === "agent-interrupted")
      text = interruptedMessage(run);
    else if (state === "failed" && run?.modelLimit) {
      const reason =
        run.modelLimit.code === "model-rate-limited"
          ? "The AI reached a usage limit."
          : "The AI account ran out of credit or reached its plan limit.";
      text = `${reason}${run.recordingId === null ? " Nothing was recorded." : ""} The user can switch AI in Enarro or record without AI.`;
    } else if (state === "stopped" && run?.setupCause) {
      text = `Setup step ${run.planStep} of ${run.setup.length}: ${setupFailures[run.setupCause]} The plan ended without recording. Do not restart the request.`;
    } else if (state === "failed" && run?.setupCause) {
      const cause = run.setupCause;
      const where = run.planStep ? `Setup step ${run.planStep} of ${run.setup.length}` : "Setup";
      const last = run.setupLog?.at(-1);
      const action = last ? ` Last action: ${last.kind} (${last.outcome}).` : "";
      const next =
        cause === "model-auth" || cause === "model-unavailable" || cause === "model-timeout"
          ? "Ask the user to reconnect or switch AI in Enarro."
          : "Check the page before any further action.";
      text = `${where} failed. ${setupFailures[cause]}${action} Nothing was recorded. ${next} Do not restart the request.`;
    } else if (state === "complete" && auto(entry) && entry.passwordRecorded)
      text =
        "The video is complete. Enarro typed a password while it recorded, so the user watches it and decides in Enarro whether you get it. A notification asked them. Wait with get_status, then call save_recording once export is allowed.";
    else if (setup) text = setup + stepLine(run);
    else if (state === "approval" && run && !run.error && planNeedsReview(run))
      text =
        "The user approves the whole plan once in Enarro. Enarro does all checked steps. The user can uncheck steps to do themselves, then choose Approve plan and record, or ask for changes. Wait with get_status.";
    else if (!auto(entry)) text = messages[state] + stepLine(state === "running" ? run : null);
    else if (state === "awaiting_user" && entry.hold) text = holdMessage(entry.hold);
    else if (state === "approval" && entry.autoStarted && run?.error === "browser-site-access")
      text =
        "The plan uses sites Chrome does not let Enarro open yet, and only the user can allow them. A notification asked them to press Start recording in Enarro and choose Allow. Wait with get_status.";
    else if (state === "approval" && entry.autoStarted && run?.error)
      text = `Enarro could not start recording on its own (${run.error}). The plan waits for the user in Enarro's chat.`;
    else if (state === "starting" && run?.source === "display")
      text =
        "Waiting for the user to choose a screen or window to share in Enarro's capture tab. A notification asked them.";
    else
      text =
        (unattended[state] ?? messages[state]) +
        stepLine(state === "running" || state === "action" ? run : null);
    if ((state === "takeover" || state === "action") && run?.deadlineAt)
      text = `The run expires at ${new Date(run.deadlineAt).toISOString()}, even while waiting. ${text}`;
    // A step's own text can be long; the status message holds 1,000 characters.
    return text.slice(0, 1000);
  }

  /** An unattended video is saved without a separate yes: turning the switch on was that yes. */
  function grantAutoExport(entry: McpEntry): boolean {
    if (
      !autoExport(entry) ||
      entry.status.state !== "complete" ||
      !entry.status.media ||
      entry.exportState === "saved" ||
      entry.status.exportAllowed
    )
      return false;
    return setStatus(entry, { exportAllowed: true });
  }

  function rememberCancelledExport(current: Transfer): void {
    const cancelled = current.connection.cancelledExports;
    cancelled.set(current.commandId, current.entry.request.requestId);
    if (cancelled.size > 128) {
      const oldest = cancelled.keys().next().value;
      if (oldest) cancelled.delete(oldest);
    }
  }

  function abortTransfer(): void {
    if (!transfer) return;
    rememberCancelledExport(transfer);
    transfer.controller.abort();
    transfer.waiter?.reject();
  }

  function scheduleReconnect(): void {
    if (reconnectTimer || !config.enabled || storageFailed) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void reconcile();
    }, RECONNECT_MS);
  }

  function drop(ctx: Connection, reason: McpUiState["error"]): void {
    if (connection !== ctx) return;
    connection = null;
    ctx.controller.abort();
    clearTimeout(ctx.timer);
    ctx.socket.onopen = null;
    ctx.socket.onmessage = null;
    ctx.socket.onerror = null;
    ctx.socket.onclose = null;
    ctx.socket.close(1000, "Enarro disconnected");
    abortTransfer();
    for (const entry of entries.values()) {
      if (entry.status.exportAllowed) setStatus(entry, { exportAllowed: false });
      if (entry.exportState === "sending") entry.exportState = "failed";
    }
    if (!storageFailed) void persist().catch(() => undefined);
    error = reason;
    if (!config.enabled) {
      connectionState = "disabled";
      error = null;
    } else if (reason) {
      connectionState = "error";
    } else {
      connectionState = "waiting";
      // Only a link that actually opened earns a fast 2s retry; otherwise wait for the 30s alarm.
      if (ctx.established) scheduleReconnect();
    }
    notify();
  }

  function open(port: number): void {
    if (storageFailed || !config.enabled) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    error = null;
    connectionState = "connecting";
    const url = mcpEndpoint(port);
    let socket: McpSocket;
    try {
      socket = host.socketFactory?.(url) ?? new WebSocket(url);
    } catch {
      connectionState = "waiting";
      notify();
      return;
    }
    const ctx: Connection = {
      socket,
      port,
      controller: new AbortController(),
      phase: "hello",
      established: false,
      queued: 0,
      queue: Promise.resolve(),
      cancelledExports: new Map(),
    };
    connection = ctx;
    ctx.timer = setTimeout(() => drop(ctx, null), HANDSHAKE_MS);
    socket.onopen = () => {
      try {
        if (!/^[a-p]{32}$/.test(chrome.runtime.id)) throw new Error("mcp-protocol");
        send(ctx, {
          type: "hello",
          protocolVersion: MCP_PROTOCOL_VERSION,
          extensionId: chrome.runtime.id,
          version: extensionVersion(),
        });
      } catch {
        drop(ctx, "protocol");
      }
    };
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (
        typeof event.data !== "string" ||
        new TextEncoder().encode(event.data).length > 128 * 1024 ||
        ++ctx.queued > MAX_REQUESTS + 8
      ) {
        drop(ctx, "protocol");
        return;
      }
      const raw = event.data;
      ctx.queue = ctx.queue
        .then(async () => {
          if (!active(ctx)) return;
          const body: unknown = JSON.parse(raw);
          const message = McpServerMessageSchema.parse(body);
          await deadline(() => receive(ctx, message), MESSAGE_MS, ctx.controller.signal);
        })
        .catch(() => drop(ctx, "protocol"))
        .finally(() => {
          ctx.queued--;
        });
    };
    socket.onerror = () => drop(ctx, null);
    socket.onclose = () => drop(ctx, null);
    notify();
  }

  async function reconcile(): Promise<void> {
    try {
      await ready();
    } catch {
      return;
    }
    if (storageFailed) return;
    if (!config.enabled) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      await chrome.alarms.clear(MCP_BRIDGE_ALARM).catch(() => undefined);
      if (connection) drop(connection, null);
      else {
        connectionState = "disabled";
        error = null;
        notify();
      }
      return;
    }
    await chrome.alarms.create(MCP_BRIDGE_ALARM, { periodInMinutes: 0.5 });
    if (connection && connection.port !== config.port) {
      drop(connection, null);
    }
    if (connection && active(connection)) {
      if (connection.phase === "connected") {
        try {
          send(connection, { type: "pong" });
        } catch {
          drop(connection, null);
        }
      }
      return;
    }
    if (connection) drop(connection, null);
    // With no AI app open nothing listens, which is normal: wait for the next try without a
    // refused WebSocket.
    if (probing) return;
    probing = true;
    const port = config.port;
    const listening = await (host.listening ?? bridgeListening)(port).finally(() => {
      probing = false;
    });
    // The person may have turned the bridge off or changed its port while it asked.
    const wanted = (): boolean =>
      config.enabled && !storageFailed && !connection && config.port === port;
    if (!wanted()) return;
    if (listening) open(port);
    else if (connectionState !== "waiting" || error) {
      connectionState = "waiting";
      error = null;
      notify();
    }
  }

  /**
   * Must be called synchronously in the service worker's top-level turn so MV3 registers the
   * alarm listener before any await.
   */
  function start(): void {
    if (started) return;
    started = true;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === MCP_BRIDGE_ALARM) void reconcile();
    });
    void reconcile();
  }

  async function retireClientEntries(broker: McpBrokerInfo, clientId: string): Promise<void> {
    retiredClients.add(clientId);
    clientLastSeen.delete(clientId);
    let changed = false;
    for (const entry of entries.values()) {
      if (!sameClient(entry.owner, broker, clientId)) continue;
      if (transfer?.entry === entry) abortTransfer();
      if (entry.status.exportAllowed) {
        changed = setStatus(entry, { exportAllowed: false }) || changed;
      }
      // Cancel unstarted inbox drafts so a closed MCP client does not block new sessions.
      // A recording already started by the person continues uninterrupted in Enarro.
      if (entry.status.state === "awaiting_user" && !entry.status.runId && !entry.stopping) {
        entry.selected = false;
        changed =
          setStatus(entry, {
            state: "stopped",
            message: messages.stopped,
            exportAllowed: false,
          }) || changed;
      }
    }
    if (changed) {
      await persist();
      notify();
    }
  }

  /**
   * A plan whose AI app went away waits only for the person, who can still record it. A new
   * request takes its place, and the plan stays in History. A run past its plan is never given up.
   */
  async function dropOrphanPlan(broker: McpBrokerInfo): Promise<void> {
    const run = await deadline(host.getRun, MESSAGE_MS);
    const requestId = run?.mcpRequestId;
    if (!requestId || !waitsForPerson(run)) return;
    const entry = entries.get(requestId);
    if (!entry) {
      // Chrome forgets the request when Enarro reloads, and the plan outlives it.
      await deadline(() => host.cancelPlan(requestId), MESSAGE_MS);
    } else if (!isLiveOwner(entry, broker)) await stopEntry(entry);
  }

  function replyError(
    ctx: Connection,
    clientId: string,
    commandId: string,
    requestId: string,
    code: string,
  ): void {
    send(ctx, {
      type: "reply",
      clientId,
      commandId,
      requestId,
      ok: false,
      error: {
        code,
        message:
          code === "request-not-found"
            ? messages.unknown
            : "This command was not applied. Review this request and its export permission in Enarro before trying again.",
      },
    });
  }

  async function receive(ctx: Connection, message: McpServerMessage): Promise<void> {
    if (ctx.phase === "hello") {
      if (message.type !== "hello-accepted") throw new Error("mcp-protocol");
      const broker = McpBrokerInfoSchema.strip().parse(message);
      if (broker.extensionId !== chrome.runtime.id || broker.port !== ctx.port)
        throw new Error("mcp-protocol");
      ctx.broker = broker;
      ctx.phase = "connected";
      ctx.established = true;
      clearTimeout(ctx.timer);
      for (const key of commands.keys()) {
        if (!key.startsWith(`${broker.brokerId}:`)) commands.delete(key);
      }
      retiredClients.clear();
      clientLastSeen.clear();
      let retired = false;
      for (const entry of entries.values()) {
        // A bound run is followed to its end, whichever bridge is here.
        if (
          !sameBroker(entry.owner, broker) &&
          !terminal(entry.status.state) &&
          !entry.status.runId
        ) {
          entry.selected = false;
          retired =
            setStatus(entry, { state: "failed", message: messages.failed, exportAllowed: false }) ||
            retired;
        } else if (sameBroker(entry.owner, broker)) retired = grantAutoExport(entry) || retired;
      }
      if (retired) await persist();
      if (!active(ctx)) return;
      connectionState = "connected";
      error = null;
      notify();
      // A worker that stopped while it got a request ready picks it up here.
      resumeUnattended();
      return;
    }

    if (!active(ctx) || !ctx.broker) return;
    const broker = ctx.broker;

    if (message.type === "hello-accepted") throw new Error("mcp-protocol");

    if (message.type === "ping") {
      const now = Date.now();
      const liveSet = new Set(message.clientIds);
      for (const clientId of message.clientIds) clientLastSeen.set(clientId, now);
      send(ctx, { type: "pong" });
      for (const [clientId, seenAt] of [...clientLastSeen]) {
        if (!liveSet.has(clientId) && now - seenAt >= CLIENT_LEASE_MS) {
          await retireClientEntries(broker, clientId);
        }
      }
      return;
    }

    if (message.type === "health-request") {
      try {
        const info = await deadline(host.getProviderInfo, HEALTH_MS, ctx.controller.signal);
        if (active(ctx))
          send(ctx, { type: "health-reply", commandId: message.commandId, ok: true, info });
      } catch {
        if (active(ctx))
          send(ctx, {
            type: "health-reply",
            commandId: message.commandId,
            ok: false,
            error: { code: "health-failed", message: "Could not read Enarro's saved AI state." },
          });
      }
      return;
    }

    if (message.type === "close-client") {
      await retireClientEntries(broker, message.clientId);
      if (active(ctx))
        send(ctx, {
          type: "client-closed",
          commandId: message.commandId,
          clientId: message.clientId,
        });
      return;
    }

    if (message.type === "export-ack" || message.type === "export-result") {
      if (ctx.cancelledExports.get(message.commandId) === message.requestId) return;
      const current = transfer;
      if (
        !current?.waiter ||
        current.connection !== ctx ||
        current.commandId !== message.commandId ||
        current.entry.owner.clientId !== message.clientId ||
        current.entry.request.requestId !== message.requestId
      )
        throw new Error("mcp-protocol");
      current.waiter.receive(message);
      return;
    }

    const clientId = message.clientId;
    if (retiredClients.has(clientId)) {
      const reqId = message.type === "request" ? message.request.requestId : message.requestId;
      replyError(ctx, clientId, message.commandId, reqId, "request-not-found");
      return;
    }
    clientLastSeen.set(clientId, Date.now());

    const requestId = message.type === "request" ? message.request.requestId : message.requestId;
    // Kept for the worker's life, so never with an AI app's sign-in passwords in it.
    const fingerprint = JSON.stringify(
      message.type === "request" ? { ...message, request: requestView(message.request) } : message,
    );
    const commandKey = `${broker.brokerId}:${clientId}:${message.commandId}`;
    const previous = commands.get(commandKey);
    if (previous && previous !== fingerprint) throw new Error("mcp-protocol");
    if (!previous) {
      if (commands.size >= 1024) throw new Error("mcp-session-full");
      commands.set(commandKey, fingerprint);
    }

    if (message.type === "request") {
      let entry = entries.get(requestId);
      let arrived = false;
      if (entry) {
        if (
          !sameClient(entry.owner, broker, clientId) ||
          JSON.stringify(entry.request) !== JSON.stringify(message.request)
        ) {
          replyError(ctx, clientId, message.commandId, requestId, "request-not-found");
          return;
        }
      } else {
        await dropOrphanPlan(broker).catch(() => undefined);
        if (entries.size >= MAX_REQUESTS) {
          const retired = [...entries.values()].find(
            (value) => terminal(value.status.state) && !isLiveOwner(value, broker),
          );
          if (retired) entries.delete(retired.request.requestId);
        }
        if (
          entries.size >= MAX_REQUESTS ||
          [...entries.values()].some((value) => !terminal(value.status.state))
        ) {
          replyError(ctx, clientId, message.commandId, requestId, "session-busy");
          return;
        }
        entry = {
          request: McpRecordingRequestSchema.parse(message.request),
          owner: {
            brokerId: broker.brokerId,
            clientId,
            port: broker.port,
            extensionId: broker.extensionId,
          },
          selected: false,
          // The switch as it is when the request arrives. Turning it off later still stops it.
          autonomous: config.autonomous,
          autoStarted: false,
          stopping: false,
          exportState: "idle",
          sentBytes: 0,
          status: {
            requestId,
            revision: 0,
            state: "awaiting_user",
            message: "",
            exportAllowed: false,
          },
        };
        entry.status.message = describe(entry, "awaiting_user");
        entries.set(requestId, entry);
        await persist();
        notify();
        arrived = true;
      }
      if (active(ctx))
        send(ctx, {
          type: "reply",
          clientId,
          commandId: message.commandId,
          requestId,
          ok: true,
          status: wired(entry, broker),
        });
      // Planning can take minutes; the broker has its answer already. A repeat never begins again.
      if (arrived && auto(entry)) void host.begin?.(requestId).catch(() => undefined);
      return;
    }

    const entry = entries.get(requestId);
    if (!entry || !sameClient(entry.owner, broker, clientId)) {
      replyError(ctx, clientId, message.commandId, requestId, "request-not-found");
      return;
    }

    if (message.type === "export-request") {
      if (previous) {
        if (transfer?.connection === ctx && transfer.commandId === message.commandId) return;
        replyError(ctx, clientId, message.commandId, requestId, "command-used");
        return;
      }
      if (
        transfer ||
        entry.status.state !== "complete" ||
        !entry.status.exportAllowed ||
        entry.status.recordingId !== message.recordingId ||
        !entry.status.media
      ) {
        replyError(ctx, clientId, message.commandId, requestId, "consent-required");
        return;
      }
      const current: Transfer = {
        connection: ctx,
        entry,
        commandId: message.commandId,
        recordingId: message.recordingId,
        controller: new AbortController(),
      };
      transfer = current;
      entry.exportState = "sending";
      entry.sentBytes = 0;
      notify();
      void exportVideo(current);
      return;
    }

    // Recorder finalization must not block replies on this connection.
    if (message.type === "stop") void stopEntry(entry).catch(() => undefined);
    else await refreshRun();
    if (active(ctx))
      send(ctx, {
        type: "reply",
        clientId,
        commandId: message.commandId,
        requestId,
        ok: true,
        status: wired(entry, broker),
      });
  }

  async function stopEntry(entry: McpEntry): Promise<void> {
    if (terminal(entry.status.state) || entry.stopping) return;
    entry.stopping = true;
    if (!setStatus(entry, { exportAllowed: false })) entry.status.revision++;
    if (transfer?.entry === entry) abortTransfer();
    // Persist the stop marker before invoking the agent. A restart never repeats it.
    await persist();
    let state: "stopped" | "failed" = "stopped";
    try {
      if (entry.status.runId) {
        const run = await deadline(host.getRun, MESSAGE_MS);
        if (run?.id === entry.status.runId && !terminal(run.status))
          await deadline(() => host.stopRun(run.id), MESSAGE_MS);
        else if (run?.id !== entry.status.runId) state = "failed";
      } else await deadline(() => host.cancelPlan(entry.request.requestId), MESSAGE_MS);
    } catch {
      // A lost stop answer is uncertain. Retire it, never replay the command.
      state = "failed";
    }
    setStatus(entry, { state, message: messages[state] });
    entry.selected = false;
    await persist();
    sendStatus(entry);
    notify();
  }

  async function updateRun(): Promise<void> {
    await ready();
    const candidates = [...entries.values()]
      .filter((entry) => entry.status.runId && !terminal(entry.status.state) && !entry.stopping)
      .map((entry) => ({ entry, revision: entry.status.revision }));
    if (candidates.length === 0) return;
    const currentRun = await deadline(host.getRun, MESSAGE_MS);
    let changed = false;
    const starts: { run: AgentRun; request: McpRecordingRequest }[] = [];
    const moves: {
      request: McpRecordingRequest;
      from: McpRecordingStatus["state"];
      to: McpRecordingStatus["state"];
      run: AgentRun;
    }[] = [];
    for (const { entry, revision } of candidates) {
      const runId = entry.status.runId;
      if (!runId) continue;
      const run =
        currentRun?.id === runId
          ? currentRun
          : await deadline(() => host.getSavedRun(runId), MESSAGE_MS);
      if (
        !entry.status.runId ||
        entry.status.revision !== revision ||
        entry.stopping ||
        terminal(entry.status.state)
      )
        continue;
      if (
        run?.id !== runId ||
        run.startedAt !== entry.runStartedAt ||
        (run !== currentRun &&
          (run.mcpRequestId !== entry.request.requestId || run.recordingId !== runId))
      ) {
        changed =
          setStatus(entry, { state: "failed", message: messages.failed, exportAllowed: false }) ||
          changed;
      } else {
        let state: McpRecordingStatus["state"] = run.status;
        let recording: Recording | undefined;
        if (run.recordingId) {
          if (run.recordingId !== run.id) state = "failed";
          else recording = await deadline(() => host.getRecording(run.id), MESSAGE_MS);
        }
        if (entry.status.revision !== revision) continue;
        if (recording && (recording.id !== run.id || recording.startedAt < run.startedAt))
          state = "failed";
        if (state === "complete" && recording?.status === "recording") state = "starting";
        else if (
          state === "complete" &&
          (recording?.status !== "complete" || recording.error !== null || recording.bytes <= 0)
        )
          state = "failed";
        let rendering = false;
        let captionError = false;
        if (state === "complete" && recording && run.captions.length) {
          const source = recording;
          const copy = await deadline(() => host.planVideo(source, run.captions), FRAME_MS).catch(
            () => "failed" as const,
          );
          if (entry.status.revision !== revision) continue;
          if (copy === "pending") {
            rendering = true;
            state = "running";
          } else if (copy === "failed") {
            captionError = true;
            state = "failed";
          } else if (copy) {
            entry.captioned = true;
            recording = { ...source, bytes: copy.size, mimeType: copy.type };
          }
        }
        const media =
          state === "complete" && recording
            ? {
                bytes: recording.bytes,
                mimeType: recording.mimeType,
                durationMs: recording.durationMs,
              }
            : undefined;
        if (
          media &&
          (media.bytes > MCP_MAX_VIDEO_BYTES ||
            !/^video\/(webm|mp4)(?:;[ -~]+)?$/.test(media.mimeType))
        )
          state = "failed";
        if (run.passwordRecorded) entry.passwordRecorded = true;
        const from = entry.status.state;
        let message = "Adding captions to the video. Wait with get_status.";
        if (captionError)
          message =
            "Enarro saved the original but couldn't add captions. Retry the captioned download in Enarro. Do not record again.";
        else if (!rendering) message = describe(entry, state, run);
        // What the agent did, so the app can follow and explain a stop without the panel.
        if (!rendering && !captionError && ACTING.includes(state)) {
          const journal = await deadline(() => host.getJournal(run.id), MESSAGE_MS).catch(() => []);
          if (entry.status.revision !== revision) continue;
          message += recentActions([...(run.setupLog ?? []), ...journal], 990 - message.length);
        }
        if (from !== state && auto(entry))
          moves.push({ request: entry.request, from, to: state, run });
        changed =
          setStatus(entry, {
            state,
            message,
            // The run's own failure, so a calling agent can tell a rejected plan from a provider
            // that is down. The detail is already scrubbed of secrets.
            error: captionError
              ? { code: "narration-export-failed", message }
              : run.error
                ? {
                    code: run.modelLimit?.code ?? run.setupCause ?? run.error.slice(0, 80),
                    message:
                      state === "stopped" && run.setupCause
                        ? message
                        : (run.errorDetail ?? messages[state]),
                  }
                : null,
            // Turning the switch on was the yes for saving an unattended video.
            exportAllowed: autoExport(entry) && state === "complete" && media !== undefined,
            ...(recording?.id === run.id ? { recordingId: recording.id } : {}),
            ...(state === "complete" ? { media } : {}),
          }) || changed;
        if (state === "approval" && auto(entry) && !entry.autoStarted && run === currentRun) {
          entry.autoStarted = true;
          changed = true;
          // Sensitive plans wait for the person. A revision must not silently start the run.
          if (!planNeedsReview(run)) starts.push({ run, request: entry.request });
          else if (from === state) moves.push({ request: entry.request, from, to: state, run });
        }
      }
      if (terminal(entry.status.state)) entry.selected = false;
      if (changed) sendStatus(entry);
    }
    if (changed) {
      // The start is written down first, so a restarted worker never presses it again.
      await persist();
      notify();
    }
    for (const { request, from, to, run } of moves) host.moved?.(request, from, to, run);
    for (const { run, request } of starts)
      void host.startRun?.(run, request).catch(() => undefined);
  }

  function refreshRun(): Promise<void> {
    refreshRevision++;
    if (refresh) return refresh;
    // Coalesce notifications, but read again if a run changed during an async storage read.
    refresh = (async () => {
      let revision: number;
      do {
        revision = refreshRevision;
        await updateRun();
      } while (refreshRevision !== revision);
    })().finally(() => {
      refresh = undefined;
    });
    return refresh;
  }

  async function completed(
    entry: McpEntry,
    recordingId: string,
  ): Promise<Recording & { copy?: Blob }> {
    if (
      entry.status.state !== "complete" ||
      entry.status.runId !== recordingId ||
      entry.status.recordingId !== recordingId ||
      entry.runStartedAt === undefined
    )
      throw new Error("mcp-recording");
    const saved = await deadline(() => host.getRecording(recordingId), MESSAGE_MS);
    if (
      saved?.id !== recordingId ||
      saved.status !== "complete" ||
      saved.error !== null ||
      saved.startedAt < entry.runStartedAt
    )
      throw new Error("mcp-recording");
    // Re-read the same verified copy at consent and transfer. A missing copy is never raw consent.
    const copy = entry.captioned ? await deadline(() => host.planVideo(saved), FRAME_MS) : null;
    if (copy === "pending" || (entry.captioned && !copy)) throw new Error("mcp-recording");
    const video = copy ? { ...saved, bytes: copy.size, mimeType: copy.type, copy } : saved;
    if (video.bytes !== entry.status.media?.bytes || video.mimeType !== entry.status.media.mimeType)
      throw new Error("mcp-recording");
    return video;
  }

  function waitExport(
    current: Transfer,
    kind: ExportMessage["type"],
    sendMessage: () => void,
    sequence = -1,
    bytes = 0,
  ): Promise<ExportMessage> {
    return deadline(
      () =>
        new Promise<ExportMessage>((resolve, reject) => {
          current.waiter = {
            reject: () => reject(new Error("mcp-export-cancelled")),
            receive: (message) => {
              if (
                message.type !== kind ||
                (message.type === "export-ack" &&
                  (message.sequence !== sequence || message.receivedBytes !== bytes))
              ) {
                reject(new Error("mcp-export-protocol"));
                return;
              }
              current.waiter = undefined;
              resolve(message);
            },
          };
          sendMessage();
        }),
      FRAME_MS,
      current.controller.signal,
    ).finally(() => {
      current.waiter = undefined;
    });
  }

  function exportCurrent(current: Transfer): Connection {
    const ctx = linked();
    if (
      transfer !== current ||
      current.controller.signal.aborted ||
      ctx !== current.connection ||
      !current.entry.status.exportAllowed ||
      ownedByBroker(current.entry.request.requestId) !== current.entry
    )
      throw new Error("mcp-export-cancelled");
    return ctx;
  }

  async function exportVideo(current: Transfer): Promise<void> {
    const { entry } = current;
    const clientId = entry.owner.clientId;
    try {
      const ctx = exportCurrent(current);
      const recording = await completed(entry, current.recordingId);
      const broker = ctx.broker;
      if (
        !broker ||
        recording.bytes > broker.maxRecordingBytes ||
        recording.bytes > MCP_MAX_VIDEO_BYTES
      )
        throw new Error("mcp-export-size");
      const blob =
        recording.copy ??
        (await deadline(() => host.getBlob(recording.id), FRAME_MS, current.controller.signal));
      exportCurrent(current);
      if (blob.size !== recording.bytes || blob.type !== recording.mimeType)
        throw new Error("mcp-export-size");
      const media = {
        bytes: blob.size,
        mimeType: recording.mimeType,
        durationMs: recording.durationMs,
      };
      await waitExport(current, "export-ack", () =>
        send(ctx, {
          type: "export-begin",
          clientId,
          commandId: current.commandId,
          requestId: entry.request.requestId,
          recordingId: recording.id,
          media,
        }),
      );
      for (let offset = 0, sequence = 0; offset < blob.size; sequence++) {
        exportCurrent(current);
        const end = Math.min(blob.size, offset + broker.maxChunkBytes);
        // Only one negotiated chunk becomes JS bytes. The recording remains a Blob.
        const payload = new Uint8Array(
          await deadline(
            () => blob.slice(offset, end).arrayBuffer(),
            FRAME_MS,
            current.controller.signal,
          ),
        );
        exportCurrent(current);
        if (ctx.socket.bufferedAmount > MAX_BUFFERED_BYTES)
          throw new Error("mcp-export-backpressure");
        const frame = encodeMcpChunk(current.commandId, sequence, payload);
        await waitExport(current, "export-ack", () => ctx.socket.send(frame), sequence, end);
        offset = end;
        entry.sentBytes = offset;
        notify();
      }
      exportCurrent(current);
      const result = await waitExport(current, "export-result", () =>
        send(ctx, {
          type: "export-finish",
          clientId,
          commandId: current.commandId,
          requestId: entry.request.requestId,
        }),
      );
      exportCurrent(current);
      if (
        result.type !== "export-result" ||
        !result.ok ||
        result.bytes !== blob.size ||
        !result.sha256
      )
        throw new Error("mcp-export-result");
      entry.exportState = "saved";
    } catch {
      rememberCancelledExport(current);
      entry.exportState = "failed";
      try {
        if (active(current.connection))
          replyError(
            current.connection,
            clientId,
            current.commandId,
            entry.request.requestId,
            "export-failed",
          );
      } catch {
        /* The UI keeps the fixed failure state. */
      }
    } finally {
      current.controller.abort();
      if (transfer === current) transfer = null;
      setStatus(entry, { exportAllowed: false });
      await persist().catch(() => undefined);
      try {
        sendStatus(entry);
      } catch {
        /* A lost connection never retries media. */
      }
      notify();
    }
  }

  async function state(): Promise<McpUiState> {
    await ready();
    const broker = connection?.phase === "connected" ? connection.broker : undefined;
    return McpUiStateSchema.parse({
      enabled: config.enabled,
      port: config.port,
      autonomous: config.autonomous,
      connection: connectionState,
      error,
      outputDirectory: broker?.outputDirectory ?? null,
      maxRecordingBytes: broker?.maxRecordingBytes ?? null,
      requests: [...entries.values()].map((entry) => ({
        request: requestView(entry.request),
        status: entry.status,
        owned: !!broker && isLiveOwner(entry, broker),
        selected: entry.selected,
        autonomous: auto(entry),
        ...(entry.hold && auto(entry) ? { hold: entry.hold } : {}),
        ...(entry.passwordRecorded ? { passwordRecorded: true as const } : {}),
        exportState: entry.exportState,
        sentBytes: entry.sentBytes,
      })),
    });
  }

  /**
   * The switch changed. Requests that came while it was on now follow it: off takes back the
   * automatic save of a video not saved yet, on gives it back, and both reword the status.
   */
  async function rewordUnattended(): Promise<void> {
    let changed = false;
    for (const entry of entries.values()) {
      if (!entry.autonomous || entry.stopping) continue;
      let moved = false;
      if (!config.autonomous && entry.status.exportAllowed && entry.exportState !== "saved") {
        if (transfer?.entry === entry) abortTransfer();
        moved = setStatus(entry, { exportAllowed: false });
      }
      moved = grantAutoExport(entry) || moved;
      if (!terminal(entry.status.state) || entry.status.state === "complete")
        moved = setStatus(entry, { message: describe(entry, entry.status.state) }) || moved;
      if (moved) sendStatus(entry);
      changed = moved || changed;
    }
    if (changed) await persist();
  }

  async function handleUi(raw: McpUiRequest): Promise<McpUiState> {
    const message = McpUiRequestSchema.parse(raw);
    await ready();
    if (storageFailed && message.type !== "status") throw new Error("mcp-storage");
    switch (message.type) {
      case "status":
        await refreshRun();
        break;
      case "set-config": {
        const next = McpConfigSchema.parse({
          enabled: message.enabled,
          port: message.port,
          autonomous: message.autonomous,
        });
        await deadline(() => saveMcpConfig(next), MESSAGE_MS);
        const switched = next.autonomous !== config.autonomous;
        config = next;
        if (switched) await rewordUnattended();
        await reconcile();
        break;
      }
      case "use-request": {
        const entry = ownedByBroker(message.requestId);
        if (entry.status.state !== "awaiting_user" || entry.stopping || entry.status.runId)
          throw new Error("mcp-request-used");
        if (
          [...entries.values()].some(
            (value) => value !== entry && value.selected && !terminal(value.status.state),
          )
        )
          throw new Error("mcp-request-busy");
        entry.selected = true;
        delete entry.hold;
        // The AI app stops reading the reason it waited.
        if (setStatus(entry, { message: describe(entry, "awaiting_user") })) sendStatus(entry);
        await persist();
        notify();
        break;
      }
      case "cancel-request": {
        // Only trusted extension pages reach this path. Remote commands still require live ownership.
        const entry = entries.get(message.requestId);
        if (!entry) throw new Error("mcp-request-not-found");
        await stopEntry(entry);
        break;
      }
      case "allow-export": {
        const entry = ownedByBroker(message.requestId);
        const ctx = linked();
        if (message.allowed && entry.exportState === "sending") throw new Error("mcp-export-busy");
        // Every intent, including a revoke while already false, invalidates an older pending grant.
        if (!setStatus(entry, { exportAllowed: false })) entry.status.revision++;
        const revision = entry.status.revision;
        if (message.allowed) {
          const recording = await completed(entry, message.recordingId);
          if (
            !ctx.broker ||
            ctx.broker.outputDirectory !== message.outputDirectory ||
            recording.bytes > ctx.broker.maxRecordingBytes ||
            linked() !== ctx ||
            entry.status.revision !== revision ||
            ownedByBroker(message.requestId) !== entry
          )
            throw new Error("mcp-export-changed");
        } else {
          if (entry.status.recordingId !== message.recordingId) throw new Error("mcp-recording");
          if (transfer?.entry === entry) abortTransfer();
        }
        setStatus(entry, { exportAllowed: message.allowed });
        await persist();
        sendStatus(entry);
        notify();
        break;
      }
    }
    return state();
  }

  /** The request the person (or the switch) chose to plan now, with the caller's own plan. */
  async function assertCanPlan(requestId: string): Promise<McpRecordingRequest> {
    await ready();
    return planningEntry(requestId).request;
  }

  /**
   * The yes is for the plan, not for the connection: a run goes on when its AI app closes or the
   * bridge drops, and the person can still start a plan that waits. Only a stop takes it back.
   * No entry: Chrome forgot the request when Enarro reloaded, and the person holds the plan.
   */
  async function assertRunConsent(requestId: string, runId: string): Promise<void> {
    await ready();
    const entry = entries.get(requestId);
    if (!entry) return;
    if (
      !entry.selected ||
      entry.stopping ||
      terminal(entry.status.state) ||
      (entry.status.runId && entry.status.runId !== runId)
    )
      throw new Error("mcp-request-used");
  }

  async function bindRun(requestId: string, runId: string): Promise<void> {
    await ready();
    const entry = planningEntry(requestId);
    const run = await deadline(host.getRun, MESSAGE_MS);
    if (
      run?.id !== runId ||
      run.recordingId !== null ||
      [...entries.values()].some((other) => other.status.runId === runId)
    )
      throw new Error("mcp-run-owner");
    planningEntry(requestId);
    entry.runStartedAt = run.startedAt;
    setStatus(entry, {
      runId,
      state: run.status,
      message: describe(entry, run.status, run),
      exportAllowed: false,
    });
    await persist();
    sendStatus(entry);
    notify();
    // A caller's own plan is ready before the run is bound; this read presses Start for it.
    void refreshRun().catch(() => undefined);
  }

  /** The request, when it may start now with no click: it waits in the inbox, untouched. */
  async function unattendedRequest(requestId: string): Promise<McpRecordingRequest | null> {
    await ready();
    const entry = entries.get(requestId);
    const broker = connection?.phase === "connected" ? connection.broker : undefined;
    if (
      !entry ||
      !broker ||
      !isLiveOwner(entry, broker) ||
      !auto(entry) ||
      entry.selected ||
      entry.stopping ||
      entry.status.runId ||
      entry.status.state !== "awaiting_user" ||
      [...entries.values()].some((other) => other !== entry && other.selected)
    )
      return null;
    return entry.request;
  }

  /**
   * Why an unattended request waits for the person. True when that is news, so the person hears
   * about each new reason once.
   */
  async function hold(requestId: string, reason: RequestHold): Promise<boolean> {
    await ready();
    const entry = entries.get(requestId);
    if (entry?.status.state !== "awaiting_user" || entry.stopping || entry.status.runId)
      return false;
    // Taken in hand meanwhile, such as by the chat's Plan this video, whose own grant woke a begin:
    // that plan is not "another video". Only a begin's own failure gives the request back.
    if (entry.selected && reason.reason !== "failed") return false;
    const news = JSON.stringify(entry.hold) !== JSON.stringify(reason);
    entry.hold = reason;
    // Nobody plans it now: the person may press Open chat, and a new site grant begins it again.
    entry.selected = false;
    if (setStatus(entry, { message: describe(entry, "awaiting_user") })) sendStatus(entry);
    await persist();
    notify();
    return news;
  }

  /**
   * Begins again each request that records without asking and waits for nothing only the person
   * can give: a fresh one, or one that waits for Chrome to allow a site.
   */
  function resumeUnattended(): void {
    for (const entry of entries.values())
      if (
        auto(entry) &&
        entry.status.state === "awaiting_user" &&
        !entry.selected &&
        !entry.stopping &&
        !entry.status.runId &&
        (!entry.hold || entry.hold.reason === "site-access")
      )
        void host.begin?.(entry.request.requestId).catch(() => undefined);
  }

  /** The run belongs to a request that records without asking. */
  function isUnattended(requestId: string | undefined): boolean {
    const entry = requestId ? entries.get(requestId) : undefined;
    return !!entry && auto(entry) && !terminal(entry.status.state);
  }

  return {
    start,
    handleUi,
    state,
    assertCanPlan,
    assertRunConsent,
    /** The sign-ins the AI app sent with this request, for its run's Start. Never for a page. */
    async appLogins(requestId: string): Promise<McpLogin[]> {
      await ready();
      return entries.get(requestId)?.request.logins ?? [];
    },
    async conversationKey(requestId: string): Promise<string> {
      await ready();
      const owner = entries.get(requestId)?.owner;
      return owner ? `${owner.brokerId}:${owner.clientId}` : requestId;
    },
    bindRun,
    refreshRun,
    unattendedRequest,
    hold,
    resumeUnattended: async () => {
      await ready();
      resumeUnattended();
    },
    isUnattended,
  };
}
