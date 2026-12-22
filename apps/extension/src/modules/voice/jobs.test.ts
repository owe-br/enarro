import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VoiceAudioSchema,
  VoiceConnectionSchema,
  VoiceLocalJobsSchema,
  voiceJobsKey,
  type VoiceAudio,
  type OffscreenVoiceRequest,
  type VoiceError,
  type VoiceJobRequest,
  type VoiceLocalJob,
} from "../../shared/voice.ts";
import type { NarrationClipRef, NarrationProject } from "../../shared/narration.ts";
import { sha256Hex } from "../../lib/sha256.ts";
import { chooseVoice, saveVoiceConnection } from "./connection.ts";
import { createVoiceJobs, voiceJobError } from "./jobs.ts";
import { readVoiceJobs } from "./records.ts";
import { createVoice, type VoiceHost } from "./synthesize.ts";

const KEY = "fake-voice-key-7q3";
const TEXT = "Click Settings, then the plan.";
const state = vi.hoisted(
  (): {
    project: NarrationProject | null;
    reads: (() => void | Promise<void>)[];
    awake: number;
    asleep: number;
  } => ({
    project: null,
    reads: [],
    awake: 0,
    asleep: 0,
  }),
);
vi.mock("../narration/store.ts", () => ({
  // Each read can run a hook first, so a test can change the world between two looks at it.
  readProject: async () => {
    await state.reads.shift()?.();
    return structuredClone(state.project);
  },
}));
vi.mock("../../lib/keepalive.ts", () => ({
  keepAwake: () => {
    state.awake += 1;
    return () => {
      state.asleep += 1;
    };
  },
}));

const google = VoiceConnectionSchema.parse({
  provider: "google",
  apiKey: KEY,
  model: "gemini-3.8-flash-tts",
  voice: "Kore",
});
const custom = VoiceConnectionSchema.parse({
  provider: "custom",
  baseUrl: "http://127.0.0.1:8880/v1",
  apiKey: "",
  model: "kokoro",
  voice: "af_bella",
});

/** chrome.storage with a session and a local area that keep what they are given. */
function fakeChrome() {
  const area = () => {
    const values = new Map<string, unknown>();
    return {
      get: (key: string | null) =>
        Promise.resolve(
          key === null
            ? Object.fromEntries(values)
            : values.has(key)
              ? { [key]: structuredClone(values.get(key)) }
              : {},
        ),
      set: (items: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(items)) values.set(name, structuredClone(value));
        return Promise.resolve();
      },
      remove: (key: string) => {
        values.delete(key);
        return Promise.resolve();
      },
      setAccessLevel: () => Promise.resolve(),
    };
  };
  vi.stubGlobal("chrome", { storage: { session: area(), local: area() } });
}

function project(): NarrationProject {
  return {
    recordingId: crypto.randomUUID(),
    revision: 3,
    language: "en",
    voice: "Kore",
    captions: false,
    updatedAt: 0,
    lines: [
      {
        id: crypto.randomUUID(),
        text: TEXT,
        startMs: null,
        captionMs: null,
        audio: null,
        journalId: null,
      },
    ],
  };
}
function selected() {
  const saved = state.project;
  const line = saved?.lines[0];
  if (!saved || !line) throw new Error("Missing test project");
  return { recordingId: saved.recordingId, lineId: line.id, revision: saved.revision };
}
const generate = (revision = selected().revision): VoiceJobRequest => ({
  target: "voice",
  type: "generate",
  ...selected(),
  revision,
});
const reply = (format: "wav" | "mp3" = "wav"): VoiceAudio =>
  VoiceAudioSchema.parse({ name: `${crypto.randomUUID()}.${format}`, format, bytes: 4_848 });
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Send = Parameters<typeof createVoiceJobs>[0]["send"];
function build(send: Send = () => Promise.resolve(reply())) {
  const sender = vi.fn(send);
  const stop = vi.fn((_: string) => Promise.resolve());
  const busy = vi.fn(() => Promise.resolve(false));
  const discard = vi.fn(() => Promise.resolve());
  const notify = vi.fn();
  return {
    sender,
    stop,
    busy,
    discard,
    notify,
    jobs: createVoiceJobs({ send: sender, stop, busy, discard, notify }),
  };
}
async function stored(): Promise<VoiceLocalJob[]> {
  return readVoiceJobs(selected().recordingId);
}
async function settled(status: VoiceLocalJob["status"]): Promise<VoiceLocalJob> {
  let found: VoiceLocalJob | undefined;
  await vi.waitFor(async () => {
    found = (await stored())[0];
    expect(found?.status).toBe(status);
  });
  if (!found) throw new Error("Missing intent");
  return found;
}
/** What the page keeps after the reply: the clip on the line, made by this request. */
function clipFor(job: VoiceLocalJob): NarrationClipRef {
  return {
    id: crypto.randomUUID(),
    origin: "generated",
    durationMs: 1_400,
    bytes: 4_848,
    spokenText: TEXT,
    voiceName: job.voice,
    provider: job.provider,
    requestId: job.requestId,
  };
}

