import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeObjectStore } from "fake-indexeddb";
import type { NarrationProject } from "../../shared/narration.ts";
import { appendDraftText, EditorDraftSchema } from "./editor.ts";

function project(): NarrationProject {
  return {
    recordingId: crypto.randomUUID(),
    revision: 2,
    language: "es",
    voice: "Kore",
    captions: true,
    updatedAt: 0,
    lines: [
      {
        id: crypto.randomUUID(),
        text: "Texto guardado",
        startMs: 10,
        captionMs: null,
        audio: null,
        journalId: null,
      },
    ],
  };
}
describe("editor draft and explicit conflict recovery", () => {
  it("round trips typed work, its base revision and a retained recovery copy", () => {
    const saved = project();
    const local = {
      ...saved,
      lines: saved.lines.map((line) => ({ ...line, text: "Mis palabras sin guardar" })),
    };
    const draft = { baseRevision: 2, dirty: true, project: local, recovered: saved };
    expect(EditorDraftSchema.parse(JSON.parse(JSON.stringify(draft)))).toEqual(draft);
  });
  it("does not overwrite the saved lines or silently reuse old timing or speech", () => {
    const saved = project();
    const local = {
      ...saved,
      lines: saved.lines.map((line) => ({
        ...line,
        text: "Mis cambios",
        startMs: 500,
        audio: {
          id: crypto.randomUUID(),
          origin: "generated" as const,
          durationMs: 1000,
          bytes: 100,
          spokenText: "Mis cambios",
        },
      })),
    };
    const merged = appendDraftText(saved, local);
    expect(merged.lines[0]).toEqual(saved.lines[0]);
    expect(merged.lines[1]).toMatchObject({ text: "Mis cambios", startMs: null, audio: null });
    expect(merged.lines[1]?.id).not.toBe(local.lines[0]?.id);
    expect(local.lines[0]?.audio).not.toBeNull();
  });
  it("refuses language changes, different recordings, malformed drafts and over-limit appends", () => {
    const saved = project();
    expect(() => appendDraftText(saved, { ...saved, language: "en" })).toThrow("narration-changed");
    expect(() => appendDraftText(saved, project())).toThrow("narration-changed");
    const many = {
      ...saved,
      lines: Array.from({ length: 120 }, () => ({
        ...saved.lines[0],
        id: crypto.randomUUID(),
        text: "Hola",
        startMs: null,
        captionMs: null,
        audio: null,
        journalId: null,
      })),
    };
    expect(() => appendDraftText(many, saved)).toThrow("narration-lines-limit");
    expect(EditorDraftSchema.safeParse({ project: saved, baseRevision: "2" }).success).toBe(false);
  });
});

describe("cancelling a clip before it is saved", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });
  async function source() {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const draft = project();
    await recordings.createRecording({
      id: draft.recordingId,
      title: "Local source",
      source: "tab",
      owner: "offscreen",
      language: "es",
      tabId: null,
      status: "complete",
      startedAt: 1,
      updatedAt: 2,
      endedAt: 2,
      durationMs: 1000,
      bytes: 0,
      chunks: 0,
      mimeType: "video/webm",
      width: 320,
      height: 240,
      error: null,
    });
    const saved = await narration.saveProject(draft, null);
    return { narration, saved };
  }
  it("aborts the whole IDB clip/project transaction if it is cancelled before commit", async () => {
    const { narration, saved } = await source();
    const controller = new AbortController();
    const id = crypto.randomUUID();
    const draft = {
      ...saved,
      lines: saved.lines.map((line) => ({
        ...line,
        audio: {
          id,
          origin: "generated" as const,
          durationMs: 500,
          bytes: 3,
          spokenText: line.text,
          voiceName: "Kore" as const,
        },
      })),
    };
    const write = vi.spyOn(FakeObjectStore.prototype, "put");
    write.mockImplementationOnce(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      expect(this.name).toBe("narration");
      write.mockRestore();
      const request = this.put(value, key);
      controller.abort();
      return request;
    });
    await expect(
      narration.saveProject(
        draft,
        saved.revision,
        { id, blob: new Blob(["wav"]) },
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(await narration.readProject(saved.recordingId)).toEqual(saved);
    await expect(narration.readClip(id)).rejects.toThrow("narration-clip-missing");
  });
  it("rejects an already-cancelled commit without changing the draft", async () => {
    const { narration, saved } = await source();
    const controller = new AbortController();
    controller.abort();
    await expect(
      narration.saveProject(
        { ...saved, captions: false },
        saved.revision,
        undefined,
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(await narration.readProject(saved.recordingId)).toEqual(saved);
  });
});
