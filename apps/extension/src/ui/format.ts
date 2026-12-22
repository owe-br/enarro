import type { TFunction } from "i18next";
import { PROVIDERS, type ProviderId } from "../shared/providers.ts";

/** A provider's name as people read it. A custom endpoint has no brand, so its name is translated. */
export function providerName(provider: ProviderId, t: TFunction): string {
  return provider === "custom" ? t("aiCustom") : PROVIDERS[provider].name;
}

/** A saved model as people read it: the provider's name for it, else its id. */
export function modelLabel(settings: { model: string; modelName?: string | undefined }): string {
  return settings.modelName ?? settings.model;
}

/** The name with the id after it, where two models could share a name. The id alone without one. */
export function modelWithId(settings: { model: string; modelName?: string | undefined }): string {
  return settings.modelName ? `${settings.modelName} (${settings.model})` : settings.model;
}

/** The AI chip: the model first and the effort after it, so a narrow panel clips the effort. */
export function chipText(
  settings: { model: string; modelName?: string | undefined },
  effort?: string,
): string {
  return effort ? `${modelLabel(settings)} · ${effort}` : modelLabel(settings);
}

export const agentStatusKeys = {
  planning: "agentPlanning",
  question: "agentQuestion",
  approval: "agentApproval",
  starting: "agentStarting",
  running: "agentRunning",
  action: "agentAction",
  takeover: "agentTakeover",
  complete: "agentComplete",
  stopped: "agentStopped",
  failed: "agentFailed",
} as const;

export function formatTimestamp(at: number, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  }).format(at);
}

export function formatDuration(durationMs: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "second",
    unitDisplay: "short",
    maximumFractionDigits: 0,
  }).format(Math.max(0, durationMs) / 1000);
}

/** The video's own clock, the way a player shows it: 0:09, 12:30, 1:02:03. */
export function timecode(ms: number): string {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** Locale-native file size: KB under 1 MB, so a 30 KB test video does not read as 0.0 MB. */
export function formatSize(bytes: number, locale: string): string {
  const megabytes = bytes >= 1_000_000;
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: megabytes ? "megabyte" : "kilobyte",
    maximumFractionDigits: megabytes ? 1 : 0,
  }).format(megabytes ? bytes / 1_000_000 : bytes / 1000);
}

/** The translation key for a fixed error code the background sends. Unknown codes read as a generic failure. */
export function errorKey(code: string) {
  switch (code) {
    case "recording-export-busy":
      return "captureExportBusy";
    case "recording-already-active":
    case "proof-already-running":
      return "activeExists";
    case "capture-start-failed":
    case "capture-tab-changed":
      return "captureFailed";
    case "proof-steps-failed":
    case "proof-recording-required":
      return "proofFailed";
    default:
      return "actionFailed";
  }
}

/** Sharing errors are not all permission errors. Keep the suggested fix tied to the cause. */
export function captureErrorKey(code: string) {
  switch (code) {
    case "recording-export-busy":
      return "captureExportBusy";
    case "capture-permission-denied":
    case "capture-cancelled":
      return "permissionDenied";
    case "recording-active":
      return "activeExists";
    case "storage-full":
    case "storage-write-failed":
    case "storage-too-slow":
      return "storageFailed";
    case "capture-format-unavailable":
    case "capture-not-supported":
      return "captureFormatFailed";
    case "capture-panel-failed":
      return "panelOpenFailed";
    case "capture-library-failed":
      return "libraryOpenFailed";
    default:
      return "screenCaptureFailed";
  }
}

/** The translation key that explains why a recording ended early. The codes are fixed strings. */
export function partialKey(error: string | null) {
  switch (error) {
    case "storage-full":
    case "storage-write-failed":
    case "storage-too-slow":
      return "storageFailed";
    case "capture-track-ended":
      return "captureEnded";
    case "recording-interrupted":
      return "interruptedHelp";
    default:
      return "partialHelp";
  }
}
