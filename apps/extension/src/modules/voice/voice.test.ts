import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderError, type ErrorKind } from "@providerkit/core";
import { SpeechError } from "@providerkit/core/speech";
import { saveConnection } from "../agent/connection.ts";
import {
  OffscreenVoiceRequestSchema,
  VOICE_ERRORS,
  VoiceAudioSchema,
  VoiceConnectionSchema,
  type VoiceConnection,
  type VoiceError,
  type VoiceFormat,
} from "../../shared/voice.ts";
import {
  chooseVoice,
  forgetVoice,
  readVoice,
  saveVoiceConnection,
  voiceSampleSettings,
} from "./connection.ts";
import { createVoiceOwner, voiceFailure } from "./offscreen.ts";
import { createVoice, type VoiceHost } from "./synthesize.ts";

const awake = vi.hoisted(() => ({ on: 0, off: 0 }));
vi.mock("../../lib/keepalive.ts", () => ({
  keepAwake: () => {
    awake.on += 1;
    return () => {
      awake.off += 1;
    };
  },
}));

const KEY = "fake-voice-key-7q3";
const TEXT = "Click Settings, then the plan.";
const google = VoiceConnectionSchema.parse({
  provider: "google",
  apiKey: KEY,
  model: "gemini-3.8-flash-tts",
  voice: "Puck",
});
const custom = VoiceConnectionSchema.parse({
  provider: "custom",
  baseUrl: "http://localhost:8880/v1",
  apiKey: KEY,
  model: "kokoro",
  voice: "af_bella",
});

