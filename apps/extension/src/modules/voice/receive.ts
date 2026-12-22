import { NARRATION_MAX_CLIP_DURATION_MS, type NarrationLine } from "../../shared/narration.ts";
import type { VoiceLocalJob } from "../../shared/voice.ts";
import { clipDurationMs, clipLengthMs } from "../narration/export.ts";
import { sha256Hex } from "../../lib/sha256.ts";
import { readVoiceFile } from "./files.ts";

/** What to do with a reply that is waiting in the private file space. */
export type VoiceReceipt =
  | { kind: "keep"; blob: Blob; durationMs: number }
  | {
      kind: "drop";
      reason: "voice-bad-audio" | "voice-too-long" | "voice-stale" | "voice-lost";
      lengthMs?: number;
    };

interface ReceiveIo {
  read: typeof readVoiceFile;
  measure: (clip: Blob) => Promise<number>;
  length: (clip: Blob) => Promise<number>;
}

const REAL_IO: ReceiveIo = { read: readVoiceFile, measure: clipDurationMs, length: clipLengthMs };

/**
 * On the page, before anything is kept: the line still says what was sent, nothing else took its
 * audio, and the reply reads as one audio track within the import limits. The measured length is
 * the clip's length, never the provider's header. Keeps nothing and deletes nothing itself.
 */
export async function inspectVoiceReply(
  job: VoiceLocalJob,
  line: NarrationLine,
  io: ReceiveIo = REAL_IO,
): Promise<VoiceReceipt> {
  if (
    (await sha256Hex(line.text.trim())) !== job.textHash ||
    (line.audio?.id ?? null) !== job.previousAudioId
  )
    return { kind: "drop", reason: "voice-stale" };
  if (!job.audio) return { kind: "drop", reason: "voice-lost" };
  let blob: Blob;
  try {
    blob = await io.read(job.audio);
  } catch {
    // The file is gone: Chrome cleared it, or it was older than a day.
    return { kind: "drop", reason: "voice-lost" };
  }
  try {
    return { kind: "keep", blob, durationMs: await io.measure(blob) };
  } catch (cause) {
    if (!(cause instanceof Error) || cause.message !== "narration-audio-size")
      return { kind: "drop", reason: "voice-bad-audio" };
    // Too big for the import limits. Say how long it is, unless the size is not about length.
    const lengthMs = await io.length(blob).catch(() => null);
    return lengthMs !== null && lengthMs > NARRATION_MAX_CLIP_DURATION_MS
      ? { kind: "drop", reason: "voice-too-long", lengthMs }
      : { kind: "drop", reason: "voice-bad-audio" };
  }
}