beforeEach(async () => {
  state.project = project();
  state.reads = [];
  state.awake = 0;
  state.asleep = 0;
  fakeChrome();
  vi.stubGlobal("navigator", {
    locks: {
      request: <T>(_: string, operation: () => Promise<T>) => operation(),
    },
  });
  await saveVoiceConnection(google, false);
});
afterEach(() => vi.unstubAllGlobals());

describe("one paid request for one line", () => {
  it("writes the intent before the request, with no key and no words, then keeps the reply", async () => {
    let atRequest: VoiceLocalJob[] = [];
    const { jobs, sender, notify } = build(async () => {
      atRequest = await stored();
      return reply();
    });
    const started = await jobs.handle(generate());
    const done = await settled("ready");

    expect(started.status).toBe("sending");
    expect(sender).toHaveBeenCalledOnce();
    expect(sender).toHaveBeenCalledWith(
      google,
      TEXT,
      expect.objectContaining({ requestId: started.requestId, voice: "Kore", timeoutMs: 240_000 }),
    );
    // The request also gets the last look it takes once the offscreen page exists.
    expect(typeof sender.mock.calls[0]?.[2].beforeSending).toBe("function");
    // The intent was on disk, and said "sending", when the request left.
    expect(atRequest).toHaveLength(1);
    expect(atRequest[0]).toMatchObject({
      requestId: started.requestId,
      status: "sending",
      provider: "google",
      providerName: "Google Gemini",
      model: "gemini-3.8-flash-tts",
      voice: "Kore",
      textHash: await sha256Hex(TEXT),
      previousAudioId: null,
      audio: null,
    });
    // Nothing made from the key, and not the words.
    const raw = JSON.stringify(
      await chrome.storage.local.get(voiceJobsKey(selected().recordingId)),
    );
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain("Click Settings");
    expect(VoiceLocalJobsSchema.safeParse([done]).success).toBe(true);
    expect(done.audio).toMatchObject({ format: "wav", bytes: 4_848 });
    expect(notify).toHaveBeenCalled();
    // The worker stayed awake for the wait, and let go.
    expect(state.awake).toBe(1);
    expect(state.asleep).toBe(1);
  });

  it("makes a second press wait, with no second request", async () => {
    const wait = deferred<VoiceAudio>();
    const { jobs, sender } = build(() => wait.promise);
    await jobs.handle(generate());
    await expect(jobs.handle(generate())).rejects.toThrow(/^voice-busy$/);
    wait.resolve(reply());
    await settled("ready");
    expect(sender).toHaveBeenCalledOnce();
    expect(await stored()).toHaveLength(1);
  });

  it("does not repeat a request whose reply was lost, and tells the person it may be billed", async () => {
    const { jobs, sender } = build(() => Promise.reject(new Error("voice-lost")));
    await jobs.handle(generate());
    const lost = await settled("failed");

    expect(lost).toMatchObject({ error: "voice-lost", audio: null });
    // Not by waiting, not by a restart, not by reading it again.
    await jobs.recover();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sender).toHaveBeenCalledOnce();
    expect((await stored())[0]?.status).toBe("failed");
    // A new press is a new request, made by the person.
    await jobs.handle(generate());
    await vi.waitFor(() => expect(sender).toHaveBeenCalledTimes(2));
  });

  it.each<[string, string, VoiceError]>([
    ["a refused key", "voice-key-refused", "voice-key-refused"],
    ["a closed port with no code", "The message port closed", "voice-unavailable"],
  ])("ends %s as a code the editor has words for", async (_, message, code) => {
    const { jobs } = build(() => Promise.reject(new Error(message)));
    await jobs.handle(generate());
    expect(await settled("failed")).toMatchObject({ error: code });
  });
});

