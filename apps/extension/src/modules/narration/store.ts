import {
  NarrationClipSchema,
  NarrationProjectSchema,
  type NarrationProject,
} from "../../shared/narration.ts";
import { RecordingSchema } from "../../shared/protocol.ts";
import {
  RECORDING_LANGUAGE_STORES,
  result,
  selectRecordingLanguage,
  transaction,
} from "../recording/store.ts";

export async function readProject(recordingId: string): Promise<NarrationProject | null> {
  RecordingSchema.shape.id.parse(recordingId);
  return transaction(["narration"], "readonly", async (tx) => {
    const value: unknown = await result(tx.objectStore("narration").get(recordingId));
    return value === undefined ? null : NarrationProjectSchema.parse(value);
  });
}

async function checkLanguage(tx: IDBTransaction, project: NarrationProject): Promise<void> {
  try {
    await selectRecordingLanguage(tx, project.recordingId, project.language);
  } catch (error) {
    if (error instanceof Error && error.message === "recording-language-mismatch")
      throw new Error("narration-language-mismatch");
    throw error;
  }
}

/** A saved choice stays fixed, including for older recordings without a linked run. */
export async function assertProjectLanguage(project: NarrationProject): Promise<void> {
  const parsed = NarrationProjectSchema.parse(project);
  await transaction(RECORDING_LANGUAGE_STORES, "readwrite", async (tx) => {
    const value: unknown = await result(tx.objectStore("narration").get(parsed.recordingId));
    if (value === undefined) throw new Error("narration-project-missing");
    await checkLanguage(tx, parsed);
  });
}

/**
 * Saves the whole project only if nobody saved since `expectedRevision` (null when creating it).
 * A new clip is stored in the same transaction, and clips no line points to any more are removed.
 */
export async function saveProject(
  next: NarrationProject,
  expectedRevision: number | null,
  clip?: { id: string; blob: Blob },
  signal?: AbortSignal,
): Promise<NarrationProject> {
  signal?.throwIfAborted();
  const draft = NarrationProjectSchema.parse(next);
  NarrationProjectSchema.shape.revision.nullable().parse(expectedRevision);
  const stored = clip
    ? NarrationClipSchema.parse({ ...clip, recordingId: draft.recordingId, createdAt: Date.now() })
    : null;
  let cancel = () => {
    /* No transaction exists until the database opens. */
  };
  try {
    return await transaction(
      ["recordings", "runs", "narration", "narrationClips"],
      "readwrite",
      async (tx) => {
        cancel = () => {
          try {
            tx.abort();
          } catch {
            /* The transaction already committed or aborted. */
          }
        };
        signal?.addEventListener("abort", cancel, { once: true });
        signal?.throwIfAborted();
        const recording: unknown = await result(
          tx.objectStore("recordings").get(draft.recordingId),
        );
        if (recording === undefined) throw new Error("recording-not-found");
        if (RecordingSchema.parse(recording).status === "recording")
          throw new Error("recording-active");
        const projects = tx.objectStore("narration");
        const currentValue: unknown = await result(projects.get(draft.recordingId));
        const current =
          currentValue === undefined ? null : NarrationProjectSchema.parse(currentValue);
        if ((current?.revision ?? null) !== expectedRevision) throw new Error("narration-changed");
        await checkLanguage(tx, draft);
        const saved = NarrationProjectSchema.parse({
          ...draft,
          revision: current ? current.revision + 1 : 0,
          updatedAt: Date.now(),
        });
        const clips = tx.objectStore("narrationClips");
        const used = new Set(saved.lines.flatMap((line) => (line.audio ? [line.audio.id] : [])));
        if (stored) {
          if (!used.has(stored.id)) throw new Error("narration-clip-missing");
          // Clip IDs are immutable. Never overwrite another recording's audio.
          if ((await result(clips.getKey(stored.id))) !== undefined)
            throw new Error("narration-clip-exists");
          await result(clips.add(stored));
        }
        for (const line of saved.lines) {
          if (!line.audio) continue;
          const value: unknown = await result(clips.get(line.audio.id));
          if (value === undefined) throw new Error("narration-clip-missing");
          const existing = NarrationClipSchema.parse(value);
          if (
            existing.recordingId !== saved.recordingId ||
            existing.blob.size !== line.audio.bytes
          ) {
            throw new Error("narration-clip-mismatch");
          }
        }
        await result(projects.put(saved));
        const keys = await result(clips.index("recordingId").getAllKeys(draft.recordingId));
        await Promise.all(
          keys
            .filter((key) => typeof key !== "string" || !used.has(key))
            .map((key) => result(clips.delete(key))),
        );
        return saved;
      },
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export async function readClip(id: string): Promise<Blob> {
  NarrationClipSchema.shape.id.parse(id);
  return transaction(["narrationClips"], "readonly", async (tx) => {
    const value: unknown = await result(tx.objectStore("narrationClips").get(id));
    if (value === undefined) throw new Error("narration-clip-missing");
    return NarrationClipSchema.parse(value).blob;
  });
}
