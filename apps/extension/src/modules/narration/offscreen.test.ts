import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  NARRATION_EXPORT_KEY,
  NarrationExportStatusSchema,
  type NarrationProject,
  type NarrationExportStatus,
} from "../../shared/narration.ts";
import type { ExportFile } from "./files.ts";
import type { exportPlanCopy } from "./plan-copy.ts";
import type { exportNarratedVideo } from "./export.ts";
import { createNarrationExporter } from "./offscreen.ts";

const fixture = vi.hoisted(() => ({
  plan: vi.fn<typeof exportPlanCopy>(),
  project: null as NarrationProject | null,
  completed: null as ExportFile | null,
  capturing: false,
  exportVideo: vi.fn<typeof exportNarratedVideo>(),
}));
vi.mock("./store.ts", () => ({
  readProject: () => Promise.resolve(structuredClone(fixture.project)),
  readClip: () => Promise.resolve(new Blob(["audio"])),
}));
vi.mock("../recording/store.ts", () => ({
  getRecording: (id: string) => Promise.resolve({ id, status: "partial", bytes: 10 }),
  recordingRun: (id: string) => Promise.resolve({ recordingId: id, captions: ["Open the page"] }),
  listJournal: () => Promise.resolve([{ planStep: 1 }]),
  listRecordings: () => Promise.resolve(fixture.capturing ? [{ status: "recording" }] : []),
  recordingBlob: () => Promise.resolve(new Blob(["original"])),
}));
vi.mock("./plan-copy.ts", () => ({
  planCopy: () => Promise.resolve(null),
  exportPlanCopy: fixture.plan,
}));
vi.mock("./files.ts", () => ({ latestExportFile: () => Promise.resolve(fixture.completed) }));
vi.mock("./export.ts", () => ({ exportNarratedVideo: fixture.exportVideo }));
let storage: Record<string, unknown>;
let stored: NarrationExportStatus[];
let failStorage: boolean;
const recordingId = "11111111-1111-4111-8111-111111111111";
function controller<T>() {
  let complete: (value: T) => void = () => {
    throw new Error("Missing resolver");
  };
  let reject: (reason: Error) => void = () => {
    throw new Error("Missing reject");
  };
  const promise = new Promise<T>((resolve, fail) => {
    complete = resolve;
    reject = fail;
  });
  return {
    promise,
    complete: (value: T) => complete(value),
    reject: (reason: Error) => reject(reason),
  };
}
function exporter() {
  return createNarrationExporter({
    isCapturing: () => fixture.capturing,
    notify: vi.fn(),
    readStatus: () =>
      Promise.resolve(
        storage[NARRATION_EXPORT_KEY] === undefined
          ? null
          : NarrationExportStatusSchema.parse(storage[NARRATION_EXPORT_KEY]),
      ),
    writeStatus: (status) => {
      if (failStorage) return Promise.reject(new Error("quota"));
      storage[NARRATION_EXPORT_KEY] = structuredClone(status);
      stored.push(status);
      return Promise.resolve();
    },
  });
}
function start() {
  return { target: "narration-export", type: "start", recordingId, revision: 3 } as const;
}
function completeFile(): ExportFile & { mimeType: string; audioPaddingMs: number } {
  return {
    name: `${recordingId}.3.${crypto.randomUUID()}.webm`,
    revision: 3,
    file: new File(["native-copy"], "copy.webm"),
    mimeType: "video/webm",
    audioPaddingMs: 0,
  };
}
beforeEach(() => {
  storage = {};
  stored = [];
  failStorage = false;
  fixture.project = {
    recordingId,
    revision: 3,
    language: "en",
    voice: "Kore",
    captions: false,
    lines: [],
    updatedAt: 0,
  };
  fixture.capturing = false;
  fixture.completed = null;
  fixture.exportVideo.mockReset();
  fixture.exportVideo.mockImplementation(() => Promise.resolve(completeFile()));
});
afterEach(() => vi.unstubAllGlobals());

