import type messages from "../i18n/narration/en.json";
import type providers from "../i18n/providers/en.json";
import type { VoiceError } from "../shared/voice.ts";

export function narrationErrorKey(cause: unknown): keyof typeof messages {
  const code = cause instanceof Error ? cause.message : "";
  const keys: Record<string, keyof typeof messages> = {
    "narration-changed": "conflict",
    "narration-audio-size": "audioSize",
    "narration-audio-unreadable": "audioUnreadable",
    "narration-source-unreadable": "measureFailed",
    "narration-source-has-audio": "sourceAudio",
    "narration-captions-unsupported": "captionsUnsupported",
    "narration-burn-unavailable": "burnUnavailable",
    "narration-video-changed": "videoChanged",
    "narration-export-missing": "loadCopiesFailed",
    "narration-export-interrupted": "exportInterrupted",
    "narration-export-cancelled": "exportCancelled",
    "narration-export-busy": "exportBusy",
    "narration-capture-busy": "captureBusy",
    "narration-lines-limit": "linesLimit",
    "narration-empty": "emptyExport",
    "narration-outside-video": "fixLines",
    "narration-unplaced": "fixLines",
    "narration-stale-audio": "fixLines",
  };
  return keys[code] ?? "exportFailed";
}

type Words =
  | { from: "narration"; key: keyof typeof messages; setup?: keyof typeof providers; fix: boolean }
  | { from: "providers"; key: keyof typeof providers; fix: boolean };

/**
 * Where each way a voice can end badly gets its words. A problem the setup also has reads the same
 * in both places, so it comes from the setup strings. The rest are about one line; `setup` is the
 * setup's own wording for the few that differ (a try instead of a line). `fix` marks the ones whose
 * fix is in Settings, Voice: the editor links there, and the setup offers Change.
 */
export const VOICE_PROBLEMS = {
  "voice-not-connected": {
    from: "narration",
    key: "ownNone",
    setup: "voiceNotConnected",
    fix: true,
  },
  "voice-permission": { from: "providers", key: "permissionDenied", fix: false },
  "voice-key-refused": { from: "providers", key: "voiceKeyRefused", fix: true },
  "voice-limit": { from: "providers", key: "voiceLimit", fix: true },
  "voice-model": { from: "providers", key: "voiceModel", fix: true },
  "voice-unknown-voice": { from: "providers", key: "voiceUnknownVoice", fix: true },
  "voice-rejected": { from: "providers", key: "voiceRejected", fix: true },
  "voice-content": { from: "providers", key: "voiceContent", fix: false },
  "voice-secret": { from: "providers", key: "voiceSecret", fix: false },
  "voice-busy": { from: "providers", key: "voiceBusy", fix: false },
  "voice-unavailable": { from: "providers", key: "voiceUnavailable", fix: false },
  "voice-bad-audio": { from: "narration", key: "ownBadAudio", setup: "voiceBadAudio", fix: true },
  "voice-lost": { from: "narration", key: "ownLost", setup: "voiceLost", fix: false },
  "voice-unreachable": { from: "providers", key: "voiceUnreachable", fix: true },
  "voice-stopped": { from: "narration", key: "ownStopped", setup: "voiceStopped", fix: false },
  "voice-changed": { from: "narration", key: "ownChanged", fix: false },
  "voice-switched": { from: "narration", key: "ownSwitched", fix: true },
  "voice-stale": { from: "narration", key: "ownStale", fix: false },
  "voice-too-long": { from: "narration", key: "ownTooLong", fix: false },
} as const satisfies Record<VoiceError, Words>;
