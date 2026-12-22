import {
  NarrationExportRequestSchema,
  NarrationExportStatusSchema,
  type NarrationExportRequest,
  type NarrationExportStatus,
} from "../../shared/narration.ts";
import {
  listRecordings,
  recordingBlob,
  getRecording,
  listJournal,
  recordingRun,
} from "../recording/store.ts";
import { exportNarratedVideo } from "./export.ts";
import { planCopy, exportPlanCopy } from "./plan-copy.ts";
import { latestExportFile } from "./files.ts";
import { readClip, readProject } from "./store.ts";

export function narrationError(error: unknown): string {
  return error instanceof Error && /^narration-[a-z-]+$/.test(error.message)
    ? error.message
    : "narration-export-failed";
}

/** Lives in the existing offscreen page. No media bytes or file handles cross runtime IPC. */
export function createNarrationExporter(options: {
  isCapturing: () => boolean;
  notify: () => void;
  readStatus: () => Promise<NarrationExportStatus | null>;
  writeStatus: (status: NarrationExportStatus) => Promise<void>;
}) {
  let initialization: Promise<void> | undefined;
  let status: NarrationExportStatus | null = null;
  let active: { id: string; controller: AbortController } | null = null;
  let starting = false;
  let writes = Promise.resolve();

  async function publish(next: NarrationExportStatus): Promise<void> {
    const parsed = NarrationExportStatusSchema.parse(next);
    await options.writeStatus(parsed);
    status = parsed;
    options.notify();
  }
  async function completedCopy(
    previous: NarrationExportStatus,
  ): Promise<NarrationExportStatus | null> {
    const latest = await (previous.plan ? planCopy : latestExportFile)(previous.recordingId).catch(
      (error: unknown) => {
        if (error instanceof DOMException && error.name === "NotFoundError") return null;
        throw error;
      },
    );
    if (!latest || latest.name === previous.baselineName || latest.revision !== previous.revision)
      return null;
    return {
      ...previous,
      state: "complete",
      progress: 1,
      error: null,
      result: {
        name: latest.name,
        bytes: latest.file.size,
        mimeType: latest.name.endsWith(".mp4") ? "video/mp4" : "video/webm",
      },
      updatedAt: Date.now(),
    };
  }
  async function initialize(): Promise<void> {
    initialization ??= (async () => {
      const saved = await options.readStatus();
      if (saved === null) return;
      status = NarrationExportStatusSchema.parse(saved);
      if (status.state === "running") {
        const recovered = await completedCopy(status);
        await publish(
          recovered ?? {
            ...status,
            state: "interrupted",
            error: "narration-export-interrupted",
            updatedAt: Date.now(),
          },
        );
      }
    })().catch((error: unknown) => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  }

  async function render(
    snapshot: NarrationExportStatus,
    signal: AbortSignal,
    onProgress: (fraction: number) => void,
  ) {
    if (snapshot.plan) {
      const id = snapshot.recordingId;
      const [recording, run, entries] = await Promise.all([
        getRecording(id),
        recordingRun(id),
        listJournal(id),
      ]);
      if (
        !recording ||
        recording.status === "recording" ||
        !recording.bytes ||
        run?.recordingId !== id ||
        !run.captions.length
      )
        throw new Error("narration-no-content");
      return exportPlanCopy(recording, entries, run.captions, signal, onProgress);
    }
    const project = await readProject(snapshot.recordingId);
    if (project?.revision !== snapshot.revision) throw new Error("narration-changed");
    const video = await recordingBlob(snapshot.recordingId);
    const clips = new Map<string, Blob>();
    for (const line of project.lines) {
      signal.throwIfAborted();
      if (line.audio) clips.set(line.audio.id, await readClip(line.audio.id));
    }
    return exportNarratedVideo({ video, project, clips, signal, onProgress });
  }

  async function run(snapshot: NarrationExportStatus, controller: AbortController): Promise<void> {
    try {
      let lastProgressAt = 0;
      const onProgress = (fraction: number) => {
        if (controller.signal.aborted || Date.now() - lastProgressAt < 200) return;
        lastProgressAt = Date.now();
        // Media writing is not publication. Reserve 100% for read-back and the ready marker.
        const progress = Math.min(0.99, Math.max(0, fraction * 0.99));
        writes = writes
          .then(() => publish({ ...snapshot, progress, updatedAt: Date.now() }))
          .catch(() => undefined);
      };
      const result = await render(snapshot, controller.signal, onProgress);
      await writes;
      await publish({
        ...snapshot,
        state: "complete",
        progress: 1,
        result: { name: result.name, bytes: result.file.size, mimeType: result.mimeType },
        updatedAt: Date.now(),
      });
    } catch (error) {
      await writes;
      // A marker is the commit point, including a Stop or owner loss just after it was closed.
      const completed = await completedCopy(snapshot).catch(() => null);
      await publish(
        completed ?? {
          ...snapshot,
          progress: Math.min(status?.progress ?? 0, 0.99),
          state: controller.signal.aborted ? "cancelled" : "failed",
          error: controller.signal.aborted ? "narration-export-cancelled" : narrationError(error),
          updatedAt: Date.now(),
        },
      ).catch(() => undefined);
    } finally {
      if (active?.id === snapshot.id) active = null;
      options.notify();
    }
  }

  async function handle(raw: NarrationExportRequest): Promise<NarrationExportStatus | null> {
    const message = NarrationExportRequestSchema.parse(raw);
    await initialize();
    if (message.type === "status") {
      if (
        !active &&
        !starting &&
        status?.state !== "running" &&
        (await options.readStatus()) === null
      )
        status = null;
      if (!active && !starting && status?.state === "running") {
        const recovered = await completedCopy(status);
        await publish(
          recovered ?? {
            ...status,
            state: "interrupted",
            error: "narration-export-interrupted",
            updatedAt: Date.now(),
          },
        );
      }
      return status;
    }
    if (message.type === "stop") {
      if (active?.id === message.id) active.controller.abort();
      else if (status?.id !== message.id) throw new Error("narration-export-changed");
      return status;
    }
    if (
      message.type === "plan" &&
      status?.plan &&
      status.recordingId === message.recordingId &&
      status.state === "running" &&
      active?.id === status.id
    )
      return status;
    // ponytail: one export per installation. Add a bounded queue only if real usage needs parallel copies.
    if (starting || active) throw new Error("narration-export-busy");
    starting = true;
    try {
      if (
        options.isCapturing() ||
        (await listRecordings()).some((recording) => recording.status === "recording")
      )
        throw new Error("narration-capture-busy");
      const plan = message.type === "plan";
      if (!plan && (await readProject(message.recordingId))?.revision !== message.revision)
        throw new Error("narration-changed");
      const previous = await (plan ? planCopy : latestExportFile)(message.recordingId).catch(
        (error: unknown) => {
          if (error instanceof DOMException && error.name === "NotFoundError") return null;
          throw error;
        },
      );
      const snapshot: NarrationExportStatus = {
        id: crypto.randomUUID(),
        recordingId: message.recordingId,
        revision: plan ? 0 : message.revision,
        ...(plan ? { plan: true as const } : {}),
        state: "running",
        progress: 0,
        error: null,
        baselineName: previous?.name ?? null,
        result: null,
        updatedAt: Date.now(),
      };
      if (plan && previous) {
        return {
          ...snapshot,
          state: "complete",
          progress: 1,
          result: {
            name: previous.name,
            bytes: previous.file.size,
            mimeType: previous.name.endsWith(".mp4") ? "video/mp4" : "video/webm",
          },
        };
      }
      await publish(snapshot);
      const controller = new AbortController();
      active = { id: snapshot.id, controller };
      void run(snapshot, controller);
      return snapshot;
    } finally {
      starting = false;
    }
  }
  return { handle, busy: () => starting || active !== null };
}
