import type { JournalEntry, Recording } from "../../shared/protocol.ts";
import { recordingBlob } from "../recording/store.ts";
import { latestExportFile, type ExportFile } from "./files.ts";

// OPFS can return a File without a type. The writer chose the suffix from the measured
// source container and verified the copy's container before publishing its marker.
function typedCopy(copy: ExportFile): ExportFile & { mimeType: string } {
  const mimeType = copy.name.endsWith(".mp4") ? "video/mp4" : "video/webm";
  const file =
    copy.file.type === mimeType
      ? copy.file
      : new File([copy.file], copy.name, { type: mimeType, lastModified: copy.file.lastModified });
  return { ...copy, file, mimeType };
}

/** Never substitute a later user edit, voice track or unfinished file for the plan's copy. */
export async function planCopy(id: string): Promise<ExportFile | null> {
  const copy = await latestExportFile(id, "plan");
  return copy && typedCopy(copy);
}

export async function exportPlanCopy(
  recording: Recording,
  entries: readonly JournalEntry[],
  captions: readonly string[],
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<ExportFile & { mimeType: string }> {
  signal.throwIfAborted();
  const { exportNarratedVideo } = await import("./export.ts");
  const copy = await exportNarratedVideo({
    video: await recordingBlob(recording.id),
    recordingId: recording.id,
    project: null,
    entries,
    captions,
    signal,
    onProgress,
  });
  return typedCopy(copy);
}