describe("what the request is allowed to read", () => {
  it("sends nothing without a connection, and leaves no intent", async () => {
    await chrome.storage.session.remove("enarro-voice-provider");
    const { jobs, sender } = build();
    await expect(jobs.handle(generate())).rejects.toThrow(/^voice-not-connected$/);
    expect(sender).not.toHaveBeenCalled();
    expect(await stored()).toEqual([]);
  });

  it("sends nothing when the saved lines moved on or the line is empty, and leaves no intent", async () => {
    const { jobs, sender } = build();
    await expect(jobs.handle(generate(2))).rejects.toThrow(/^narration-changed$/);
    if (state.project?.lines[0]) state.project.lines[0].text = "  ";
    await expect(jobs.handle(generate())).rejects.toThrow(/^narration-changed$/);
    expect(sender).not.toHaveBeenCalled();
    expect(await stored()).toEqual([]);
    // The editor still gets the code that shows the other window's lines.
    expect(voiceJobError(new Error("narration-changed"))).toBe("narration-changed");
    expect(voiceJobError(new Error("The server said sk-secret"))).toBe("voice-unavailable");
  });

  it("refuses a blank voice name, and lets Google or another server use any valid voice name", async () => {
    if (state.project) state.project.voice = "   ";
    const { jobs, sender } = build();
    await expect(jobs.handle(generate())).rejects.toThrow(/^voice-rejected$/);
    expect(sender).not.toHaveBeenCalled();

    if (state.project) state.project.voice = "af_bella";
    await saveVoiceConnection(custom, false);
    await jobs.handle(generate());
    await settled("ready");
    expect(sender).toHaveBeenCalledWith(
      custom,
      TEXT,
      expect.objectContaining({ voice: "af_bella", timeoutMs: 240_000 }),
    );
  });

  it("does not send when the lines change between the intent and the request", async () => {
    const { jobs, sender } = build();
    // The first look builds the intent. The second is the last look before the request.
    state.reads = [
      () => undefined,
      () => {
        if (state.project?.lines[0]) state.project.lines[0].text = "Another sentence.";
      },
    ];
    await jobs.handle(generate());
    expect(await settled("failed")).toMatchObject({ error: "voice-changed", audio: null });
    expect(sender).not.toHaveBeenCalled();
  });

  it("does not send when another window saved the lines between the intent and the request", async () => {
    const { jobs, sender } = build();
    state.reads = [
      () => undefined,
      () => {
        if (state.project) state.project.revision += 1;
      },
    ];
    await jobs.handle(generate());
    expect(await settled("failed")).toMatchObject({ error: "voice-changed" });
    expect(sender).not.toHaveBeenCalled();
  });

  it("does not send when the connection changes between the intent and the request", async () => {
    const { jobs, sender } = build();
    state.reads = [() => undefined, () => saveVoiceConnection(custom, false)];
    await jobs.handle(generate());
    expect(await settled("failed")).toMatchObject({ error: "voice-changed" });
    expect(sender).not.toHaveBeenCalled();
  });

  it("refuses words that contain the key before anything reaches the offscreen page", async () => {
    if (state.project?.lines[0]) state.project.lines[0].text = `My key is ${KEY}.`;
    vi.stubGlobal("chrome", {
      ...chrome,
      permissions: { contains: () => Promise.resolve(true) },
    });
    const host = {
      prepare: vi.fn(() => Promise.resolve()),
      call: vi.fn(() => Promise.resolve(null)),
      busy: vi.fn(() => Promise.resolve(false)),
      notify: vi.fn(),
    } satisfies VoiceHost;
    const voice = createVoice(host);
    const jobs = createVoiceJobs({
      send: voice.send,
      stop: voice.stop,
      busy: voice.busy,
      discard: () => Promise.resolve(),
      notify: () => undefined,
    });
    await jobs.handle(generate());
    expect(await settled("failed")).toMatchObject({ error: "voice-secret" });
    expect(host.prepare).not.toHaveBeenCalled();
    expect(host.call).not.toHaveBeenCalled();
  });
});

