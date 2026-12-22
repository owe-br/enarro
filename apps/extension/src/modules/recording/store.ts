import { z } from "zod";
import { RECENT_TITLES_MAX, type Language } from "@enarro/shared";
import { NarrationProjectSchema } from "../../shared/narration.ts";
import { removeExportFiles, withExportLock } from "../narration/files.ts";
import { isRunActive, RunSchema, type AgentRun } from "../../shared/agent.ts";
import {
  JournalEntrySchema,
  RecordingSchema,
  type JournalEntry,
  type Recording,
} from "../../shared/protocol";

const ChunkSchema = z.object({
  recordingId: RecordingSchema.shape.id,
  sequence: z.number().int().nonnegative(),
  blob: z.instanceof(Blob),
});
const FinishSchema = z.object({
  status: z.enum(["complete", "partial"]),
  durationMs: RecordingSchema.shape.durationMs,
  error: RecordingSchema.shape.error,
});

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("enarro-recordings", 3);
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (event.oldVersion < 1) {
        db.createObjectStore("recordings", { keyPath: "id" }).createIndex("status", "status");
        db.createObjectStore("chunks", { keyPath: ["recordingId", "sequence"] });
        db.createObjectStore("journal", { keyPath: "id" }).createIndex(
          "recordingId",
          "recordingId",
        );
      }
      if (event.oldVersion < 2) {
        db.createObjectStore("runs", { keyPath: "id" }).createIndex("recordingId", "recordingId");
      }
      if (event.oldVersion < 3) {
        db.createObjectStore("narration", { keyPath: "recordingId" });
        db.createObjectStore("narrationClips", { keyPath: "id" }).createIndex(
          "recordingId",
          "recordingId",
        );
      }
    };
    request.onerror = () => {
      database = undefined;
      reject(request.error ?? new Error("storage-unavailable"));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      resolve(db);
    };
  });
  return database;
}

export function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("storage-request-failed"));
  });
}

export async function transaction<T>(
  stores: string[],
  mode: IDBTransactionMode,
  operation: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const db = await openDatabase();
  const tx = db.transaction(stores, mode);
  const finished = new Promise<Error | null>((resolve) => {
    tx.oncomplete = () => resolve(null);
    tx.onabort = () => resolve(tx.error ?? new Error("storage-aborted"));
  });
  try {
    const value = await operation(tx);
    const error = await finished;
    if (error) throw error;
    return value;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // The transaction may already have aborted or completed.
    }
    await finished;
    throw error;
  }
}

function chunkRange(id: string): IDBKeyRange {
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
}

async function readRecording(store: IDBObjectStore, id: string): Promise<Recording | undefined> {
  const value: unknown = await result(store.get(id));
  return value === undefined ? undefined : RecordingSchema.parse(value);
}

function requireRecording(recording: Recording | undefined): Recording {
  if (!recording) throw new Error("recording-not-found");
  return recording;
}

export async function listRecordings(): Promise<Recording[]> {
  return transaction(["recordings"], "readonly", async (tx) => {
    const values: unknown = await result(tx.objectStore("recordings").getAll());
    return RecordingSchema.array()
      .parse(values)
      .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  });
}

export async function getRecording(id: string): Promise<Recording | undefined> {
  RecordingSchema.shape.id.parse(id);
  return transaction(["recordings"], "readonly", (tx) =>
    readRecording(tx.objectStore("recordings"), id),
  );
}

export const RECORDING_LANGUAGE_STORES = ["recordings", "runs", "narration"];

/** Share the caller's transaction so language, run and narration saves cannot race. */
export async function selectRecordingLanguage(
  tx: IDBTransaction,
  id: string,
  choice?: Language,
): Promise<Language | null> {
  RecordingSchema.shape.id.parse(id);
  const explicit = RecordingSchema.shape.language.parse(choice);
  const recordings = tx.objectStore("recordings");
  const recording = requireRecording(await readRecording(recordings, id));
  const rawRuns: unknown = await result(tx.objectStore("runs").index("recordingId").getAll(id));
  const runs = RunSchema.array().parse(rawRuns);
  const rawProject: unknown = await result(tx.objectStore("narration").get(id));
  const project = rawProject === undefined ? null : NarrationProjectSchema.parse(rawProject);
  const language = recording.language ?? runs[0]?.draft.language ?? project?.language ?? explicit;
  if (language === undefined) return null;
  if (
    (explicit !== undefined && explicit !== language) ||
    (project !== null && project.language !== language) ||
    runs.some((run) => run.draft.language !== language)
  )
    throw new Error("recording-language-mismatch");
  if (recording.language === undefined) await result(recordings.put({ ...recording, language }));
  return language;
}

/** Recover known language, or save one explicit recording-level choice. Never use a UI default. */
export async function recordingLanguage(id: string, choice?: Language): Promise<Language | null> {
  return transaction(RECORDING_LANGUAGE_STORES, "readwrite", (tx) =>
    selectRecordingLanguage(tx, id, choice),
  );
}

