import type { AgentRun } from "../shared/agent.ts";
import type { McpUiState } from "../shared/mcp.ts";

export type RequestEntry = McpUiState["requests"][number];

/**
 * What an AI app's request needs from the person now.
 *
 * - site, plan, save: a decision this window takes.
 * - hold, question, chat: something only the chat can finish.
 * - wait: Enarro is on it, and the next decision may come to this window.
 * - working: the run is on. over: nothing is left to decide. gone: nobody is waiting for it here.
 */
export type RequestStage =
  | "site"
  | "plan"
  | "save"
  | "hold"
  | "question"
  | "chat"
  | "wait"
  | "working"
  | "over"
  | "gone";

export function requestStage(entry: RequestEntry | undefined, run: AgentRun | null): RequestStage {
  // Without its AI app nobody plans a request. A plan that is ready is still the person's to record.
  if (!entry || (!entry.owned && entry.status.state === "awaiting_user")) return "gone";
  const { status, hold } = entry;
  switch (status.state) {
    case "awaiting_user":
      if (hold) return hold.reason === "site-access" ? "site" : "hold";
      return entry.autonomous ? "wait" : "chat";
    case "planning":
      return "wait";
    case "question":
      return "question";
    case "approval":
    case "starting":
      if (run?.recordingId) return "working";
      // The plan stays up while it starts, so a start that fails keeps what the person typed.
      return run?.status === "approval" || run?.status === "starting" ? "plan" : "wait";
    case "running":
    case "action":
    case "takeover":
      return "working";
    case "complete":
      return waitsForSave(entry) ? "save" : "over";
    case "stopped":
    case "failed":
    case "unknown":
      return "over";
  }
}

/** The video is done and the AI app may not save it until the person says so. */
export function waitsForSave({ owned, status, exportState }: RequestEntry): boolean {
  return owned && status.state === "complete" && !status.exportAllowed && exportState !== "saved";
}

/** Over the size the AI app's bridge accepts. The video stays in Enarro. */
export function tooLargeToSave(
  { status }: RequestEntry,
  { maxRecordingBytes }: McpUiState,
): boolean {
  return !!status.media && maxRecordingBytes !== null && status.media.bytes > maxRecordingBytes;
}
