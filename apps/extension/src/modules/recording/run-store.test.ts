import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { RunSchema } from "../../shared/agent.ts";
import type { Recording } from "../../shared/protocol.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("upgrades the recording database without losing media and deletes the linked run", async () => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const recording: Recording = {
    id: crypto.randomUUID(),
    title: "Keep this video",
    source: "tab",
    owner: "offscreen",
    tabId: 1,
    status: "complete",
    startedAt: 1,
    updatedAt: 100,
    endedAt: 100,
    durationMs: 99,
    bytes: 5,
    chunks: 1,
    mimeType: "video/webm",
    width: 800,
    height: 600,
    error: null,
  };
  await new Promise<void>((resolve, reject) => {
    const request = factory.open("enarro-recordings", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("recordings", { keyPath: "id" }).createIndex("status", "status");
      db.createObjectStore("chunks", { keyPath: ["recordingId", "sequence"] });
      db.createObjectStore("journal", { keyPath: "id" }).createIndex("recordingId", "recordingId");
    };
    request.onerror = () => reject(request.error ?? new Error("test-database-open-failed"));
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(["recordings", "chunks"], "readwrite");
      tx.objectStore("recordings").add(recording);
      tx.objectStore("chunks").add({
        recordingId: recording.id,
        sequence: 0,
        blob: new Blob(["saved"]),
      });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => reject(tx.error ?? new Error("test-database-write-failed"));
    };
  });
  const store = await import("./store.ts");
  expect(await (await store.recordingBlob(recording.id)).text()).toBe("saved");
  const run = RunSchema.parse({
    id: crypto.randomUUID(),
    recordingId: recording.id,
    tabId: 1,
    draft: {
      goal: "Show settings",
      instructions: "",
      allowedOrigins: ["https://example.com"],
      language: "en",
    },
    plan: ["Open settings"],
    status: "stopped",
    source: "tab",
    startedAt: 1,
    updatedAt: 100,
    turns: 1,
    inputTokens: 10,
    outputTokens: 5,
    usageUnknown: false,
    pending: null,
    message: "",
    error: null,
  });
  await store.saveAgentRun(run);
  expect(await store.recordingRun(recording.id)).toEqual(run);
  const attempt = {
    ...run,
    id: crypto.randomUUID(),
    recordingId: null,
    startedAt: 10,
    chat: [{ role: "user" as const, text: "Show settings" }],
    savedInstructions: "Private instructions",
    draft: { ...run.draft, instructions: "Private brief" },
    errorDetail: "Private diagnostic",
  };
  await store.saveAgentRun({ ...attempt, status: "running" });
  await store.saveAgentRun({ ...attempt, chat: [] });
  expect(await store.listChats()).toHaveLength(1);
  await store.saveAgentRun(attempt);
  const chats = await store.listChats();
  expect(chats).toMatchObject([{ id: attempt.id, chat: attempt.chat }, { id: run.id }]);
  expect(JSON.stringify(chats)).not.toContain("Private");
  await expect(store.deleteChat(run.id)).rejects.toThrow("chat-in-use");
  await store.deleteRecording(recording.id);
  expect((await store.listChats()).map(({ id }) => id)).toEqual([attempt.id]);
  await store.deleteChat(attempt.id);
  expect(await store.listChats()).toEqual([]);
  expect(await store.recordingRun(recording.id)).toBeNull();
  expect(await store.getRecording(recording.id)).toBeUndefined();
});

it("marks durable task metadata interrupted when a recording is recovered after browser restart", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const store = await import("./store.ts");
  const id = crypto.randomUUID();
  await store.createRecording({
    id,
    title: "Interrupted task",
    source: "tab",
    owner: "offscreen",
    tabId: 1,
    status: "recording",
    startedAt: 1,
    updatedAt: 1,
    endedAt: null,
    durationMs: 0,
    bytes: 0,
    chunks: 0,
    mimeType: "video/webm",
    width: 800,
    height: 600,
    error: null,
  });
  await store.appendChunk(id, new Blob(["saved"]), 100);
  await store.saveAgentRun(
    RunSchema.parse({
      id,
      recordingId: id,
      tabId: 1,
      draft: {
        goal: "Show settings",
        instructions: "",
        allowedOrigins: ["https://example.com"],
        language: "en",
      },
      plan: ["Open settings"],
      status: "action",
      source: "tab",
      startedAt: 1,
      updatedAt: 100,
      turns: 1,
      inputTokens: 10,
      outputTokens: 5,
      usageUnknown: false,
      pending: {
        id: crypto.randomUUID(),
        action: { kind: "click", ref: crypto.randomUUID() },
        control: "Open settings",
        url: "https://example.com/",
      },
      message: "",
      error: null,
    }),
  );
  await store.markInterrupted(id);
  expect(await store.getRecording(id)).toMatchObject({ status: "partial", bytes: 5 });
  expect(await store.recordingRun(id)).toMatchObject({
    status: "failed",
    error: "agent-interrupted",
    pending: null,
  });
  expect(await (await store.recordingBlob(id)).text()).toBe("saved");
});