/** A 24 kHz mono 16-bit WAV, the way Gemini sends it. */
function wav(frames = 2_400): Uint8Array {
  const data = frames * 2;
  const out = new Uint8Array(44 + data);
  const view = new DataView(out.buffer);
  const tag = (at: number, text: string) => {
    for (let index = 0; index < text.length; index += 1)
      view.setUint8(at + index, text.charCodeAt(index));
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + data, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint32(28, 48_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, data, true);
  return out;
}

/** The first bytes of an MPEG Layer III frame, then silence. */
function mp3(): Uint8Array {
  const out = new Uint8Array(417);
  out.set([0xff, 0xfb, 0x90, 0x64]);
  return out;
}

const requestUrl = (input: RequestInfo | URL) =>
  input instanceof Request ? input.url : input.toString();
const bodyText = (init: RequestInit | undefined) =>
  typeof init?.body === "string" ? init.body : "";
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const geminiReply = (audio = wav(), status = "completed") =>
  Response.json({
    status,
    steps: [
      {
        type: "model_output",
        content: [{ type: "audio", data: base64(audio), mime_type: "audio/wav" }],
      },
    ],
    usage: { total_input_tokens: 13, total_output_tokens: 96, total_tokens: 109 },
  });
const audioReply = (bytes = mp3(), type = "audio/mpeg") =>
  new Response(bytes.slice(), { status: 200, headers: { "content-type": type } });
const failure = (status: number, message: string) =>
  Response.json({ error: { message, status: String(status) } }, { status });

/** The kit's own save step, swapped for memory: the page owns OPFS, this test owns nothing on disk. */
function memoryFiles() {
  const saved: { bytes: Uint8Array; format: VoiceFormat }[] = [];
  return {
    saved,
    files: {
      save: vi.fn((bytes: Uint8Array, format: VoiceFormat) => {
        saved.push({ bytes, format });
        return Promise.resolve(
          VoiceAudioSchema.parse({
            name: `${crypto.randomUUID()}.${format}`,
            format,
            bytes: bytes.byteLength,
          }),
        );
      }),
      prune: vi.fn(() => Promise.resolve()),
    },
  };
}

/** The pull the offscreen page makes: the connection of one request, from the background. */
const pulling = (connection: VoiceConnection) => vi.fn(() => Promise.resolve(connection));
const command = (requestId = crypto.randomUUID(), timeoutMs = 5_000) =>
  ({ type: "synthesize", requestId, text: TEXT, timeoutMs }) as const;

function owner(respond: (input: string, init: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(respond(requestUrl(input), init ?? {})),
  );
  const { files, saved } = memoryFiles();
  return {
    fetchImpl,
    saved,
    files,
    synthesize: (connection: VoiceConnection, text = TEXT, timeoutMs = 5_000) =>
      createVoiceOwner({ fetchImpl, files, connection: pulling(connection) }).synthesize({
        ...command(crypto.randomUUID(), timeoutMs),
        text,
      }),
  };
}

const ErrorKinds = [
  "aborted",
  "timeout",
  "network",
  "overload",
  "rate",
  "quota",
  "entitlement",
  "auth",
  "model",
  "context",
  "content",
  "invalid",
  "unknown",
] as const satisfies readonly ErrorKind[];
const logs = ["log", "info", "warn", "error", "debug"] as const;
const written: unknown[][] = [];
beforeEach(() => {
  written.length = 0;
  awake.on = 0;
  awake.off = 0;
  for (const level of logs)
    vi.spyOn(console, level).mockImplementation((...args) => void written.push(args));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("one Google request per press", () => {
  it("sends the key in a header and the words in the body, once, and returns a file name", async () => {
    const call = owner(() => geminiReply());
    const audio = await call.synthesize(google);

    expect(call.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = call.fetchImpl.mock.calls[0] ?? [];
    expect(new URL(requestUrl(url ?? "")).origin).toBe("https://generativelanguage.googleapis.com");
    expect(new URL(requestUrl(url ?? "")).pathname).toBe("/v1beta/interactions");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(KEY);
    expect(init?.redirect).toBe("error");
    const body = bodyText(init);
    expect(body).not.toContain(KEY);
    expect(JSON.parse(body)).toMatchObject({
      model: "gemini-3.8-flash-tts",
      store: false,
      generation_config: { speech_config: [{ voice: "Puck" }] },
    });
    expect(body).toContain(TEXT);

    expect(audio).toMatchObject({ format: "wav", bytes: wav().byteLength });
    expect(audio.name).toMatch(/^[0-9a-f-]{36}\.wav$/);
    expect(call.saved[0]?.bytes).toEqual(wav());
    expect(JSON.stringify(audio)).not.toContain(KEY);
  });
});

describe("one request per press to another server", () => {
  it("posts to the address with a bearer key and asks for MP3", async () => {
    const call = owner(() => audioReply());
    const audio = await call.synthesize(custom);

    expect(call.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = call.fetchImpl.mock.calls[0] ?? [];
    expect(requestUrl(url ?? "")).toBe("http://localhost:8880/v1/audio/speech");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(bodyText(init))).toEqual({
      model: "kokoro",
      input: TEXT,
      voice: "af_bella",
      response_format: "mp3",
    });
    expect(bodyText(init)).not.toContain(KEY);
    expect(audio).toMatchObject({ format: "mp3", bytes: mp3().byteLength });
  });

  it("sends no key header to a server that has none", async () => {
    const call = owner(() => audioReply());
    await call.synthesize({ ...custom, apiKey: "" });
    expect(new Headers(call.fetchImpl.mock.calls[0]?.[1]?.headers).has("authorization")).toBe(
      false,
    );
  });

  it("names the audio by its bytes when the server ignores the format", async () => {
    const call = owner(() => audioReply(wav(), "audio/wav"));
    expect(await call.synthesize(custom)).toMatchObject({ format: "wav" });
  });
});

describe("every way a call ends badly", () => {
  const cases: [string, () => Response | Promise<Response>, VoiceError][] = [
    ["a refused key", () => failure(401, "bad key"), "voice-key-refused"],
    ["a key with no right to this API", () => failure(403, "forbidden"), "voice-key-refused"],
    ["a throttled key", () => failure(429, "slow down"), "voice-limit"],
    ["a key out of credit", () => failure(429, "You exceeded your current quota"), "voice-limit"],
    ["a model that does not exist", () => failure(404, "model not found"), "voice-model"],
    ["a request the server refuses", () => failure(400, "bad voice"), "voice-rejected"],
    ["a server error", () => failure(503, "overloaded"), "voice-lost"],
    [
      "a server that cannot be reached",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "voice-unreachable",
    ],
    ["an empty reply", () => audioReply(new Uint8Array()), "voice-bad-audio"],
    ["a JSON body that holds no audio", () => Response.json({ ok: true }), "voice-bad-audio"],
    [
      "text where audio belongs",
      () => audioReply(new TextEncoder().encode("hello"), "text/plain"),
      "voice-bad-audio",
    ],
  ];

  it.each(cases)("maps %s to a code, with one request and no replay", async (_, respond, code) => {
    const call = owner(respond);
    await expect(call.synthesize(custom)).rejects.toThrow(new RegExp(`^${code}$`));
    expect(call.fetchImpl).toHaveBeenCalledTimes(1);
    expect(call.saved).toHaveLength(0);
  });

  it("maps a clip Google cut short, a reply with no audio and a bad status to a code", async () => {
    for (const reply of [
      geminiReply(wav(), "incomplete"),
      Response.json({ status: "completed", steps: [] }),
      Response.json({
        status: "completed",
        steps: [
          { type: "model_output", content: [{ type: "audio", uri: "https://x.test/a.wav" }] },
        ],
      }),
    ]) {
      const call = owner(() => reply);
      await expect(call.synthesize(google)).rejects.toThrow(/^voice-bad-audio$/);
      expect(call.fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("maps a reply that never comes to a lost reply when the time runs out", async () => {
    const hang = vi.fn(
      (_: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const slow = createVoiceOwner({
      fetchImpl: hang,
      files: memoryFiles().files,
      connection: pulling(custom),
    });
    await expect(slow.synthesize(command(crypto.randomUUID(), 1_000))).rejects.toThrow(
      /^voice-lost$/,
    );
    expect(hang).toHaveBeenCalledTimes(1);
  });

  it("reads Stop as stopped and an audio file it could not keep as a lost reply", async () => {
    expect(voiceFailure(new DOMException("stopped", "AbortError"))).toBe("voice-stopped");
    const files = memoryFiles().files;
    files.save.mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"));
    const failing = createVoiceOwner({
      fetchImpl: () => Promise.resolve(audioReply()),
      files,
      connection: pulling(custom),
    });
    await expect(failing.synthesize(command())).rejects.toThrow(/^voice-lost$/);
  });

  it("gives every kind of provider failure its own code", () => {
    const expected = {
      aborted: "voice-stopped",
      timeout: "voice-lost",
      // No answer came, or the answer was cut off: a reply that was cut off was billed (below).
      network: "voice-unreachable",
      overload: "voice-lost",
      rate: "voice-limit",
      quota: "voice-limit",
      entitlement: "voice-key-refused",
      auth: "voice-key-refused",
      model: "voice-model",
      context: "voice-rejected",
      content: "voice-content",
      invalid: "voice-rejected",
      unknown: "voice-lost",
    } as const satisfies Record<ErrorKind, VoiceError>;
    for (const kind of ErrorKinds)
      expect(voiceFailure(new ProviderError("voice", kind, "x"), false)).toBe(expected[kind]);
    // A network failure after the provider's headers came is a reply cut off, which may have billed.
    expect(voiceFailure(new ProviderError("voice", "network", "x"), true)).toBe("voice-lost");
    for (const code of ["incomplete", "response_too_large", "empty_audio", "bad_audio"])
      expect(voiceFailure(new SpeechError("voice", "invalid", "x", { code }))).toBe(
        "voice-bad-audio",
      );
    // ElevenLabs no longer has the voice id: the fix is to pick another, not to check the key.
    expect(
      voiceFailure(new ProviderError("voice", "invalid", "x", { code: "voice_not_found" }), true),
    ).toBe("voice-unknown-voice");
  });
});

describe("the key", () => {
  it("is in no error, reply or log, even when the provider's own words repeat it", async () => {
    const echo = `bad key ${KEY} for "${TEXT}"`;
    for (const respond of [
      () => failure(401, echo),
      () => failure(500, echo),
      () => Response.json({ error: { message: echo } }),
      () => Promise.reject(new TypeError(`Failed to fetch ${KEY}`)),
    ]) {
      const call = owner(respond);
      const error = await call.synthesize(google).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(VOICE_ERRORS).toContain(message);
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(TEXT);
    }
    expect(JSON.stringify(written)).not.toContain(KEY);
    expect(written).toHaveLength(0);
  });

  it("is refused by the kit before any request when it cannot be a header", async () => {
    const call = owner(() => geminiReply());
    await expect(call.synthesize({ ...google, apiKey: "bad\nkey" })).rejects.toThrow(
      /^voice-key-refused$/,
    );
    expect(call.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("a voice for one line", () => {
  it("asks Google for the line's voice instead of the connection's", async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(geminiReply()));
    const voice = createVoiceOwner({
      fetchImpl,
      files: memoryFiles().files,
      connection: pulling(google),
    });
    await voice.synthesize({ ...command(), voice: "Charon" });
    const init = (fetchImpl.mock.calls as unknown[][])[0]?.[1];
    expect(JSON.parse(bodyText(init as RequestInit))).toMatchObject({
      generation_config: { speech_config: [{ voice: "Charon" }] },
    });
  });

  it("asks another server for the line's voice", async () => {
    const call = owner(() => audioReply());
    await createVoiceOwner({
      fetchImpl: call.fetchImpl,
      files: call.files,
      connection: pulling(custom),
    }).synthesize({ ...command(), voice: "bm_george" });
    expect(JSON.parse(bodyText(call.fetchImpl.mock.calls[0]?.[1]))).toMatchObject({
      voice: "bm_george",
    });
  });
});

/** A fetch that waits for the request to be closed. */
function hanging() {
  const seen: AbortSignal[] = [];
  const fetchImpl = vi.fn(
    (_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        if (init?.signal) seen.push(init.signal);
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      }),
  );
  return { seen, fetchImpl };
}

describe("the connection of a request", () => {
  it("is asked for by the request's id, and the command that names it holds no key", async () => {
    const pull = pulling(google);
    const call = owner(() => geminiReply());
    const voice = createVoiceOwner({
      fetchImpl: call.fetchImpl,
      files: call.files,
      connection: pull,
    });
    const requestId = crypto.randomUUID();
    const named = command(requestId);

    await voice.synthesize(named);

    expect(pull).toHaveBeenCalledExactlyOnceWith(requestId);
    // The command is what Chrome delivers to every open extension page.
    expect(JSON.stringify(named)).not.toContain(KEY);
    expect(
      OffscreenVoiceRequestSchema.safeParse({
        target: "offscreen-voice",
        contextId: crypto.randomUUID(),
        command: { ...named, connection: google },
      }).success,
    ).toBe(false);
  });

  it("makes no request when the connection cannot be had", async () => {
    const call = owner(() => audioReply());
    const voice = createVoiceOwner({
      fetchImpl: call.fetchImpl,
      files: call.files,
      connection: () => Promise.reject(new Error("voice-unavailable")),
    });
    await expect(voice.synthesize(command())).rejects.toThrow(/^voice-unavailable$/);
    expect(call.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("Stop", () => {
  it("closes the request that is waiting, and the call ends as stopped", async () => {
    const { seen, fetchImpl } = hanging();
    const voice = createVoiceOwner({
      fetchImpl,
      files: memoryFiles().files,
      connection: pulling(custom),
    });
    const requestId = crypto.randomUUID();
    const pending = voice.synthesize(command(requestId, 60_000));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    expect(voice.stop(requestId)).toBeNull();

    await expect(pending).rejects.toThrow(/^voice-stopped$/);
    expect(seen[0]?.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("leaves a call that is not the one named alone", async () => {
    const { seen, fetchImpl } = hanging();
    const voice = createVoiceOwner({
      fetchImpl,
      files: memoryFiles().files,
      connection: pulling(custom),
    });
    const pending = voice.synthesize(command(crypto.randomUUID(), 1_000));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    // A Stop for another request, as a sample from Settings would get from an old line.
    voice.stop(crypto.randomUUID());
    expect(seen[0]?.aborted).toBe(false);
    await expect(pending).rejects.toThrow(/^voice-lost$/);
  });

  it("refuses a request whose Stop came first, without a connection or a request", async () => {
    const call = owner(() => audioReply());
    const pull = pulling(custom);
    const voice = createVoiceOwner({
      fetchImpl: call.fetchImpl,
      files: call.files,
      connection: pull,
    });
    const requestId = crypto.randomUUID();
    voice.stop(requestId);
    await expect(voice.synthesize(command(requestId))).rejects.toThrow(/^voice-stopped$/);
    expect(pull).not.toHaveBeenCalled();
    expect(call.fetchImpl).not.toHaveBeenCalled();
    // The next press, with a new id, goes through.
    expect((await voice.synthesize(command())).format).toBe("mp3");
  });

  it("sends no request when the Stop lands while the connection is on its way", async () => {
    const call = owner(() => audioReply());
    let arrive: (connection: VoiceConnection) => void = () => undefined;
    const asked = vi.fn();
    const voice = createVoiceOwner({
      fetchImpl: call.fetchImpl,
      files: call.files,
      connection: () =>
        new Promise<VoiceConnection>((resolve) => {
          asked();
          arrive = resolve;
        }),
    });
    const requestId = crypto.randomUUID();
    const pending = voice.synthesize(command(requestId));
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
    voice.stop(requestId);
    arrive(custom);
    await expect(pending).rejects.toThrow(/^voice-stopped$/);
    expect(call.fetchImpl).not.toHaveBeenCalled();
  });

  it("does not remember more stopped requests than it needs", async () => {
    const call = owner(() => audioReply());
    const voice = createVoiceOwner({
      fetchImpl: call.fetchImpl,
      files: call.files,
      connection: pulling(custom),
    });
    const first = crypto.randomUUID();
    voice.stop(first);
    for (let index = 0; index < 20; index += 1) voice.stop(crypto.randomUUID());
    // The oldest fell out, so a request with that id is not refused by a Stop it can no longer know.
    expect((await voice.synthesize(command(first))).format).toBe("mp3");
  });
});

describe("one call at a time", () => {
  it("refuses a second press while the first waits, without a second request", async () => {
    let release: (reply: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(() => pending);
    const voice = createVoiceOwner({
      fetchImpl,
      files: memoryFiles().files,
      connection: pulling(google),
    });

    const first = voice.synthesize(command());
    expect(voice.busy()).toBe(true);
    await expect(voice.synthesize(command())).rejects.toThrow(/^voice-busy$/);
    release(geminiReply());
    await first;
    expect(voice.busy()).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // The next press goes through.
    fetchImpl.mockImplementation(() => Promise.resolve(geminiReply()));
    await voice.synthesize(command());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("a failure before and after the provider answered", () => {
  it("tells a server that cannot be reached from a reply that was cut off", async () => {
    // The headers come, then the body breaks: the provider answered, so it may have billed.
    const cut = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new TypeError("network error"));
        },
      }),
      { status: 200, headers: { "content-type": "audio/mpeg" } },
    );
    await expect(owner(() => cut).synthesize(custom)).rejects.toThrow(/^voice-lost$/);
    await expect(
      owner(() => Promise.reject(new TypeError("Failed to fetch"))).synthesize(custom),
    ).rejects.toThrow(/^voice-unreachable$/);
  });

  it("never lets the address or the key into the code", async () => {
    const error = await owner(() =>
      Promise.reject(new TypeError(`connect ECONNREFUSED http://localhost:8880/v1 ${KEY}`)),
    )
      .synthesize(custom)
      .catch((cause: unknown) => cause);
    expect((error as Error).message).toBe("voice-unreachable");
  });
});

/** chrome.storage and permissions, enough for the background half. */
function fakeChrome(granted: boolean) {
  const area = () => {
    const values = new Map<string, unknown>();
    return {
      get: (key: string) => Promise.resolve(values.has(key) ? { [key]: values.get(key) } : {}),
      set: (items: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(items)) values.set(name, value);
        return Promise.resolve();
      },
      remove: (key: string) => {
        values.delete(key);
        return Promise.resolve();
      },
      setAccessLevel: () => Promise.resolve(),
    };
  };
  const contains = vi.fn(() => Promise.resolve(granted));
  vi.stubGlobal("chrome", {
    storage: { session: area(), local: area() },
    permissions: { contains },
  });
  return contains;
}

const goodReply = VoiceAudioSchema.parse({
  name: `${crypto.randomUUID()}.wav`,
  format: "wav",
  bytes: 4_848,
});
function host(call: VoiceHost["call"] = () => Promise.resolve(goodReply)) {
  return {
    prepare: vi.fn(() => Promise.resolve()),
    call: vi.fn(call),
    busy: vi.fn(() => Promise.resolve(false)),
    notify: vi.fn(),
  } satisfies VoiceHost;
}
/** The id of the request in the synthesize command a host was given. */
function requestIdOf(offscreen: ReturnType<typeof host>): string {
  const sent = offscreen.call.mock.calls.map(([sent]) => sent).find((c) => c.type === "synthesize");
  if (sent?.type !== "synthesize") throw new Error("No synthesize command was sent");
  return sent.requestId;
}

async function sampleRequest(text = TEXT) {
  const saved = await voiceSampleSettings();
  return {
    target: "voice",
    type: "sample",
    text,
    voice: saved?.voice ?? "Puck",
    sampleScope: saved?.sampleScope ?? "0".repeat(64),
  } as const;
}

describe("the background half of a sample", () => {
  it("binds a test to the voice and saved connection shown, including a key change at the same address", async () => {
    fakeChrome(true);
    const offscreen = host();
    const service = createVoice(offscreen);
    await saveVoiceConnection(custom, false);
    const old = await sampleRequest();
    const settings = await service.handle({ target: "voice", type: "sample-settings" });
    expect(settings).toMatchObject({ voice: old.voice, sampleScope: old.sampleScope });
    const saved = await readVoice();
    if (!saved) throw new Error("Expected the saved test connection");
    expect(JSON.stringify(settings)).not.toContain(saved.id);
    expect(JSON.stringify(settings)).not.toContain(KEY);
    await chooseVoice("another");
    expect((await sampleRequest()).sampleScope).toBe(old.sampleScope);
    await expect(service.handle(old)).rejects.toThrow("voice-changed");
    await saveVoiceConnection({ ...custom, apiKey: "replacement" }, false);
    expect((await sampleRequest()).sampleScope).not.toBe(old.sampleScope);
    await expect(service.handle(old)).rejects.toThrow("voice-changed");
    await forgetVoice();
    expect(await service.handle({ target: "voice", type: "sample-settings" })).toBeNull();
    expect(offscreen.call).not.toHaveBeenCalled();
  });
  it("checks Chrome's access to the provider, then sends one command that names the request", async () => {
    const contains = fakeChrome(true);
    await saveVoiceConnection(google, false);
    const offscreen = host();
    const voice = createVoice(offscreen);
    const reply = await voice.handle(await sampleRequest());

    expect(contains).toHaveBeenCalledWith({
      origins: ["https://generativelanguage.googleapis.com/*"],
    });
    expect(offscreen.call).toHaveBeenCalledTimes(1);
    const requestId = requestIdOf(offscreen);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    // The command names the request and holds nothing else: no connection, no key.
    expect(offscreen.call).toHaveBeenCalledWith({
      type: "synthesize",
      requestId,
      text: TEXT,
      timeoutMs: 30_000,
    });
    expect(reply).toEqual(goodReply);
    expect(JSON.stringify(reply)).not.toContain(KEY);
    // The worker stayed awake for the wait, and let go.
    expect(awake).toEqual({ on: 1, off: 1 });
  });

  it("keeps the key out of every command, and hands it to the page that asks, once", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    const lent: (VoiceConnection | null)[] = [];
    const voice = createVoice(
      host((command) => {
        // The offscreen page asks for the connection while it waits.
        if (command.type === "synthesize")
          lent.push(voice.lend(command.requestId), voice.lend(command.requestId));
        return Promise.resolve(goodReply);
      }),
    );
    await voice.handle(await sampleRequest());

    expect(lent).toEqual([google, null]);
  });

  it("holds no connection once its request is over, however it ended", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    for (const answer of [
      () => Promise.reject(new Error("voice-key-refused")),
      () => Promise.reject(new Error("The message port closed before a response was received.")),
      () => Promise.resolve({ nonsense: true }),
    ]) {
      const offscreen = host(answer);
      const voice = createVoice(offscreen);
      await expect(voice.handle(await sampleRequest())).rejects.toThrow();
      expect(voice.lend(requestIdOf(offscreen))).toBeNull();
    }
  });

  it("checks the address of another server", async () => {
    const contains = fakeChrome(true);
    await saveVoiceConnection(custom, false);
    await createVoice(host()).handle(await sampleRequest());
    expect(contains).toHaveBeenCalledWith({ origins: ["http://localhost/*"] });
  });

  it("sends nothing without a connection", async () => {
    fakeChrome(true);
    const offscreen = host();
    await expect(createVoice(offscreen).handle(await sampleRequest())).rejects.toThrow(
      /^voice-not-connected$/,
    );
    expect(offscreen.prepare).not.toHaveBeenCalled();
    expect(offscreen.call).not.toHaveBeenCalled();
  });

  it("sends nothing when Chrome no longer lets Enarro reach the provider", async () => {
    fakeChrome(false);
    await saveVoiceConnection(google, false);
    const offscreen = host();
    await expect(createVoice(offscreen).handle(await sampleRequest())).rejects.toThrow(
      /^voice-permission$/,
    );
    expect(offscreen.call).not.toHaveBeenCalled();
  });

  it("refuses words that contain the key, before any request", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    const offscreen = host();
    await expect(
      createVoice(offscreen).handle(await sampleRequest(`My key is ${KEY}.`)),
    ).rejects.toThrow(/^voice-secret$/);
    expect(offscreen.prepare).not.toHaveBeenCalled();
    expect(offscreen.call).not.toHaveBeenCalled();
  });

  it("does not repeat a request whose reply was lost", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    const offscreen = host(() =>
      Promise.reject(new Error("The message port closed before a response was received.")),
    );
    await expect(createVoice(offscreen).handle(await sampleRequest())).rejects.toThrow(
      /^voice-lost$/,
    );
    expect(offscreen.call).toHaveBeenCalledTimes(1);
  });

  it("passes the offscreen page's code on as it is", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    const offscreen = host(() => Promise.reject(new Error("voice-key-refused")));
    await expect(createVoice(offscreen).handle(await sampleRequest())).rejects.toThrow(
      /^voice-key-refused$/,
    );
  });

  it("makes no request when the offscreen page cannot be made", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    const offscreen = host();
    offscreen.prepare.mockRejectedValueOnce(
      new Error("Only a single offscreen document may be created."),
    );
    await expect(createVoice(offscreen).handle(await sampleRequest())).rejects.toThrow(
      "Only a single offscreen document",
    );
    expect(offscreen.call).not.toHaveBeenCalled();
  });

  it("refuses a reply that is not a file name, a format and a size", async () => {
    fakeChrome(true);
    await saveVoiceConnection(google, false);
    const offscreen = host(() => Promise.resolve({ ...goodReply, apiKey: KEY }));
    await expect(createVoice(offscreen).handle(await sampleRequest())).rejects.toThrow();
  });
});

describe("the background half of a line", () => {
  it("passes the line's voice and time limit on, and asks the offscreen page to stop that request", async () => {
    fakeChrome(true);
    const offscreen = host();
    const voice = createVoice(offscreen);
    const requestId = crypto.randomUUID();
    await voice.send(google, TEXT, { requestId, voice: "Puck", timeoutMs: 240_000 });
    expect(offscreen.call).toHaveBeenCalledWith({
      type: "synthesize",
      requestId,
      text: TEXT,
      voice: "Puck",
      timeoutMs: 240_000,
    });
    await voice.stop(requestId);
    expect(offscreen.call).toHaveBeenLastCalledWith({ type: "stop", requestId });
  });

  it("takes one last look once the offscreen page exists, and sends nothing when it says no", async () => {
    fakeChrome(true);
    const order: string[] = [];
    const offscreen = host();
    offscreen.prepare.mockImplementation(() => {
      order.push("prepare");
      return Promise.resolve();
    });
    const voice = createVoice(offscreen);
    const requestId = crypto.randomUUID();
    await expect(
      voice.send(google, TEXT, {
        requestId,
        timeoutMs: 240_000,
        beforeSending: () => {
          order.push("look");
          return Promise.reject(new Error("voice-stopped"));
        },
      }),
    ).rejects.toThrow(/^voice-stopped$/);
    // The page took time to make; a Stop pressed meanwhile is read after that, before any command.
    expect(order).toEqual(["prepare", "look"]);
    expect(offscreen.call).not.toHaveBeenCalled();
    expect(voice.lend(requestId)).toBeNull();
  });

  it("says whether the offscreen page is in the middle of a call", async () => {
    const offscreen = host();
    offscreen.busy.mockResolvedValueOnce(true);
    const voice = createVoice(offscreen);
    expect(await voice.busy()).toBe(true);
    expect(await voice.busy()).toBe(false);
  });

  it("reads a reply that is not a file name, a format and a size as a lost one", async () => {
    fakeChrome(true);
    const voice = createVoice(host(() => Promise.resolve({ nonsense: true })));
    await expect(
      voice.send(google, TEXT, { requestId: crypto.randomUUID(), timeoutMs: 30_000 }),
    ).rejects.toThrow(/^voice-lost$/);
  });

  it("tells open pages when the saved connection changes", async () => {
    fakeChrome(true);
    const offscreen = host();
    const voice = createVoice(offscreen);
    await voice.handle({
      target: "voice",
      type: "save-connection",
      connection: google,
      remember: false,
    });
    await voice.handle({ target: "voice", type: "forget" });
    expect(offscreen.notify).toHaveBeenCalledTimes(2);
  });
});

describe("saving, choosing and forgetting", () => {
  it("answers with settings that hold no key", async () => {
    fakeChrome(true);
    const voice = createVoice(host());
    const saved = await voice.handle({
      target: "voice",
      type: "save-connection",
      connection: google,
      remember: false,
    });
    expect(saved).toMatchObject({
      provider: "google",
      voice: "Puck",
      hasKey: true,
      remembered: false,
    });
    expect(JSON.stringify(saved)).not.toContain(KEY);
    expect(
      await voice.handle({ target: "voice", type: "choose-voice", voice: "Kore" }),
    ).toMatchObject({ voice: "Kore" });
    expect(
      await voice.handle({ target: "voice", type: "choose-model", model: "gemini-4-flash-tts" }),
    ).toMatchObject({ model: "gemini-4-flash-tts" });
    expect(await voice.handle({ target: "voice", type: "forget" })).toBeNull();
    expect(await voice.handle({ target: "voice", type: "settings" })).toBeNull();
    await expect(
      voice.handle({ target: "voice", type: "choose-voice", voice: "Kore" }),
    ).rejects.toThrow(/^voice-not-connected$/);
  });

  it("lists live speech models for Google (including via the saved AI Google key) and ElevenLabs without exposing keys", async () => {
    fakeChrome(true);
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const voice = createVoice(host());
    await saveConnection(
      { provider: "google", model: "gemini-test", apiKey: "ai-google-secret" },
      false,
    );
    fetchMock.mockResolvedValueOnce(
      Response.json({
        models: [
          {
            name: "models/gemini-3.8-flash",
            supportedGenerationMethods: ["generateContent"],
          },
          {
            name: "models/gemini-4-flash-tts",
            displayName: "Gemini 4 Flash TTS",
            supportedGenerationMethods: ["generateContent"],
          },
        ],
      }),
    );
    const googleModels = await voice.handle({
      target: "voice",
      type: "models",
      provider: "google",
      useGoogleKey: true,
    });
    expect(googleModels).toEqual([{ id: "gemini-4-flash-tts", name: "Gemini 4 Flash TTS" }]);
    expect(JSON.stringify(googleModels)).not.toContain("ai-google-secret");

    fetchMock.mockResolvedValueOnce(
      Response.json([
        { model_id: "eleven_v3", name: "Eleven v3", can_do_text_to_speech: true },
        { model_id: "scribe_v1", name: "Scribe", can_do_text_to_speech: false },
      ]),
    );
    const elevenModels = await voice.handle({
      target: "voice",
      type: "models",
      provider: "elevenlabs",
      apiKey: "xi-secret",
    });
    expect(elevenModels).toEqual([{ id: "eleven_v3", name: "Eleven v3" }]);
    expect(JSON.stringify(elevenModels)).not.toContain("xi-secret");
  });

  it("lists Deepgram's voices in Enarro's languages, with their region and sample and no key", async () => {
    fakeChrome(true);
    const voice = createVoice(host());
    const entry = (id: string, name: string, languages: string[], sample?: string) => ({
      canonical_name: id,
      name,
      languages,
      metadata: { display_name: name, ...(sample ? { sample } : {}) },
    });
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url = input instanceof Request ? input.url : String(input);
      return Promise.resolve(
        Response.json({
          tts: url.endsWith("/v2/models")
            ? [
                entry("flux-bianca-pt", "Bianca", ["pt", "pt-BR"], "https://cdn.example.com/b.mp3"),
                entry("flux-anke-de", "Anke", ["de", "de-DE"]),
              ]
            : [entry("aura-2-ana-es", "Ana", ["es"])],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const list = { target: "voice", type: "voices", provider: "deepgram" } as const;
    await expect(voice.handle(list)).rejects.toThrow(/^voice-not-connected$/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await voice.handle({ ...list, apiKey: "dg-secret" })).toEqual([
      { id: "aura-2-ana-es", name: "Ana", languages: ["es"] },
      {
        id: "flux-bianca-pt",
        name: "Bianca",
        languages: ["pt-BR"],
        previewUrl: "https://cdn.example.com/b.mp3",
      },
    ]);
  });

  it("copies the AI's Google key, and says it could not when the AI is not Google", async () => {
    fakeChrome(true);
    const voice = createVoice(host());
    const copy = {
      target: "voice",
      type: "use-google-key",
      model: "gemini-3.8-flash-tts",
      voice: "Kore",
      remember: false,
    } as const;
    await saveConnection({ provider: "openai", model: "gpt-test", apiKey: "fake-ai-key" }, false);
    await expect(voice.handle(copy)).rejects.toThrow(/^voice-unavailable$/);

    await saveConnection(
      { provider: "google", model: "gemini-test", apiKey: "fake-google-key" },
      false,
    );
    const settings = await voice.handle(copy);
    expect(settings).toMatchObject({ provider: "google", hasKey: true });
    expect(JSON.stringify(settings)).not.toContain("fake-google-key");
  });
});
