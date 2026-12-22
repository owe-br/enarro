import { MAX_RUN_TABS } from "@enarro/shared";
import type en from "../i18n/locales/en.json";
import {
  MAX_RUN_TOKENS,
  MAX_RUN_TURNS,
  RUN_ACTIVE_MS,
  RUN_WALL_MS,
} from "../modules/agent/budget.ts";
type TranslationKey = keyof typeof en;

export function agentErrorKey(cause: unknown): TranslationKey {
  let code = "";
  if (cause instanceof Error) code = cause.message;
  else if (typeof cause === "string") code = cause;
  switch (code) {
    case "browser-permission":
      return "agentPermissionDenied";
    // A start nobody clicked could not ask Chrome; the person's Start can.
    case "browser-site-access":
      return "agentSiteAccessNeeded";
    case "agent-instructions-unavailable":
      return "agentSavedInstructionsFailed";
    case "agent-mcp-recording-active":
      return "activeExists";
    case "mcp-not-connected":
    case "mcp-request-not-found":
    case "mcp-request-used":
    case "mcp-storage":
      return "agentToolChanged";
    case "agent-provider-required":
      return "agentConnectionRequired";
    case "model-auth":
      return "agentModelAuthFailed";
    case "model-quota":
      return "agentModelQuota";
    case "model-rate-limited":
      return "agentModelRateLimited";
    case "model-unavailable":
    case "model-timeout":
    case "model-failed":
      return "agentModelUnavailable";
    case "model-invalid-response":
      return "agentModelInvalidResponse";
    case "model-invalid-request":
      return "agentModelRefusedRequest";
    case "model-empty":
      return "agentModelEmpty";
    case "model-plan-rejected":
      return "agentModelPlanRejected";
    case "model-unknown-tool":
      return "agentModelUnknownTool";
    case "model-bad-arguments":
      return "agentModelBadArguments";
    case "model-unknown-tab":
      return "agentModelUnknownTab";
    case "model-blocked":
      return "agentModelBlocked";
    case "model-output-limit":
      return "agentModelCutOff";
    case "model-context-limit":
      return "agentContextLimit";
    case "agent-no-progress":
      return "agentNoProgress";
    case "agent-turn-limit":
      return "agentTurnLimit";
    case "agent-plan-too-long":
      return "agentPlanTooLong";
    case "agent-token-limit":
      return "agentTokenLimit";
    case "agent-time-limit":
      return "agentTimeLimit";
    case "agent-usage-unknown":
      return "agentUsageMissing";
    case "agent-secret-blocked":
      return "agentSecretBlocked";
    case "agent-interrupted":
      return "agentInterrupted";
    case "agent-recording-ended":
    case "recording-not-found":
      return "agentRecordingEnded";
    case "agent-already-active":
      return "agentAlreadyRunning";
    case "agent-not-active":
    case "agent-not-ready":
    case "agent-action-expired":
    case "agent-stopped":
    case "browser-stopped":
    case "browser-interrupted":
    case "model-cancelled":
      return "agentRunChanged";
    case "browser-origin":
      return "agentSiteBlocked";
    case "browser-tab-site":
      return "agentTabSite";
    case "browser-window":
      return "agentWindowFailed";
    case "agent-setup-failed":
      return "agentSetupFailed";
    case "agent-setup-stopped":
      return "agentSetupStopped";
    case "agent-setup-missing":
      return "agentSetupMissing";
    case "agent-setup-unreadable":
      return "agentSetupUnreadable";
    case "agent-setup-recording":
      return "agentSetupRecording";
    case "recording-export-busy":
      return "captureExportBusy";
    case "capture-permission-denied":
    case "capture-cancelled":
      return "agentCaptureCancelled";
    case "capture-start-failed":
    case "capture-tab-changed":
    case "capture-format-unavailable":
      return "agentCaptureFailed";
    case "recording-already-active":
    case "agent-wrong-recording":
      return "agentRecordingMismatch";
    case "browser-credential":
    case "browser-used":
      return "agentCredentialFailed";
    case "agent-passwords-full":
      return "agentPasswordsFull";
    case "agent-password-insecure":
      return "agentPasswordInsecure";
    case "browser-control":
      return "agentControlUnknown";
    case "browser-stale":
      return "agentControlStale";
    case "browser-covered":
      return "agentControlCovered";
    case "browser-target-blocked":
      return "agentTargetBlocked";
    case "browser-target-moved":
      return "agentTargetMoved";
    case "browser-click-unknown":
      return "agentClickUnknown";
    case "browser-field-unknown":
      return "agentFieldUnknown";
    case "browser-tab-unavailable":
      return "agentMissingTab";
    case "browser-tab-limit":
      return "agentTabLimit";
    case "browser-read-changed":
      return "agentReadChanged";
    case "browser-scroll":
      return "agentScrollFailed";
    case "browser-timeout":
      return "agentBrowserTimeout";
    case "browser-page":
      return "agentPageChanged";
    case "browser-input":
      return "agentProtectedField";
    case "browser-attach":
    case "browser-busy":
    case "browser-owner":
      return "agentBrowserAttachFailed";
    case "browser-journal":
      return "agentJournalFailed";
    case "browser-browser":
      return "agentBrowserUnavailable";
    default:
      return "agentRequestFailed";
  }
}

/** The numbers the limit errors name, in the reader's own number format. */
export function runLimits(language: string): Record<string, string | number> {
  return {
    tabs: MAX_RUN_TABS,
    turns: MAX_RUN_TURNS,
    tokens: new Intl.NumberFormat(language).format(MAX_RUN_TOKENS),
    work: RUN_ACTIVE_MS / 60_000,
    total: RUN_WALL_MS / 60_000,
  };
}

/** A run's error in words. A signed-in provider that refuses is fixed by signing in, not a key. */
export function runErrorKey(code: string, signedIn: boolean): TranslationKey {
  const key = agentErrorKey(code);
  return key === "agentModelAuthFailed" && signedIn ? "agentSignInFailed" : key;
}

/** Where an error's one fix lives. "plan-again" fills the composer with the goal. */
export type AgentErrorFix = "ai-settings" | "sign-in" | "plan-again" | null;

/** The way out of an error that ended a run. Nothing is retried while recording. */
export function agentErrorFix(key: TranslationKey): AgentErrorFix {
  switch (key) {
    case "agentModelAuthFailed":
    case "agentModelInvalidResponse":
    case "agentModelRefusedRequest":
    case "agentModelEmpty":
    case "agentModelPlanRejected":
    case "agentModelUnknownTool":
    case "agentModelBadArguments":
    case "agentModelUnknownTab":
    case "agentModelQuota":
    case "agentModelRateLimited":
    case "agentConnectionRequired":
    case "agentSavedInstructionsFailed":
      return "ai-settings";
    case "agentSignInFailed":
      return "sign-in";
    // The last action or the usage is uncertain: the person checks first, then decides. A run
    // stopped before it recorded anything needs no fix, and a full password list names its own.
    case "agentNoProgress":
    case "agentInterrupted":
    case "agentRecordingEnded":
    case "agentControlUnknown":
    case "agentClickUnknown":
    case "agentFieldUnknown":
    case "agentBrowserTimeout":
    case "agentUsageMissing":
    case "agentRunChanged":
    case "agentToolChanged":
    case "activeExists":
    case "captureExportBusy":
    case "agentSetupStopped":
    case "agentSetupMissing":
    case "agentSetupUnreadable":
    case "agentPasswordsFull":
      return null;
    default:
      return "plan-again";
  }
}