describe("Stop", () => {
  it("is written down first, then closes the request, and the line says it may still be billed", async () => {
    const wait = deferred<VoiceAudio>();
    const { jobs, stop, sender } = build(() => wait.promise);
    let atStop: VoiceLocalJob[] = [];
    stop.mockImplementation(async () => {
      atStop = await stored();
      wait.reject(new Error("voice-stopped"));
    });
    const started = await jobs.handle(generate());
    // The request is on its way, so Stop has something to close.
    await vi.waitFor(() => expect(sender).toHaveBeenCalledOnce());
    const asked = await jobs.handle({
      target: "voice",
      type: "stop",
      recordingId: started.recordingId,
      lineId: started.lineId,
      requestId: started.requestId,
    });

    expect(asked.stopRequested).toBe(true);
    expect(atStop[0]?.stopRequested).toBe(true);
    // The Stop names the request, so it cannot close another call.
    expect(stop).toHaveBeenCalledExactlyOnceWith(started.requestId);
    expect(await settled("stopped")).toMatchObject({ error: null, audio: null });
  });

  it("wins over a reply that arrives anyway, and removes the audio", async () => {
    const wait = deferred<VoiceAudio>();
    const { jobs, discard, sender } = build(() => wait.promise);
    const started = await jobs.handle(generate());
    await vi.waitFor(() => expect(sender).toHaveBeenCalledOnce());
    await jobs.handle({
      target: "voice",
      type: "stop",
      recordingId: started.recordingId,
      lineId: started.lineId,
      requestId: started.requestId,
    });
    const late = reply();
    wait.resolve(late);
    expect(await settled("stopped")).toMatchObject({ audio: null, clipId: null });
    await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(late.name));
  });

  it("sends nothing at all when it lands before the request leaves", async () => {
    const { jobs, sender } = build();
    // Stop is pressed while the last look before the request is being taken.
    state.reads = [
      () => undefined,
      async () => {
        const [intent] = await stored();
        if (!intent) throw new Error("Missing intent");
        await jobs.handle({
          target: "voice",
          type: "stop",
          recordingId: intent.recordingId,
          lineId: intent.lineId,
          requestId: intent.requestId,
        });
      },
    ];
    await jobs.handle(generate());
    expect(await settled("stopped")).toMatchObject({ audio: null, error: null });
    expect(sender).not.toHaveBeenCalled();
  });
});

describe("Stop while the request is still on its way", () => {
  it("sends no command when the Stop lands while the offscreen page is being made", async () => {
    vi.stubGlobal("chrome", {
      ...chrome,
      permissions: { contains: () => Promise.resolve(true) },
    });
    const host = {
      // Making the page takes time. Stop is pressed meanwhile.
      prepare: vi.fn(async () => {
        const [intent] = await stored();
        if (!intent) throw new Error("Missing intent");
        await jobs.handle({
          target: "voice",
          type: "stop",
          recordingId: intent.recordingId,
          lineId: intent.lineId,
          requestId: intent.requestId,
        });
      }),
      call: vi.fn((_: OffscreenVoiceRequest["command"]) => Promise.resolve(null)),
      busy: vi.fn(() => Promise.resolve(false)),
      notify: vi.fn(),
    } satisfies VoiceHost;
    const voice = createVoice(host);
    const jobs = createVoiceJobs({
      send: voice.send,
      stop: voice.stop,
      busy: voice.busy,
      discard: () => Promise.resolve(),
      notify: () => undefined,
    });
    await jobs.handle(generate());

    expect(await settled("stopped")).toMatchObject({ error: null, audio: null });
    // The Stop reached the page, and no request did.
    expect(host.call.mock.calls.map(([command]) => command.type)).toEqual(["stop"]);
  });
});

describe("a request that never left", () => {
  it("ends as an error when something fails before it is handed on, instead of waiting forever", async () => {
    const { jobs, sender } = build();
    // The first look builds the intent. The second, right before the request, cannot read.
    state.reads = [
      () => undefined,
      () => {
        throw new Error("The database is unavailable");
      },
    ];
    await jobs.handle(generate());

    expect(await settled("failed")).toMatchObject({ error: "voice-unavailable", audio: null });
    expect(sender).not.toHaveBeenCalled();
    expect(state.asleep).toBe(1);
  });
});

