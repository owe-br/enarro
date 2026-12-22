/// <reference lib="dom.asynciterable" />
import { z } from "zod";
import { NarrationProjectSchema } from "../../shared/narration.ts";

// Generated copies only. The source recording remains in IndexedDB.
const FOLDER = "narrated";
// Editor revisions are numeric. Only the plan renderer can publish a copy for MCP.
const NAME = /^([0-9a-f-]{36})\.(\d+|plan)\.([0-9a-f-]{36})\.(mp4|webm)$/;
const CompletionSchema = z
  .object({
    bytes: z.number().int().positive(),
    completedAt: z.number().nonnegative(),
    // Markers written before automatic holds have the original timing.
    durationMs: z.number().positive().optional(),
  })
  .strict();

export interface ExportFile {
  name: string;
  revision: number;
  file: File;
  durationMs?: number | undefined;
}

async function folder(create = true): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create });
}

function parseName(name: string) {
  const match = NAME.exec(name);
  if (!match) throw new Error("narration-export-name");
  const recordingId = NarrationProjectSchema.shape.recordingId.parse(match[1]);
  const revision =
    match[2] === "plan" ? 0 : NarrationProjectSchema.shape.revision.parse(Number(match[2]));
  z.uuid().parse(match[3]);
  return { recordingId, revision };
}

/** Serialize export publication and deletion across extension pages, not just within one panel. */
export async function withExportLock<T>(
  recordingId: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  // Environments without OPFS cannot have generated files to coordinate.
  if (
    typeof navigator === "undefined" ||
    !("storage" in navigator) ||
    !("getDirectory" in navigator.storage) ||
    !("locks" in navigator)
  )
    return operation();
  return navigator.locks.request(`narrated:${recordingId}`, signal ? { signal } : {}, operation);
}

export function exportName(
  recordingId: string,
  revision: number | "plan",
  container: "mp4" | "webm",
): string {
  NarrationProjectSchema.shape.recordingId.parse(recordingId);
  if (revision !== "plan") NarrationProjectSchema.shape.revision.parse(revision);
  // A retry never opens the previous completed copy for writing, even at the same revision.
  return `${recordingId}.${revision}.${crypto.randomUUID()}.${container}`;
}

export async function createExportFile(name: string): Promise<FileSystemWritableFileStream> {
  parseName(name);
  return (await (await folder()).getFileHandle(name, { create: true })).createWritable();
}

export async function readExportFile(name: string): Promise<ExportFile> {
  const { revision } = parseName(name);
  const file = await (await (await folder()).getFileHandle(name)).getFile();
  return { name, revision, file };
}

async function readVerifiedExport(
  directory: FileSystemDirectoryHandle,
  name: string,
): Promise<ExportFile & { completedAt: number }> {
  const { revision } = parseName(name);
  const marker = await (await directory.getFileHandle(`${name}.ready`)).getFile();
  if (marker.size > 1024) throw new Error("narration-export-missing");
  let raw: unknown;
  try {
    raw = JSON.parse(await marker.text());
  } catch {
    throw new Error("narration-export-missing");
  }
  const metadata = CompletionSchema.safeParse(raw);
  if (!metadata.success) throw new Error("narration-export-missing");
  const file = await (await directory.getFileHandle(name)).getFile();
  if (file.size !== metadata.data.bytes) throw new Error("narration-export-missing");
  return {
    name,
    revision,
    file,
    completedAt: metadata.data.completedAt,
    durationMs: metadata.data.durationMs,
  };
}

/** Verifies the completion marker and byte size under the recording's export lock. */
export async function readReadyExportFile(name: string, signal?: AbortSignal): Promise<ExportFile> {
  const { recordingId } = parseName(name);
  return withExportLock(
    recordingId,
    async () => {
      try {
        return await readVerifiedExport(await folder(false), name);
      } catch (error) {
        if (error instanceof DOMException && error.name === "NotFoundError")
          throw new Error("narration-export-missing");
        throw error;
      }
    },
    signal,
  );
}

/** Called only after muxing and read-back checks succeed. No marker means not ready. */
export async function completeExportFile(
  name: string,
  durationMs: number,
  signal?: AbortSignal,
): Promise<ExportFile> {
  signal?.throwIfAborted();
  const exported = await readExportFile(name);
  const directory = await folder();
  const metadata = CompletionSchema.parse({
    bytes: exported.file.size,
    completedAt: Date.now(),
    durationMs,
  });
  const marker = await (
    await directory.getFileHandle(`${name}.ready`, { create: true })
  ).createWritable();
  try {
    await marker.write(JSON.stringify(metadata));
    signal?.throwIfAborted();
    // Closing the marker is the commit point. A later Stop cannot turn a completed copy into a failure.
    await marker.close();
  } catch (error) {
    await marker.abort().catch(() => undefined);
    throw error;
  }
  return { ...exported, durationMs };
}

export async function latestExportFile(
  recordingId: string,
  source: "editor" | "plan" = "editor",
): Promise<ExportFile | null> {
  NarrationProjectSchema.shape.recordingId.parse(recordingId);
  const directory = await folder();
  let latest: (ExportFile & { completedAt: number }) | null = null;
  for await (const [markerName, handle] of directory.entries()) {
    if (
      !markerName.startsWith(`${recordingId}.`) ||
      markerName.startsWith(`${recordingId}.plan.`) !== (source === "plan") ||
      !markerName.endsWith(".ready") ||
      handle.kind !== "file"
    )
      continue;
    const name = markerName.slice(0, -6);
    if (!NAME.test(name)) continue;
    try {
      const verified = await readVerifiedExport(directory, name);
      if (
        !latest ||
        verified.revision > latest.revision ||
        (verified.revision === latest.revision && verified.completedAt > latest.completedAt)
      ) {
        latest = verified;
      }
    } catch (error) {
      // A removed copy or damaged marker cannot become a completed export.
      if (
        (error instanceof Error && error.message === "narration-export-missing") ||
        (error instanceof DOMException && error.name === "NotFoundError")
      )
        continue;
      throw error;
    }
  }
  return latest;
}

export async function discardExportFile(name: string): Promise<void> {
  parseName(name);
  const directory = await folder();
  for (const entry of [`${name}.ready`, name]) {
    await directory.removeEntry(entry).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    });
  }
}

/** Explicit cleanup only. Successful exports do not silently evict older copies. */
export async function removeExportFiles(
  recordingId: string,
  keep: string | null = null,
  source: "all" | "editor" = "all",
): Promise<void> {
  NarrationProjectSchema.shape.recordingId.parse(recordingId);
  // No OPFS support means this environment could not have made generated copies.
  if (
    typeof navigator === "undefined" ||
    !("storage" in navigator) ||
    !("getDirectory" in navigator.storage)
  )
    return;
  let directory: FileSystemDirectoryHandle;
  try {
    directory = await folder(false);
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return;
    throw error;
  }
  const names: string[] = [];
  for await (const name of directory.keys()) {
    if (source === "editor" && name.startsWith(`${recordingId}.plan.`)) continue;
    if (name.startsWith(`${recordingId}.`) && name !== keep && name !== `${keep}.ready`)
      names.push(name);
  }
  for (const name of names) {
    await directory.removeEntry(name).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    });
  }
}