describe("existing offscreen narration export owner", () => {
  it("renders a partial's captioned copy without using the editor, duplicating work or changing the original", async () => {
    const pending = controller<ReturnType<typeof completeFile>>();
    fixture.plan.mockReturnValue(pending.promise);
    const owner = exporter();
    const request = { target: "narration-export", type: "plan", recordingId } as const;
    const running = await owner.handle(request);
    expect(running).toMatchObject({ state: "running", plan: true });
    expect((await owner.handle(request))?.id).toBe(running?.id);
    const name = `${recordingId}.plan.${crypto.randomUUID()}.webm`;
    pending.complete({ ...completeFile(), name, revision: 0 });
    await vi.waitFor(() => expect(stored.at(-1)?.state).toBe("complete"));
    expect(stored.at(-1)?.result?.name).toBe(name);
    expect(fixture.plan).toHaveBeenCalledTimes(1);
    expect(fixture.plan.mock.calls[0]?.[2]).toEqual(["Open the page"]);
    expect(fixture.exportVideo).not.toHaveBeenCalled();
  });

  it("persists running before reading media and withholds 100% until the completed marker", async () => {
    const pending = controller<ReturnType<typeof completeFile>>();
    fixture.exportVideo.mockImplementation((job) => {
      expect(NarrationExportStatusSchema.parse(storage[NARRATION_EXPORT_KEY]).state).toBe(
        "running",
      );
      job.onProgress(1);
      return pending.promise;
    });
    const owner = exporter();
    const status = await owner.handle(start());
    expect(status?.state).toBe("running");
    await vi.waitFor(() => expect(fixture.exportVideo).toHaveBeenCalledOnce());
    expect(stored.every((value) => value.progress < 1)).toBe(true);
    await expect(owner.handle(start())).rejects.toThrow("narration-export-busy");
    const result = completeFile();
    fixture.completed = result;
    pending.complete(result);
    await vi.waitFor(() => expect(stored.at(-1)?.state).toBe("complete"));
    expect(stored.at(-1)?.progress).toBe(1);
    expect(stored.at(-1)?.result?.name).toBe(result.name);
  });
  it("cancels the active export without deleting an earlier completed copy", async () => {
    const previous = {
      ...completeFile(),
      revision: 2,
      name: `${recordingId}.2.${crypto.randomUUID()}.webm`,
    };
    fixture.completed = previous;
    fixture.exportVideo.mockImplementation(
      (job) =>
        new Promise((_resolve, reject) => {
          job.signal.addEventListener(
            "abort",
            () => reject(new Error("narration-export-cancelled")),
            { once: true },
          );
        }),
    );
    const owner = exporter();
    const running = await owner.handle(start());
    if (!running) throw new Error("Missing status");
    await vi.waitFor(() => expect(fixture.exportVideo).toHaveBeenCalledOnce());
    await owner.handle({ target: "narration-export", type: "stop", id: running.id });
    await vi.waitFor(() => expect(stored.at(-1)?.state).toBe("cancelled"));
    expect(fixture.completed).toEqual(previous);
    expect(stored.at(-1)?.result).toBeNull();
  });
  it("marks interrupted work after owner restart without replay, or recovers an existing ready marker", async () => {
    const old: NarrationExportStatus = {
      id: crypto.randomUUID(),
      recordingId,
      revision: 3,
      state: "running",
      progress: 0.6,
      error: null,
      baselineName: null,
      result: null,
      updatedAt: 0,
    };
    storage[NARRATION_EXPORT_KEY] = old;
    const interrupted = await exporter().handle({ target: "narration-export", type: "status" });
    expect(interrupted?.state).toBe("interrupted");
    expect(fixture.exportVideo).not.toHaveBeenCalled();
    fixture.completed = completeFile();
    storage[NARRATION_EXPORT_KEY] = old;
    const completed = await exporter().handle({ target: "narration-export", type: "status" });
    expect(completed?.state).toBe("complete");
    expect(completed?.result?.name).toBe(fixture.completed.name);
    expect(fixture.exportVideo).not.toHaveBeenCalled();
  });
  it("keeps draft revision snapshots honest and refuses capture or stale revisions", async () => {
    const owner = exporter();
    fixture.capturing = true;
    await expect(owner.handle(start())).rejects.toThrow("narration-capture-busy");
    fixture.capturing = false;
    await expect(owner.handle({ ...start(), revision: 2 })).rejects.toThrow("narration-changed");
    expect(fixture.exportVideo).not.toHaveBeenCalled();
    const pending = controller<ReturnType<typeof completeFile>>();
    fixture.exportVideo.mockImplementation(() => pending.promise);
    await owner.handle(start());
    await vi.waitFor(() => expect(fixture.exportVideo).toHaveBeenCalledOnce());
    if (!fixture.project) throw new Error("Missing project");
    fixture.project.revision = 4;
    const result = completeFile();
    fixture.completed = result;
    pending.complete(result);
    await vi.waitFor(() => expect(stored.at(-1)?.state).toBe("complete"));
    expect(stored.at(-1)?.revision).toBe(3);
  });
  it("fails a quota write before work starts and retains previous copies after a media failure", async () => {
    failStorage = true;
    await expect(exporter().handle(start())).rejects.toThrow("quota");
    expect(fixture.exportVideo).not.toHaveBeenCalled();
    failStorage = false;
    const previous = { ...completeFile(), revision: 2 };
    fixture.completed = previous;
    fixture.exportVideo.mockRejectedValueOnce(new DOMException("Disk full", "QuotaExceededError"));
    await exporter().handle(start());
    await vi.waitFor(() => expect(stored.at(-1)?.state).toBe("failed"));
    expect(fixture.completed).toEqual(previous);
    expect(stored.at(-1)?.progress).toBeLessThan(1);
  });
});