describe("a call a restarted worker no longer waits for", () => {
  it("is not met with a second press: the earlier warning stays and nothing is written or sent", async () => {
    const first = build(() => Promise.reject(new Error("voice-lost")));
    await first.jobs.handle(generate());
    const lost = await settled("failed");

    // The offscreen page still runs the call the first worker made.
    const second = build();
    second.busy.mockResolvedValue(true);
    await expect(second.jobs.handle(generate())).rejects.toThrow(/^voice-busy$/);

    expect(second.sender).not.toHaveBeenCalled();
    expect(await stored()).toEqual([lost]);
    expect(lost).toMatchObject({ status: "failed", error: "voice-lost" });
  });
});

describe("the connection moves while the provider answers", () => {
  it("drops the audio, keeps no clip and says the provider may still bill it", async () => {
    const wait = deferred<VoiceAudio>();
    const { jobs, discard } = build(() => wait.promise);
    await jobs.handle(generate());
    await saveVoiceConnection({ ...google, apiKey: "another-fake-key" }, false);
    const late = reply();
    wait.resolve(late);

    expect(await settled("failed")).toMatchObject({ error: "voice-switched", audio: null });
    await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(late.name));
  });

  it("keeps the reply when only the voice was picked again", async () => {
    const wait = deferred<VoiceAudio>();
    const { jobs } = build(() => wait.promise);
    await jobs.handle(generate());
    // Picking another voice keeps the connection's id.
    await chooseVoice("Puck");
    wait.resolve(reply());
    expect((await settled("ready")).audio).not.toBeNull();
  });
});

describe("a page that closed after the reply", () => {
  it("leaves the reply waiting, and the next page keeps it as the line's clip", async () => {
    const { jobs } = build();
    await jobs.handle(generate());
    const waiting = await settled("ready");
    expect(waiting).toMatchObject({ clipId: null });
    expect(waiting.audio).not.toBeNull();

    // A new worker, a new page: the intent is all that is left of the first press.
    const later = build().jobs;
    await later.recover();
    expect((await stored())[0]).toMatchObject({ status: "ready" });

    const clip = clipFor(waiting);
    if (state.project?.lines[0]) state.project.lines[0].audio = clip;
    const saved = await later.handle({
      target: "voice",
      type: "saved",
      recordingId: waiting.recordingId,
      lineId: waiting.lineId,
      requestId: waiting.requestId,
      clipId: clip.id,
    });
    expect(saved).toMatchObject({ clipId: clip.id, audio: null, status: "ready" });
  });

  it("refuses to call a clip this request's when the line holds another", async () => {
    const { jobs } = build();
    await jobs.handle(generate());
    const waiting = await settled("ready");
    const message = {
      target: "voice",
      type: "saved",
      recordingId: waiting.recordingId,
      lineId: waiting.lineId,
      requestId: waiting.requestId,
      clipId: crypto.randomUUID(),
    } as const;
    // The line has no audio.
    await expect(jobs.handle(message)).rejects.toThrow(/^voice-changed$/);
    // The line has audio from someone else.
    if (state.project?.lines[0])
      state.project.lines[0].audio = { ...clipFor(waiting), requestId: crypto.randomUUID() };
    await expect(jobs.handle(message)).rejects.toThrow(/^voice-changed$/);
    expect((await stored())[0]).toMatchObject({ clipId: null });
  });

  it("is dropped when the words changed meanwhile, and the provider may have billed it", async () => {
    const { jobs } = build();
    await jobs.handle(generate());
    const waiting = await settled("ready");
    const base = {
      target: "voice",
      recordingId: waiting.recordingId,
      lineId: waiting.lineId,
      requestId: waiting.requestId,
    } as const;
    const dropped = await jobs.handle({ ...base, type: "dropped", reason: "voice-stale" });
    expect(dropped).toMatchObject({ status: "failed", error: "voice-stale", audio: null });
    // Nothing that was dropped can be dropped, or kept, a second time.
    await expect(jobs.handle({ ...base, type: "dropped", reason: "voice-stale" })).rejects.toThrow(
      /^voice-changed$/,
    );
  });

  it("remembers how long a reply was when it was too long to keep", async () => {
    const { jobs } = build();
    await jobs.handle(generate());
    const waiting = await settled("ready");
    const dropped = await jobs.handle({
      target: "voice",
      type: "dropped",
      recordingId: waiting.recordingId,
      lineId: waiting.lineId,
      requestId: waiting.requestId,
      reason: "voice-too-long",
      lengthMs: 200_500,
    });
    expect(dropped).toMatchObject({ error: "voice-too-long", lengthMs: 200_500 });
  });
});