export async function createRecording(recording: Recording): Promise<void> {
  const parsed = RecordingSchema.parse(recording);
  await transaction(["recordings"], "readwrite", async (tx) => {
    const store = tx.objectStore("recordings");
    if (parsed.status === "recording") {
      const active: unknown = await result(store.index("status").get("recording"));
      if (active !== undefined) {
        RecordingSchema.parse(active);
        throw new Error("recording-active");
      }
    }
    await result(store.add(parsed));
  });
}

export async function appendChunk(id: string, blob: Blob, durationMs: number): Promise<void> {
  RecordingSchema.shape.id.parse(id);
  RecordingSchema.shape.durationMs.parse(durationMs);
  if (!(blob instanceof Blob) || blob.size === 0) throw new Error("recording-empty-chunk");
  await transaction(["recordings", "chunks"], "readwrite", async (tx) => {
    const store = tx.objectStore("recordings");
    const recording = requireRecording(await readRecording(store, id));
    if (recording.status !== "recording") throw new Error("recording-finalized");
    await result(
      tx.objectStore("chunks").add({ recordingId: id, sequence: recording.chunks, blob }),
    );
    await result(
      store.put(
        RecordingSchema.parse({
          ...recording,
          updatedAt: Date.now(),
          durationMs: Math.max(recording.durationMs, durationMs),
          bytes: recording.bytes + blob.size,
          chunks: recording.chunks + 1,
        }),
      ),
    );
  });
}

export async function finishRecording(
  id: string,
  options: { status: "complete" | "partial"; durationMs: number; error: string | null },
): Promise<Recording> {
  RecordingSchema.shape.id.parse(id);
  const finish = FinishSchema.parse(options);
  return transaction(["recordings", "runs"], "readwrite", async (tx) => {
    const store = tx.objectStore("recordings");
    const recording = requireRecording(await readRecording(store, id));
    if (recording.status !== "recording") return recording;
    const hasData = recording.bytes > 0 && recording.chunks > 0;
    const endedAt = Date.now();
    const finalized = RecordingSchema.parse({
      ...recording,
      status:
        finish.status === "complete" && hasData && finish.error === null ? "complete" : "partial",
      updatedAt: endedAt,
      endedAt,
      durationMs: Math.max(recording.durationMs, finish.durationMs),
      error: finish.error ?? (hasData ? null : "recording-empty"),
    });
    await result(store.put(finalized));
    const runs = tx.objectStore("runs");
    const rawRuns: unknown = await result(runs.index("recordingId").getAll(id));
    for (const run of RunSchema.array().parse(rawRuns)) {
      if (!isRunActive(run)) continue;
      await result(
        runs.put(
          RunSchema.parse({
            ...run,
            status: "failed",
            updatedAt: endedAt,
            pending: null,
            message: "",
            error:
              finish.error === "recording-interrupted"
                ? "agent-interrupted"
                : "agent-recording-ended",
          }),
        ),
      );
    }
    return finalized;
  });
}

export async function recordingBlob(id: string): Promise<Blob> {
  RecordingSchema.shape.id.parse(id);
  const { recording, chunks } = await transaction(
    ["recordings", "chunks"],
    "readonly",
    async (tx) => {
      const recording = requireRecording(await readRecording(tx.objectStore("recordings"), id));
      const values: unknown = await result(tx.objectStore("chunks").getAll(chunkRange(id)));
      const chunks = ChunkSchema.array().parse(values);
      if (
        chunks.length !== recording.chunks ||
        chunks.some((chunk, index) => chunk.sequence !== index || chunk.recordingId !== id) ||
        chunks.reduce((bytes, chunk) => bytes + chunk.blob.size, 0) !== recording.bytes
      ) {
        throw new Error("recording-data-mismatch");
      }
      return { recording, chunks };
    },
  );
  // Blob parts keep the stored media as blobs, without decoding bytes into JS memory.
  return new Blob(
    chunks.map((chunk) => chunk.blob),
    { type: recording.mimeType },
  );
}

export async function deleteRecording(id: string): Promise<void> {
  RecordingSchema.shape.id.parse(id);
  await withExportLock(id, async () => {
    if ((await getRecording(id))?.status === "recording") throw new Error("recording-active");
    // Keep the row available for retry if generated-copy cleanup fails. Never touch source chunks here.
    await removeExportFiles(id);
    const stores = ["recordings", "chunks", "journal", "runs", "narration", "narrationClips"];
    await transaction(stores, "readwrite", async (tx) => {
      const recordings = tx.objectStore("recordings");
      const recording = await readRecording(recordings, id);
      if (recording?.status === "recording") throw new Error("recording-active");
      const journal = tx.objectStore("journal");
      const keys = await result(journal.index("recordingId").getAllKeys(id));
      const runs = tx.objectStore("runs");
      const runKeys = await result(runs.index("recordingId").getAllKeys(id));
      const clips = tx.objectStore("narrationClips");
      const clipKeys = await result(clips.index("recordingId").getAllKeys(id));
      await Promise.all([
        result(recordings.delete(id)),
        result(tx.objectStore("chunks").delete(chunkRange(id))),
        result(tx.objectStore("narration").delete(id)),
        ...keys.map((key) => result(journal.delete(key))),
        ...runKeys.map((key) => result(runs.delete(key))),
        ...clipKeys.map((key) => result(clips.delete(key))),
      ]);
    });
  });
}

function journalUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin + url.pathname : "";
  } catch {
    return "";
  }
}

export async function appendJournal(entry: JournalEntry): Promise<void> {
  const parsed = JournalEntrySchema.parse(entry);
  const safe = JournalEntrySchema.parse({
    ...parsed,
    url: journalUrl(parsed.url),
    // A password field's name stays off the log; the step's label comes from its kind.
    ...(parsed.kind === "credential"
      ? { label: "", error: parsed.error === null ? null : "credential-step-failed" }
      : {}),
  });
  await transaction(["recordings", "journal"], "readwrite", async (tx) => {
    requireRecording(await readRecording(tx.objectStore("recordings"), safe.recordingId));
    await result(tx.objectStore("journal").add(safe));
  });
}

export async function listJournal(id: string): Promise<JournalEntry[]> {
  RecordingSchema.shape.id.parse(id);
  return transaction(["journal"], "readonly", async (tx) => {
    const values: unknown = await result(tx.objectStore("journal").index("recordingId").getAll(id));
    return JournalEntrySchema.array()
      .parse(values)
      .sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id));
  });
}

// Video runs already contain their conversation. For attempts without a video keep only
// what the person reads in History, never page logs, saved instructions or provider data.
const SavedChatSchema = z.object({
  ...RunSchema.pick({
    id: true,
    recordingId: true,
    title: true,
    startedAt: true,
    status: true,
    chat: true,
    setup: true,
    plan: true,
    planStep: true,
    error: true,
    setupCause: true,
  }).shape,
  draft: z.object({
    goal: RunSchema.shape.draft.shape.goal,
    language: RunSchema.shape.draft.shape.language,
  }),
});
export type SavedChat = z.infer<typeof SavedChatSchema>;

export async function listChats(): Promise<SavedChat[]> {
  return transaction(["runs"], "readonly", async (tx) => {
    const values: unknown = await result(tx.objectStore("runs").getAll());
    return SavedChatSchema.array()
      .parse(values)
      .filter((run) => !isRunActive(run))
      .sort((a, b) => b.startedAt - a.startedAt);
  });
}

/**
 * The titles of the latest conversations, newest first, so a new plan does not repeat one. A read
 * that fails gives none: a title never stops a plan.
 */
export async function recentTitles(): Promise<string[]> {
  const chats = await listChats().catch(() => []);
  return chats.flatMap((chat) => (chat.title ? [chat.title] : [])).slice(0, RECENT_TITLES_MAX);
}

/** A recording and its conversation are deleted together, only via deleteRecording. */
export async function deleteChat(id: string): Promise<void> {
  RunSchema.shape.id.parse(id);
  await transaction(["runs"], "readwrite", async (tx) => {
    const runs = tx.objectStore("runs");
    const value: unknown = await result(runs.get(id));
    if (value === undefined) return;
    const chat = SavedChatSchema.parse(value);
    if (chat.recordingId !== null || isRunActive(chat)) throw new Error("chat-in-use");
    await result(runs.delete(id));
  });
}

export async function saveAgentRun(run: AgentRun): Promise<void> {
  const parsed = RunSchema.parse(run);
  const { recordingId } = parsed;
  if (recordingId === null) {
    // A failure before planning can still hold the original, unscrubbed draft.
    if (isRunActive(parsed) || !parsed.chat.length) return;
    await transaction(["runs"], "readwrite", async (tx) => {
      await result(tx.objectStore("runs").put(SavedChatSchema.parse(parsed)));
    });
    return;
  }
  await transaction(RECORDING_LANGUAGE_STORES, "readwrite", async (tx) => {
    if (!(await readRecording(tx.objectStore("recordings"), recordingId))) return;
    await selectRecordingLanguage(tx, recordingId, parsed.draft.language);
    await result(tx.objectStore("runs").put(parsed));
  });
}

export async function recordingRun(recordingId: string): Promise<AgentRun | null> {
  RecordingSchema.shape.id.parse(recordingId);
  return transaction(["runs"], "readonly", async (tx) => {
    const raw: unknown = await result(
      tx.objectStore("runs").index("recordingId").getAll(recordingId),
    );
    return (
      RunSchema.array()
        .parse(raw)
        .sort((a, b) => b.startedAt - a.startedAt)[0] ?? null
    );
  });
}

export async function markInterrupted(id: string): Promise<void> {
  const recording = await getRecording(id);
  if (recording?.status !== "recording") return;
  await finishRecording(id, {
    status: "partial",
    durationMs: recording.durationMs,
    error: "recording-interrupted",
  });
}
