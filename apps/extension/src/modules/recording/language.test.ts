import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Language } from "@enarro/shared";
import { RunSchema, type AgentRun } from "../../shared/agent.ts";
import {
  DisplayContextSchema,
  OffscreenRequestSchema,
  RecordingSchema,
  type Recording,
} from "../../shared/protocol.ts";
import type * as Store from "./store.ts";

let store: typeof Store;
function recording(language?: Language): Recording {
  return {
    id: crypto.randomUUID(),
    title: "Keep this video",
    source: "tab",
    owner: "offscreen",
    tabId: 1,
    status: "complete",
    startedAt: 1,
    updatedAt: 2,
    endedAt: 2,
    durationMs: 5000,
    bytes: 0,
    chunks: 0,
    mimeType: "video/webm",
    width: 800,
    height: 600,
    error: null,
    ...(language ? { language } : {}),
  };
}
function run(recordingId: string, language: Language): AgentRun {
  return RunSchema.parse({
    id: crypto.randomUUID(),
    recordingId,
    tabId: 1,
    draft: {
      goal: "Show settings",
      instructions: "",
      allowedOrigins: ["https://example.com"],
      language,
    },
    plan: ["Open settings"],
    status: "complete",
    source: "tab",
    startedAt: 1,
    updatedAt: 2,
    turns: 1,
    inputTokens: 1,
    outputTokens: 1,
    usageUnknown: false,
    pending: null,
    message: "",
    error: null,
  });
}
async function legacyRun(value: AgentRun): Promise<void> {
  await store.transaction(["runs"], "readwrite", async (tx) => {
    await store.result(tx.objectStore("runs").add(value));
  });
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  store = await import("./store.ts");
});
afterEach(() => vi.unstubAllGlobals());

describe("saved recording language", () => {
  it("preserves missing legacy language without inventing a default and validates new capture contexts", () => {
    const old = recording();
    expect(RecordingSchema.parse(old)).toEqual(old);
    expect(RecordingSchema.safeParse({ ...old, language: "fr" }).success).toBe(false);
    expect(DisplayContextSchema.nullable().parse(null)).toBeNull();
    expect(DisplayContextSchema.parse({ language: "pt-BR" })).toEqual({ language: "pt-BR" });
    expect(DisplayContextSchema.safeParse({ language: "en", agent: true }).success).toBe(false);
    const capture = {
      target: "offscreen",
      type: "capture",
      streamId: "local-stream",
      id: old.id,
      title: old.title,
      tabId: 1,
      width: 1280,
      height: 720,
    };
    expect(OffscreenRequestSchema.safeParse(capture).success).toBe(false);
    expect(OffscreenRequestSchema.parse({ ...capture, language: "es" })).toMatchObject({
      language: "es",
    });
  });

  it("recovers a legacy run's language once without changing raw journal evidence", async () => {
    const old = recording();
    await store.createRecording(old);
    await legacyRun(run(old.id, "pt-BR"));
    await store.appendJournal({
      id: crypto.randomUUID(),
      recordingId: old.id,
      atMs: 10,
      durationMs: 2,
      kind: "click",
      label: 'Click "Save test note"',
      outcome: "ok",
      url: "https://example.com/",
      error: null,
    });
    const before = JSON.stringify(await store.listJournal(old.id));
    expect(await store.recordingLanguage(old.id)).toBe("pt-BR");
    expect(await store.getRecording(old.id)).toEqual({ ...old, language: "pt-BR" });
    vi.resetModules();
    const reloaded = await import("./store.ts");
    expect(await reloaded.recordingLanguage(old.id)).toBe("pt-BR");
    expect(JSON.stringify(await reloaded.listJournal(old.id))).toBe(before);
    await expect(reloaded.recordingLanguage(old.id, "es")).rejects.toThrow(
      "recording-language-mismatch",
    );
  });

  it("leaves an unknown manual recording untouched until one explicit choice is saved", async () => {
    const old = recording();
    await store.createRecording(old);
    expect(await store.recordingLanguage(old.id)).toBeNull();
    expect(await store.getRecording(old.id)).toEqual(old);
    expect(await store.recordingLanguage(old.id, "es")).toBe("es");
    expect(await store.recordingLanguage(old.id)).toBe("es");
    await expect(store.recordingLanguage(old.id, "en")).rejects.toThrow(
      "recording-language-mismatch",
    );
    expect(await store.getRecording(old.id)).toEqual({ ...old, language: "es" });
  });

  it("serializes competing recording-level choices", async () => {
    const old = recording();
    await store.createRecording(old);
    const choices = await Promise.allSettled([
      store.recordingLanguage(old.id, "pt-BR"),
      store.recordingLanguage(old.id, "es"),
    ]);
    expect(choices.filter((choice) => choice.status === "fulfilled")).toHaveLength(1);
    expect(choices.filter((choice) => choice.status === "rejected")).toHaveLength(1);
    expect((await store.getRecording(old.id))?.language).toBe("pt-BR");
  });

  it("rejects recording/run conflicts without retagging either source", async () => {
    const saved = recording("es");
    await store.createRecording(saved);
    const conflicting = run(saved.id, "pt-BR");
    await expect(store.saveAgentRun(conflicting)).rejects.toThrow("recording-language-mismatch");
    expect(await store.recordingRun(saved.id)).toBeNull();
    await legacyRun(conflicting);
    await expect(store.recordingLanguage(saved.id)).rejects.toThrow("recording-language-mismatch");
    expect(await store.getRecording(saved.id)).toEqual(saved);
    expect(await store.recordingRun(saved.id)).toEqual(conflicting);
  });

  it("rejects conflicting legacy runs and cannot overwrite an old run's language", async () => {
    const old = recording();
    await store.createRecording(old);
    const first = run(old.id, "pt-BR");
    await legacyRun(first);
    await expect(
      store.saveAgentRun({ ...first, draft: { ...first.draft, language: "es" } }),
    ).rejects.toThrow("recording-language-mismatch");
    expect(await store.getRecording(old.id)).toEqual(old);
    expect(await store.recordingRun(old.id)).toEqual(first);
    await legacyRun(run(old.id, "es"));
    await expect(store.recordingLanguage(old.id)).rejects.toThrow("recording-language-mismatch");
    expect((await store.getRecording(old.id))?.language).toBeUndefined();
  });

  it("uses an already saved project choice and refuses to retag its generated audio", async () => {
    const old = recording();
    await store.createRecording(old);
    const project = {
      recordingId: old.id,
      revision: 0,
      language: "pt-BR",
      voice: "Kore",
      captions: true,
      lines: [
        {
          id: crypto.randomUUID(),
          text: "Abra o site.",
          startMs: 0,
          captionMs: null,
          audio: {
            id: crypto.randomUUID(),
            origin: "generated",
            durationMs: 1000,
            bytes: 3,
            spokenText: "Abra o site.",
          },
          journalId: null,
        },
      ],
      updatedAt: 1,
    };
    await store.transaction(["narration"], "readwrite", async (tx) => {
      await store.result(tx.objectStore("narration").add(project));
    });
    await expect(store.recordingLanguage(old.id, "es")).rejects.toThrow(
      "recording-language-mismatch",
    );
    expect((await store.getRecording(old.id))?.language).toBeUndefined();
    expect(await store.recordingLanguage(old.id)).toBe("pt-BR");
    const narration = await import("../narration/store.ts");
    expect(await narration.readProject(old.id)).toEqual(project);
  });
});