describe("a worker that restarted", () => {
  it("marks a request it no longer waits for as a lost reply, and sends nothing", async () => {
    const wait = deferred<VoiceAudio>();
    const first = build(() => wait.promise);
    const started = await first.jobs.handle(generate());

    // The first worker is gone: this one never saw the request.
    const second = build();
    await second.jobs.recover();

    expect((await stored())[0]).toMatchObject({
      requestId: started.requestId,
      status: "failed",
      error: "voice-lost",
    });
    expect(second.sender).not.toHaveBeenCalled();
  });

  it("reads a Stop that was already pressed as stopped", async () => {
    const wait = deferred<VoiceAudio>();
    const first = build(() => wait.promise);
    const started = await first.jobs.handle(generate());
    await first.jobs.handle({
      target: "voice",
      type: "stop",
      recordingId: started.recordingId,
      lineId: started.lineId,
      requestId: started.requestId,
    });
    const second = build();
    await second.jobs.recover();
    expect((await stored())[0]).toMatchObject({ status: "stopped", error: null });
  });

  it("leaves a waiting reply alone", async () => {
    const first = build();
    await first.jobs.handle(generate());
    const waiting = await settled("ready");
    await build().jobs.recover();
    expect((await stored())[0]).toEqual(waiting);
  });
});

describe("a reply that finishes after the worker restarted", () => {
  async function lostRequest() {
    const first = build(() => new Promise<VoiceAudio>(() => undefined));
    const started = await first.jobs.handle(generate());
    const second = build();
    await second.jobs.recover();
    return { started, second };
  }

  it("waits for the editor like any reply, and nothing is sent again", async () => {
    const { started, second } = await lostRequest();
    const audio = reply();
    expect(await second.jobs.lateReply(started.requestId, audio)).toBe(true);
    expect((await stored())[0]).toMatchObject({
      requestId: started.requestId,
      status: "ready",
      error: null,
      audio,
    });
    expect(second.sender).not.toHaveBeenCalled();
  });

  it("is kept out when the words or the connection changed meanwhile", async () => {
    const { started, second } = await lostRequest();
    const line = state.project?.lines[0];
    if (!line) throw new Error("Missing test line");
    line.text = `${TEXT} Then Save.`;
    expect(await second.jobs.lateReply(started.requestId, reply())).toBe(false);
    line.text = TEXT;
    await saveVoiceConnection(custom, false);
    expect(await second.jobs.lateReply(started.requestId, reply())).toBe(false);
    expect((await stored())[0]).toMatchObject({ status: "failed", error: "voice-lost" });
  });

  it("is kept out after a Stop, and when it belongs to no line", async () => {
    const wait = deferred<VoiceAudio>();
    const first = build(() => wait.promise);
    const started = await first.jobs.handle(generate());
    await first.jobs.handle({
      ...selected(),
      target: "voice",
      type: "stop",
      requestId: started.requestId,
    });
    const second = build();
    await second.jobs.recover();
    expect(await second.jobs.lateReply(started.requestId, reply())).toBe(false);
    expect((await stored())[0]).toMatchObject({ status: "stopped", audio: null });
    // A sample has no intent: its page reads the file itself.
    expect(await second.jobs.lateReply(crypto.randomUUID(), reply())).toBe(false);
  });

  it("is left to the reply when this worker still waits for it", async () => {
    const wait = deferred<VoiceAudio>();
    const live = build(() => wait.promise);
    const started = await live.jobs.handle(generate());
    expect(await live.jobs.lateReply(started.requestId, reply())).toBe(false);
    expect((await stored())[0]).toMatchObject({ status: "sending", audio: null });
    const audio = reply();
    wait.resolve(audio);
    expect(await settled("ready")).toMatchObject({ audio });
  });
});

describe("one intent per line", () => {
  it("replaces the earlier intent and removes the audio nobody attached", async () => {
    const first = build();
    await first.jobs.handle(generate());
    const waiting = await settled("ready");

    const second = build();
    await second.jobs.handle(generate());
    const now = await settled("ready");
    expect(await stored()).toHaveLength(1);
    expect(now.requestId).not.toBe(waiting.requestId);
    expect(second.discard).toHaveBeenCalledWith(waiting.audio?.name);
  });
});
