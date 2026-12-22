import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { RecordingSchema, type JournalEntry, type Recording } from "../../shared/protocol";
import type * as StoreModule from "./store";
import type * as RecorderModule from "./recorder";

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  respond: (value: unknown) => void,
) => boolean | undefined;

let store: typeof StoreModule;
let recorderModule: typeof RecorderModule;

function recording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: crypto.randomUUID(),
    title: "Local recording",
    source: "tab",
    status: "recording",
    owner: "offscreen",
    tabId: 1,
    startedAt: 100,
    updatedAt: 100,
    endedAt: null,
    durationMs: 0,
    bytes: 0,
    chunks: 0,
    mimeType: "video/webm;codecs=vp8",
    width: 1440,
    height: 900,
    error: null,
    ...overrides,
  };
}

function startOptions(id = crypto.randomUUID()) {
  return {
    id,
    title: "Local recording",
    source: "tab",
    owner: "offscreen",
    tabId: 1,
    language: "pt-BR",
  } as const;
}

class FakeTrack extends EventTarget {
  readyState: MediaStreamTrackState = "live";
  constructor(readonly kind: "video" | "audio") {
    super();
  }
  getSettings() {
    return { width: 1440, height: 900 };
  }
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  end(): void {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeStream {
  static instances: FakeStream[] = [];
  tracks = [new FakeTrack("video"), new FakeTrack("audio")];
  constructor() {
    FakeStream.instances.push(this);
  }
  static latest(): FakeStream {
    const value = FakeStream.instances.at(-1);
    if (!value) throw new Error("No test stream");
    return value;
  }
  getTracks() {
    return [...this.tracks];
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
  removeTrack(track: FakeTrack): void {
    this.tracks = this.tracks.filter((value) => value !== track);
  }
}

class DataEvent extends Event {
  constructor(readonly data: Blob) {
    super("dataavailable");
  }
}

class FakeMediaRecorder extends EventTarget {
  static instances: FakeMediaRecorder[] = [];
  static supported: string[] = [];
  static rejected: string[] = [];
  static finalBlob = new Blob(["last"]);
  static autoFinalize = true;
  state: RecordingState = "inactive";
  readonly mimeType: string;
  constructor(
    readonly stream: MediaStream,
    options?: MediaRecorderOptions,
  ) {
    super();
    this.mimeType = options?.mimeType ?? "";
    if (FakeMediaRecorder.rejected.includes(this.mimeType)) {
      throw new DOMException("Unavailable test encoder", "NotSupportedError");
    }
    FakeMediaRecorder.instances.push(this);
  }
  static isTypeSupported(value: string): boolean {
    return FakeMediaRecorder.supported.includes(value);
  }
  static latest(): FakeMediaRecorder {
    const value = FakeMediaRecorder.instances.at(-1);
    if (!value) throw new Error("No test recorder");
    return value;
  }
  start(): void {
    this.state = "recording";
  }
  pause = vi.fn(() => {
    this.state = "paused";
  });
  resume = vi.fn(() => {
    this.state = "recording";
  });
  data(value: string): void {
    this.dispatchEvent(new DataEvent(new Blob([value])));
  }
  finish(): void {
    this.dispatchEvent(new DataEvent(FakeMediaRecorder.finalBlob));
    this.dispatchEvent(new Event("stop"));
  }
  stop = vi.fn(() => {
    if (this.state === "inactive") throw new DOMException("Already stopped", "InvalidStateError");
    this.state = "inactive";
    if (FakeMediaRecorder.autoFinalize) queueMicrotask(() => this.finish());
  });
  fail(): void {
    this.state = "inactive";
    this.dispatchEvent(new Event("error"));
    queueMicrotask(() => this.finish());
  }
}

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  vi.stubGlobal("MediaStream", FakeStream);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  FakeStream.instances = [];
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.supported = [
    "video/mp4;codecs=avc3",
    "video/mp4;codecs=avc1",
    "video/webm;codecs=vp8",
  ];
  FakeMediaRecorder.rejected = [];
  FakeMediaRecorder.finalBlob = new Blob(["last"]);
  FakeMediaRecorder.autoFinalize = true;
  store = await import("./store");
  recorderModule = await import("./recorder");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("durable recording storage", () => {
  it("exports persistent chunk order and matching metadata, with newest recordings first", async () => {
    const first = recording();
    await store.createRecording(first);
    await Promise.all([
      store.appendChunk(first.id, new Blob(["first"]), 100),
      store.appendChunk(first.id, new Blob(["second"]), 200),
      store.appendChunk(first.id, new Blob(["third"]), 300),
    ]);
    expect(await store.getRecording(first.id)).toMatchObject({
      chunks: 3,
      bytes: 16,
      durationMs: 300,
    });
    const blob = await store.recordingBlob(first.id);
    expect(await blob.text()).toBe("firstsecondthird");
    expect(blob.type).toBe(first.mimeType);
    await store.finishRecording(first.id, { status: "complete", durationMs: 350, error: null });
    const second = recording({ startedAt: 200 });
    await store.createRecording(second);
    expect((await store.listRecordings()).map((value) => value.id)).toEqual([second.id, first.id]);
  });

  it("waits for commit and rolls back a chunk if the metadata request succeeds then aborts", async () => {
    const value = recording();
    await store.createRecording(value);
    // The spy calls the saved method with the actual transaction as its receiver below.
    // oxlint-disable-next-line typescript/unbound-method
    const originalPut = FakeObjectStore.prototype.put;
    vi.spyOn(FakeObjectStore.prototype, "put").mockImplementationOnce(function (
      this: IDBObjectStore,
      data: unknown,
      key?: IDBValidKey,
    ) {
      const request = originalPut.call(this, data, key);
      request.addEventListener("success", () => this.transaction.abort());
      return request;
    });
    await expect(store.appendChunk(value.id, new Blob(["discard"]), 100)).rejects.toThrow();
    expect(await store.getRecording(value.id)).toMatchObject({
      bytes: 0,
      chunks: 0,
      durationMs: 0,
    });
    expect((await store.recordingBlob(value.id)).size).toBe(0);
    await store.appendChunk(value.id, new Blob(["saved"]), 200);
    const complete = await store.finishRecording(value.id, {
      status: "complete",
      durationMs: 250,
      error: null,
    });
    expect(complete).toMatchObject({ status: "complete", chunks: 1, bytes: 5, durationMs: 250 });
    await expect(store.appendChunk(value.id, new Blob(["late"]), 300)).rejects.toThrow(
      "recording-finalized",
    );
    expect(
      await store.finishRecording(value.id, { status: "partial", durationMs: 400, error: "late" }),
    ).toEqual(complete);
  });

  it("allows only one concurrent active recording", async () => {
    const results = await Promise.allSettled([
      store.createRecording(recording()),
      store.createRecording(recording()),
    ]);
    expect(results.filter((value) => value.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((value) => value.status === "rejected")).toHaveLength(1);
    expect(await store.listRecordings()).toHaveLength(1);
  });

  it("preserves interrupted bytes as partial and never marks empty media complete", async () => {
    const value = recording();
    await store.createRecording(value);
    await store.appendChunk(value.id, new Blob(["prefix"]), 123);
    await store.markInterrupted(value.id);
    expect(await store.getRecording(value.id)).toMatchObject({
      status: "partial",
      error: "recording-interrupted",
      bytes: 6,
      chunks: 1,
      durationMs: 123,
    });
    expect(await (await store.recordingBlob(value.id)).text()).toBe("prefix");
    const empty = recording();
    await store.createRecording(empty);
    expect(
      await store.finishRecording(empty.id, { status: "complete", durationMs: 1, error: null }),
    ).toMatchObject({ status: "partial", error: "recording-empty" });
  });

  it("stores credential journal metadata without secrets and deletes all related rows", async () => {
    const value = recording();
    await store.createRecording(value);
    const entry: JournalEntry & { password: string } = {
      id: crypto.randomUUID(),
      recordingId: value.id,
      atMs: 10,
      durationMs: 2,
      kind: "credential",
      label: "secret-label",
      outcome: "failed",
      url: "https://user:secret-userinfo@example.com/login?password=secret-query#secret-hash",
      error: "secret-error",
      password: "secret-password",
    };
    await store.appendJournal(entry);
    const journal = await store.listJournal(value.id);
    expect(journal).toEqual([
      {
        id: entry.id,
        recordingId: value.id,
        atMs: 10,
        durationMs: 2,
        kind: "credential",
        label: "",
        outcome: "failed",
        url: "https://example.com/login",
        error: "credential-step-failed",
      },
    ]);
    expect(JSON.stringify(journal)).not.toContain("secret-");
    await expect(store.deleteRecording(value.id)).rejects.toThrow("recording-active");
    await store.appendChunk(value.id, new Blob(["prefix"]), 20);
    await store.markInterrupted(value.id);
    await store.deleteRecording(value.id);
    expect(await store.getRecording(value.id)).toBeUndefined();
    expect(await store.listJournal(value.id)).toEqual([]);
    await expect(store.recordingBlob(value.id)).rejects.toThrow("recording-not-found");
    await expect(store.appendChunk(value.id, new Blob(["late"]), 30)).rejects.toThrow(
      "recording-not-found",
    );
  });

  it("keeps a step's plan step, outcome and who started a handoff, and still lists older entries", async () => {
    const value = recording();
    await store.createRecording(value);
    const base = {
      recordingId: value.id,
      durationMs: 2,
      label: "Invite",
      url: "https://example.com/team",
      error: null,
    };
    const unsure = {
      ...base,
      id: crypto.randomUUID(),
      atMs: 20,
      kind: "click",
      outcome: "unknown",
      planStep: 2,
    } as const;
    const handoff = {
      ...base,
      id: crypto.randomUUID(),
      atMs: 30,
      kind: "handoff",
      label: "",
      outcome: "ok",
      startedBy: "person",
      planStep: 2,
    } as const;
    await store.appendJournal(unsure);
    await store.appendJournal(handoff);
    // A click the person skipped keeps what they told the agent to do instead.
    const skipped = {
      ...base,
      id: crypto.randomUUID(),
      atMs: 40,
      kind: "click",
      outcome: "declined",
      note: "Open Members first",
    } as const;
    await store.appendJournal(skipped);
    // An entry saved before plan steps existed.
    const older = {
      ...base,
      id: crypto.randomUUID(),
      atMs: 10,
      kind: "click",
      outcome: "ok",
    } as const;
    await store.appendJournal(older);
    expect(await store.listJournal(value.id)).toEqual([older, unsure, handoff, skipped]);
  });
});

describe("shared video recorder", () => {
  it.each(["tab", "display"] as const)(
    "keeps the %s capture language through writes and finalization",
    async (source) => {
      const engine = recorderModule.createRecorder();
      const options = {
        ...startOptions(),
        source,
        owner: source === "tab" ? ("offscreen" as const) : ("display" as const),
      };
      const initial = await engine.start(new MediaStream(), options);
      expect(initial.language).toBe("pt-BR");
      FakeMediaRecorder.latest().data("first");
      const saved = await engine.stop();
      expect(saved.language).toBe("pt-BR");
      expect((await store.getRecording(initial.id))?.language).toBe("pt-BR");
    },
  );

  it("leaves two waits out of the media clock and can stop while paused", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = recorderModule.createRecorder();
    const { id } = await engine.start(new MediaStream(), startOptions());
    const native = FakeMediaRecorder.latest();
    expect(() => engine.setPaused(crypto.randomUUID(), true)).toThrow("recording-not-active");
    now.mockReturnValue(3000);
    expect(engine.setPaused(id, true)).toMatchObject({ paused: true, elapsedMs: 2000 });
    now.mockReturnValue(603000);
    native.data("prefix");
    expect(engine.setPaused(id, true).elapsedMs).toBe(2000);
    expect(native.pause).toHaveBeenCalledOnce();
    expect(engine.setPaused(id, false)).toMatchObject({ paused: false, elapsedMs: 2000 });
    now.mockReturnValue(604000);
    engine.setPaused(id, true);
    now.mockReturnValue(700000);
    const saved = await engine.stop();
    expect(native.resume).toHaveBeenCalledOnce();
    expect(saved).toMatchObject({ status: "complete", durationMs: 3000, chunks: 2 });
    expect(() => engine.setPaused(id, false)).toThrow("recording-not-active");
  });

  it("waits for the final chunk and write drain, stops once and reports stream dimensions", async () => {
    FakeMediaRecorder.autoFinalize = false;
    const onChange = vi.fn<(value: Recording) => void>();
    const engine = recorderModule.createRecorder(onChange);
    const stream = new MediaStream();
    const audio = FakeStream.latest().getAudioTracks()[0];
    const initial = await engine.start(stream, startOptions());
    const native = FakeMediaRecorder.latest();
    expect(initial).toMatchObject({ width: 1440, height: 900, mimeType: "video/mp4;codecs=avc3" });
    expect(native.stream.getAudioTracks()).toHaveLength(0);
    expect(audio?.stop).toHaveBeenCalledOnce();
    native.data("first");
    const stopped = engine.stop();
    expect(engine.stop()).toBe(stopped);
    let settled = false;
    void stopped.then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(native.stop).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    native.finish();
    const result = await stopped;
    expect(result).toMatchObject({ status: "complete", chunks: 2, bytes: 9 });
    expect(await (await store.recordingBlob(initial.id)).text()).toBe("firstlast");
    expect(engine.current()).toBeNull();
    expect(engine.stop()).toBe(stopped);
    expect(onChange).toHaveBeenLastCalledWith(result);
    expect(FakeStream.latest().getVideoTracks()[0]?.stop).toHaveBeenCalledOnce();
  });

  it("does not lose a stop requested while the initial transaction is pending", async () => {
    const engine = recorderModule.createRecorder();
    const starting = engine.start(new MediaStream(), startOptions());
    const stopped = engine.stop();
    const [startedResult, stoppedResult] = await Promise.all([starting, stopped]);
    expect(startedResult).toEqual(stoppedResult);
    expect(stoppedResult.status).toBe("complete");
    expect(FakeMediaRecorder.latest().stop).toHaveBeenCalledOnce();
    expect(engine.current()).toBeNull();
  });

  it.each(["encoder", "track"] as const)(
    "keeps final media partial after a %s failure",
    async (source) => {
      const engine = recorderModule.createRecorder();
      const initial = await engine.start(new MediaStream(), startOptions());
      const native = FakeMediaRecorder.latest();
      native.data("prefix");
      if (source === "encoder") native.fail();
      else FakeStream.latest().getVideoTracks()[0]?.end();
      const result = await engine.stop();
      expect(result).toMatchObject({
        status: "partial",
        error: source === "encoder" ? "capture-encoder-failed" : "capture-track-ended",
        chunks: 2,
        bytes: 10,
      });
      expect(await (await store.recordingBlob(initial.id)).text()).toBe("prefixlast");
    },
  );

  it("stops instead of growing an unbounded write queue, retaining the final chunk", async () => {
    const engine = recorderModule.createRecorder();
    const initial = await engine.start(new MediaStream(), startOptions());
    for (let index = 0; index < 8; index += 1) FakeMediaRecorder.latest().data(String(index));
    expect(await engine.stop()).toMatchObject({
      status: "partial",
      error: "storage-too-slow",
      chunks: 9,
      bytes: 12,
    });
    expect(await (await store.recordingBlob(initial.id)).text()).toBe("01234567last");
  });

  it("preserves the durable prefix and safely stops after a quota failure", async () => {
    const engine = recorderModule.createRecorder();
    const initial = await engine.start(new MediaStream(), startOptions());
    FakeMediaRecorder.latest().data("prefix");
    await vi.waitFor(async () => expect((await store.getRecording(initial.id))?.chunks).toBe(1));
    vi.spyOn(FakeObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new DOMException("secret-storage-error", "QuotaExceededError");
    });
    FakeMediaRecorder.latest().data("not-saved");
    await vi.waitFor(() => expect(engine.current()).toBeNull());
    expect(await engine.stop()).toMatchObject({
      status: "partial",
      error: "storage-full",
      chunks: 1,
      bytes: 6,
    });
    expect(await (await store.recordingBlob(initial.id)).text()).toBe("prefix");
  });

  it.each(["avc1", "vp8"] as const)(
    "uses %s only when earlier encoders are unavailable",
    async (codec) => {
      if (codec === "avc1") FakeMediaRecorder.rejected = ["video/mp4;codecs=avc3"];
      else FakeMediaRecorder.supported = ["video/webm;codecs=vp8"];
      const engine = recorderModule.createRecorder();
      const initial = await engine.start(new MediaStream(), startOptions());
      expect(initial.mimeType).toBe(
        codec === "avc1" ? "video/mp4;codecs=avc1" : "video/webm;codecs=vp8",
      );
      const result = await engine.stop();
      expect((await store.recordingBlob(initial.id)).type).toBe(result.mimeType);
    },
  );

  it("cleans tracks after startup rejection without stopping another owner's recording", async () => {
    const first = recorderModule.createRecorder();
    const active = await first.start(new MediaStream(), startOptions());
    const second = recorderModule.createRecorder();
    const stream = new MediaStream();
    const tracks = FakeStream.latest().getTracks();
    await expect(second.start(stream, startOptions())).rejects.toThrow("recording-active");
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(second.current()).toBeNull();
    expect(first.current()).toBe(active.id);
    await first.stop();
  });

  it("marks empty output partial and never exposes arbitrary error text", async () => {
    FakeMediaRecorder.finalBlob = new Blob([]);
    const engine = recorderModule.createRecorder();
    await engine.start(new MediaStream(), startOptions());
    expect(await engine.stop()).toMatchObject({ status: "partial", error: "recording-empty" });
    expect(recorderModule.recordingErrorCode(new Error("secret-message"))).toBe("capture-failed");
    expect(
      recorderModule.recordingErrorCode(new DOMException("secret-message", "NotAllowedError")),
    ).toBe("capture-permission-denied");
  });
});

describe("tab recording start", () => {
  const cancelled = new Error("capture-cancelled");

  it("tries once more after Chrome cancelled the start", async () => {
    const attempt = vi.fn<() => Promise<string>>();
    attempt.mockRejectedValueOnce(cancelled).mockResolvedValueOnce("recording");
    await expect(
      recorderModule.startTabCapture(attempt, () => Promise.resolve(true)),
    ).resolves.toBe("recording");
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a second cancel", [cancelled, cancelled], true, 2],
    ["another error", [new Error("capture-permission-denied")], true, 1],
    ["a start that was called off", [cancelled], false, 1],
  ])("stops at %s", async (_, errors, mayRetry, calls) => {
    const attempt = vi.fn<() => Promise<string>>();
    for (const error of errors) attempt.mockRejectedValueOnce(error);
    await expect(
      recorderModule.startTabCapture(attempt, () => Promise.resolve(mayRetry)),
    ).rejects.toBe(errors.at(-1));
    expect(attempt).toHaveBeenCalledTimes(calls);
  });
});

async function offscreenListener() {
  let listener: MessageListener | undefined;
  const addListener = vi.fn((value: MessageListener) => {
    listener = value;
  });
  const sendMessage = vi
    .fn<(message: unknown) => Promise<unknown>>()
    .mockRejectedValue(new Error("No receiver"));
  vi.stubGlobal("chrome", {
    runtime: {
      id: "test-extension",
      getURL: (path: string) => `chrome-extension://test-extension/${path}`,
      onMessage: { addListener },
      sendMessage,
    },
  });
  await import("../../entrypoints/offscreen/main");
  if (!listener) throw new Error("No offscreen listener");
  return { listener, addListener, sendMessage };
}

function backgroundSender(): chrome.runtime.MessageSender {
  return { id: "test-extension", url: "chrome-extension://test-extension/background.js" };
}

describe("offscreen messages", () => {
  it("registers immediately and ignores messages targeted elsewhere", async () => {
    const { listener, addListener } = await offscreenListener();
    const respond = vi.fn<(response?: unknown) => void>();
    expect(addListener).toHaveBeenCalledOnce();
    expect(listener({ target: "ui", type: "current" }, {}, respond)).toBe(false);
    expect(respond).not.toHaveBeenCalled();
    expect(listener({ target: "offscreen", type: "current" }, backgroundSender(), respond)).toBe(
      true,
    );
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith({ ok: true, data: null }));
  });

  it("rejects untrusted senders and malformed requests with safe codes", async () => {
    const { listener } = await offscreenListener();
    for (const sender of [
      { id: "other-extension", url: "chrome-extension://test-extension/background.js" },
      { id: "test-extension", url: "https://example.com/background.js" },
      { id: "test-extension", url: "chrome-extension://test-extension/capture.html" },
    ]) {
      const respond = vi.fn<(response?: unknown) => void>();
      expect(listener({ target: "offscreen", type: "current" }, sender, respond)).toBe(false);
      expect(respond).toHaveBeenCalledWith({ ok: false, error: "request-not-allowed" });
    }
    const respond = vi.fn<(response?: unknown) => void>();
    expect(
      listener(
        { target: "offscreen", type: "capture", streamId: "secret-stream" },
        backgroundSender(),
        respond,
      ),
    ).toBe(false);
    expect(respond).toHaveBeenCalledWith({ ok: false, error: "request-invalid" });
  });

  it("captures video only, in the tab's own shape, and never persists the stream ID", async () => {
    const getUserMedia = vi
      .fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>()
      .mockResolvedValue(new MediaStream());
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("devicePixelRatio", 2);
    const { listener, sendMessage } = await offscreenListener();
    const options = startOptions();
    const respond = vi.fn<(response?: unknown) => void>();
    expect(
      listener(
        {
          target: "offscreen",
          type: "capture",
          streamId: "secret-stream",
          id: options.id,
          title: options.title,
          tabId: 1,
          width: 1441,
          height: 899,
          language: options.language,
        },
        backgroundSender(),
        respond,
      ),
    ).toBe(true);
    await vi.waitFor(() => {
      const raw: unknown = respond.mock.calls.at(-1)?.[0];
      const response = z.object({ ok: z.literal(true), data: RecordingSchema }).parse(raw);
      expect(response.data).toMatchObject({
        id: options.id,
        status: "recording",
        language: "pt-BR",
      });
    });
    // 1441×899 CSS pixels at density 2 would be 2882×1798; the long edge stops at 1920, in even numbers.
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: "secret-stream",
          minWidth: 1920,
          maxWidth: 1920,
          minHeight: 1198,
          maxHeight: 1198,
        },
      },
    });
    const stopped = vi.fn<(response?: unknown) => void>();
    expect(
      listener(
        { target: "offscreen", type: "stop", recordingId: options.id },
        backgroundSender(),
        stopped,
      ),
    ).toBe(true);
    await vi.waitFor(() => {
      const raw: unknown = stopped.mock.calls.at(-1)?.[0];
      const response = z.object({ ok: z.literal(true), data: RecordingSchema }).parse(raw);
      expect(response.data.status).toBe("complete");
    });
    expect(JSON.stringify(await store.listRecordings())).not.toContain("secret-stream");
    expect(sendMessage).toHaveBeenCalledWith({
      target: "ui",
      type: "recording-changed",
      id: options.id,
    });
  });
});
