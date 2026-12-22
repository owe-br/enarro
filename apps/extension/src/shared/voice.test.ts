import { describe, expect, it } from "vitest";
import type { NarrationLine } from "./narration.ts";
import {
  OffscreenVoiceRequestSchema,
  StoredVoiceSchema,
  VOICE_ERRORS,
  VoiceAudioSchema,
  VoiceConnectionSchema,
  VoiceDraftSchema,
  VoiceListSchema,
  VoiceLocalJobSchema,
  VoiceModelsSchema,
  VoiceOwnerRequestSchema,
  VoiceRequestSchema,
  VoiceSettingsSchema,
  isVoiceJobRequest,
  lineVoice,
  matchingVoiceAudio,
  voiceError,
  voiceExtension,
  voiceFormat,
  voiceModel,
  voiceOrigin,
  voiceProviderName,
  voiceSecrets,
  voicesFor,
  type VoiceLocalJob,
} from "./voice.ts";

const google = {
  provider: "google",
  apiKey: "fake-key",
  model: "gemini-3.8-flash-tts",
  voice: "Kore",
};
const custom = {
  provider: "custom",
  baseUrl: "http://localhost:8880/v1",
  apiKey: "",
  model: "kokoro",
  voice: "af_bella",
};

describe("a voice connection", () => {
  it("takes a Google key, any live model id and any non-empty voice name", () => {
    expect(VoiceConnectionSchema.parse(google)).toEqual(google);
    expect(VoiceConnectionSchema.safeParse({ ...google, apiKey: "  " }).success).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...google, voice: "  " }).success).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...google, model: "  " }).success).toBe(false);
    expect(
      VoiceConnectionSchema.safeParse({ ...google, model: "gemini-4-flash-tts", voice: "NewVoice" })
        .success,
    ).toBe(true);
    expect(
      VoiceModelsSchema.parse([{ id: "gemini-4-flash-tts", name: "Gemini 4 Flash TTS" }]),
    ).toHaveLength(1);
  });

  it("takes an address, an optional key and a voice name of any spelling for another server", () => {
    expect(VoiceConnectionSchema.parse(custom)).toEqual(custom);
    expect(VoiceConnectionSchema.parse({ ...custom, apiKey: " key " }).apiKey).toBe("key");
    expect(VoiceConnectionSchema.safeParse({ ...custom, voice: "" }).success).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...custom, voice: "v".repeat(81) }).success).toBe(
      false,
    );
    expect(VoiceConnectionSchema.safeParse({ ...custom, model: " " }).success).toBe(false);
  });

  it("sends the key only to an https address, or to http on this computer", () => {
    for (const baseUrl of [
      "https://tts.example.com/v1",
      "http://127.0.0.1:8880",
      "http://[::1]:8880",
    ])
      expect(VoiceConnectionSchema.safeParse({ ...custom, baseUrl }).success).toBe(true);
    for (const baseUrl of [
      "http://tts.example.com/v1",
      "https://user:pass@tts.example.com",
      "https://tts.example.com/v1?key=1",
      "ftp://tts.example.com",
      "not an address",
      "",
    ])
      expect(VoiceConnectionSchema.safeParse({ ...custom, baseUrl }).success).toBe(false);
  });

  it("refuses a field it does not know, so no second key slips in", () => {
    expect(
      VoiceConnectionSchema.safeParse({ ...google, baseUrl: "https://example.com" }).success,
    ).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...custom, refreshToken: "x" }).success).toBe(false);
  });

  it("names the secrets to keep out of text, and none for a server without a key", () => {
    expect(voiceSecrets(VoiceConnectionSchema.parse(google))).toEqual(["fake-key"]);
    expect(voiceSecrets(VoiceConnectionSchema.parse(custom))).toEqual([]);
  });

  it("takes an ElevenLabs key, any live model id and a voice id with its name", () => {
    const eleven = {
      provider: "elevenlabs",
      apiKey: "fake-key",
      model: "eleven_flash_v2_5",
      voice: "21m00Tcm4TlvDq8ikWAM",
    };
    expect(VoiceConnectionSchema.parse(eleven)).toEqual(eleven);
    const named = { ...eleven, voiceLabel: "Rachel" };
    expect(VoiceConnectionSchema.parse(named)).toEqual(named);
    expect(VoiceConnectionSchema.safeParse({ ...eleven, apiKey: "" }).success).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...eleven, model: "" }).success).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...eleven, model: "eleven_v3" }).success).toBe(true);
    // The address is ElevenLabs' own; a page cannot send the key somewhere else.
    expect(
      VoiceConnectionSchema.safeParse({ ...eleven, baseUrl: "https://example.com" }).success,
    ).toBe(false);
  });

  it("takes a Deepgram key and a voice, which is its own model", () => {
    const deepgram = { provider: "deepgram", apiKey: "fake-key", voice: "flux-bianca-pt" };
    const saved = VoiceConnectionSchema.parse({ ...deepgram, voiceLabel: "Bianca" });
    expect(voiceModel(saved)).toBe("flux-bianca-pt");
    expect(VoiceConnectionSchema.safeParse({ ...deepgram, apiKey: "" }).success).toBe(false);
    expect(VoiceConnectionSchema.safeParse({ ...deepgram, model: "aura-2" }).success).toBe(false);
    expect(
      VoiceConnectionSchema.safeParse({ ...deepgram, baseUrl: "https://example.com" }).success,
    ).toBe(false);
  });

  it("asks Google, ElevenLabs and Deepgram for WAV and another server for MP3", () => {
    expect(voiceFormat("google")).toBe("wav");
    expect(voiceFormat("deepgram")).toBe("wav");
    expect(voiceFormat("elevenlabs")).toBe("wav");
    expect(voiceFormat("custom")).toBe("mp3");
  });

  it("sends the key and the words to one origin", () => {
    expect(voiceOrigin({ provider: "google" })).toBe("https://generativelanguage.googleapis.com");
    expect(voiceOrigin({ provider: "elevenlabs" })).toBe("https://api.elevenlabs.io");
    expect(voiceOrigin({ provider: "deepgram" })).toBe("https://api.deepgram.com");
    expect(voiceOrigin({ provider: "custom", baseUrl: "http://localhost:8880/v1" })).toBe(
      "http://localhost:8880",
    );
  });
});

describe("what a page may know", () => {
  it("never holds the key", () => {
    const settings = {
      provider: "google",
      model: "m",
      voice: "Kore",
      hasKey: true,
      remembered: false,
    };
    expect(VoiceSettingsSchema.parse(settings)).toEqual(settings);
    expect(VoiceSettingsSchema.safeParse({ ...settings, apiKey: "fake-key" }).success).toBe(false);
  });

  it("is the only thing a save, a copy or a forget gets back", () => {
    expect(
      VoiceRequestSchema.safeParse({
        target: "voice",
        type: "save-connection",
        connection: google,
        remember: false,
      }).success,
    ).toBe(true);
    expect(VoiceRequestSchema.safeParse({ target: "voice", type: "keys" }).success).toBe(false);
    expect(
      VoiceRequestSchema.safeParse({ target: "voice", type: "settings", reveal: true }).success,
    ).toBe(false);
  });

  it("asks for a voice list with the typed key or the saved one, and gets names and ids", () => {
    const list = { target: "voice", type: "voices", provider: "elevenlabs" } as const;
    expect(VoiceRequestSchema.safeParse(list).success).toBe(true);
    expect(VoiceRequestSchema.safeParse({ ...list, provider: "google" }).success).toBe(false);
    expect(VoiceRequestSchema.safeParse({ ...list, apiKey: "fake-key" }).success).toBe(true);
    expect(VoiceRequestSchema.safeParse({ ...list, apiKey: " " }).success).toBe(false);
    expect(VoiceRequestSchema.safeParse({ ...list, baseUrl: "https://example.com" }).success).toBe(
      false,
    );
    const entry = { id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel", languages: ["en"] };
    expect(VoiceListSchema.parse([entry])).toEqual([entry]);
    expect(VoiceListSchema.safeParse([{ ...entry, apiKey: "fake-key" }]).success).toBe(false);
  });

  it("puts the voices that speak the video's language first, its own region before others", () => {
    const voice = (id: string, languages: string[]) => ({ id, name: id, languages });
    const list = [
      voice("english", ["en-US"]),
      voice("portugal", ["pt-PT"]),
      voice("brazil", ["pt-BR"]),
      voice("any", []),
    ];
    const ids = (language: "en" | "pt-BR" | "es") => voicesFor(list, language).map(({ id }) => id);
    expect(ids("pt-BR")).toEqual(["brazil", "portugal", "english", "any"]);
    expect(ids("en")).toEqual(["english", "portugal", "brazil", "any"]);
    expect(ids("es")).toEqual(["english", "portugal", "brazil", "any"]);
  });
});

describe("the sample", () => {
  it("takes one short text and no address, key or model from the page", () => {
    const sample = { target: "voice", type: "sample", voice: "Kore", sampleScope: "a".repeat(64) };
    expect(VoiceRequestSchema.parse({ ...sample, text: " Hello. " })).toMatchObject({
      text: "Hello.",
    });
    expect(
      VoiceRequestSchema.safeParse({ ...sample, text: "Hello", sampleScope: undefined }).success,
    ).toBe(false);
    expect(
      VoiceRequestSchema.safeParse({ ...sample, text: "Hello", voice: undefined }).success,
    ).toBe(false);
    expect(VoiceRequestSchema.safeParse({ ...sample, text: "" }).success).toBe(false);
    expect(VoiceRequestSchema.safeParse({ ...sample, text: "x".repeat(2001) }).success).toBe(false);
    expect(
      VoiceRequestSchema.safeParse({
        ...sample,
        text: "Hi",
        baseUrl: "https://a.b",
      }).success,
    ).toBe(false);
  });

  it("reaches the offscreen page with a time limit, and the command holds no key", () => {
    const contextId = crypto.randomUUID();
    const command = {
      type: "synthesize",
      requestId: crypto.randomUUID(),
      text: "Hi",
      timeoutMs: 30_000,
    };
    const message = (next: object) => ({ target: "offscreen-voice", contextId, command: next });
    expect(OffscreenVoiceRequestSchema.safeParse(message(command)).success).toBe(true);
    expect(
      OffscreenVoiceRequestSchema.safeParse(message({ ...command, timeoutMs: 600_000 })).success,
    ).toBe(false);
    // Chrome delivers this message to every open extension page: no way to put a key in it.
    for (const extra of [
      { connection: google },
      { apiKey: "fake-key" },
      { baseUrl: "https://a.b" },
    ])
      expect(OffscreenVoiceRequestSchema.safeParse(message({ ...command, ...extra })).success).toBe(
        false,
      );
    // It is for one document, so a replaced one ignores it.
    expect(
      OffscreenVoiceRequestSchema.safeParse({ target: "offscreen-voice", command }).success,
    ).toBe(false);
  });

  it("comes back as a file name, a format and a size", () => {
    const name = `${crypto.randomUUID()}.mp3`;
    expect(VoiceAudioSchema.safeParse({ name, format: "mp3", bytes: 10 }).success).toBe(true);
    expect(VoiceAudioSchema.safeParse({ name, format: "wav", bytes: 10 }).success).toBe(false);
    expect(VoiceAudioSchema.safeParse({ name: "../x.mp3", format: "mp3", bytes: 10 }).success).toBe(
      false,
    );
    expect(VoiceAudioSchema.safeParse({ name, format: "mp3", bytes: 0 }).success).toBe(false);
  });
});

describe("the closed set of voice errors", () => {
  it("lets a code through and turns every other message into one it knows", () => {
    for (const code of VOICE_ERRORS) expect(voiceError(new Error(code))).toBe(code);
    expect(voiceError(new Error("Could not establish connection"))).toBe("voice-unavailable");
    expect(voiceError(new Error("401: bad key fake-key"))).toBe("voice-unavailable");
    expect(voiceError("voice-lost")).toBe("voice-unavailable");
    expect(voiceError(undefined)).toBe("voice-unavailable");
  });
});

describe("the id of a saved connection", () => {
  it("is a random id the slot adds, so the page's connection has none", () => {
    expect(StoredVoiceSchema.safeParse(google).success).toBe(false);
    expect(StoredVoiceSchema.parse({ ...google, id: crypto.randomUUID() })).toMatchObject(google);
    expect(StoredVoiceSchema.safeParse({ ...google, id: "not-an-id" }).success).toBe(false);
    // The page cannot choose it: a connection from the page is strict.
    expect(VoiceConnectionSchema.safeParse({ ...google, id: crypto.randomUUID() }).success).toBe(
      false,
    );
  });
});

describe("the voice a line is spoken with", () => {
  it("uses the project's Gemini voice, falling back to the saved Google voice or Kore", () => {
    expect(lineVoice("google", "Puck", null)).toBe("Puck");
    expect(lineVoice("google", "af_bella", "Puck")).toBe("Puck");
    expect(lineVoice("google", "af_bella", null)).toBe("Kore");
  });

  it("is the project's own name for another server, or the saved one while the project holds a Gemini name", () => {
    expect(lineVoice("custom", "af_bella", "bm_george")).toBe("af_bella");
    expect(lineVoice("custom", "Kore", "bm_george")).toBe("bm_george");
    expect(lineVoice("custom", "Kore", null)).toBe("Kore");
  });

  it("is the voice id saved in Settings for ElevenLabs", () => {
    expect(lineVoice("elevenlabs", "Kore", "21m00Tcm4TlvDq8ikWAM")).toBe("21m00Tcm4TlvDq8ikWAM");
    expect(lineVoice("elevenlabs", "Kore", null)).toBe("Kore");
    expect(lineVoice("deepgram", "Kore", "flux-bianca-pt")).toBe("flux-bianca-pt");
  });
});

describe("what the provider is called", () => {
  it("is Google, or the server's host", () => {
    expect(voiceProviderName({ provider: "google" })).toBe("Google Gemini");
    expect(voiceProviderName({ provider: "elevenlabs" })).toBe("ElevenLabs");
    expect(voiceProviderName({ provider: "custom", baseUrl: "http://127.0.0.1:8880/v1" })).toBe(
      "127.0.0.1:8880",
    );
    expect(voiceProviderName({ provider: "custom", baseUrl: "not a url" })).toBe("not a url");
  });
});

describe("the messages about one line", () => {
  const ids = {
    target: "voice",
    recordingId: crypto.randomUUID(),
    lineId: crypto.randomUUID(),
  } as const;

  it("carry ids and a revision, never words, a voice, a key or an address", () => {
    const generate = { ...ids, type: "generate", revision: 4 } as const;
    const parsed = VoiceRequestSchema.parse(generate);
    expect(parsed.type === "generate" && isVoiceJobRequest(parsed)).toBe(true);
    for (const extra of [
      { text: "Hi" },
      { voice: "Kore" },
      { apiKey: "k" },
      { baseUrl: "http://a.b" },
    ])
      expect(VoiceRequestSchema.safeParse({ ...generate, ...extra }).success).toBe(false);
    expect(VoiceRequestSchema.safeParse({ ...generate, revision: -1 }).success).toBe(false);
    const stop = { ...ids, type: "stop", requestId: crypto.randomUUID() } as const;
    expect(VoiceRequestSchema.safeParse(stop).success).toBe(true);
    expect(VoiceRequestSchema.safeParse({ ...stop, requestId: "x" }).success).toBe(false);
    expect(isVoiceJobRequest(VoiceRequestSchema.parse({ target: "voice", type: "forget" }))).toBe(
      false,
    );
  });

  it("let a page say it kept a clip, or why it could not", () => {
    const base = { ...ids, requestId: crypto.randomUUID() } as const;
    expect(
      VoiceRequestSchema.safeParse({ ...base, type: "saved", clipId: crypto.randomUUID() }).success,
    ).toBe(true);
    for (const reason of ["voice-bad-audio", "voice-too-long", "voice-stale", "voice-lost"])
      expect(VoiceRequestSchema.safeParse({ ...base, type: "dropped", reason }).success).toBe(true);
    // A page cannot report a failure of the provider's. Only the background knows those.
    expect(
      VoiceRequestSchema.safeParse({ ...base, type: "dropped", reason: "voice-key-refused" })
        .success,
    ).toBe(false);
  });

  it("reach the offscreen page as a request with a voice, a Stop that names the request, or a question", () => {
    const contextId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const command = { type: "synthesize", requestId, text: "Hi", timeoutMs: 240_000 };
    const message = (next: object) => ({ target: "offscreen-voice", contextId, command: next });
    for (const next of [command, { ...command, voice: "Puck" }])
      expect(OffscreenVoiceRequestSchema.safeParse(message(next)).success).toBe(true);
    expect(OffscreenVoiceRequestSchema.safeParse(message({ ...command, voice: "" })).success).toBe(
      false,
    );
    expect(
      OffscreenVoiceRequestSchema.safeParse(message({ type: "stop", requestId })).success,
    ).toBe(true);
    // A Stop for no request in particular could close another call.
    expect(OffscreenVoiceRequestSchema.safeParse(message({ type: "stop" })).success).toBe(false);
    expect(
      OffscreenVoiceRequestSchema.safeParse(message({ type: "stop", requestId, text: "Hi" }))
        .success,
    ).toBe(false);
    expect(OffscreenVoiceRequestSchema.safeParse(message({ type: "busy" })).success).toBe(true);
  });
});

describe("the offscreen page asking for a connection", () => {
  it("names its own document and the request, and nothing else", () => {
    const ask = {
      target: "voice-owner",
      type: "connection",
      contextId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
    };
    expect(VoiceOwnerRequestSchema.safeParse(ask).success).toBe(true);
    expect(VoiceOwnerRequestSchema.safeParse({ ...ask, requestId: "latest" }).success).toBe(false);
    expect(VoiceOwnerRequestSchema.safeParse({ ...ask, all: true }).success).toBe(false);
    // The reply is a whole connection; the page asks for one by id, never for the slot.
    expect(VoiceOwnerRequestSchema.safeParse({ ...ask, type: "slot" }).success).toBe(false);
  });

  it("says a call finished with its file name, format and size, and nothing else", () => {
    const finished = {
      target: "voice-owner",
      type: "finished",
      contextId: crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      audio: { name: `${crypto.randomUUID()}.wav`, format: "wav", bytes: 10 },
    };
    expect(VoiceOwnerRequestSchema.safeParse(finished).success).toBe(true);
    // Every open extension page hears it: no key, no words.
    for (const extra of [{ apiKey: "fake-key" }, { text: "Hi" }, { connection: google }])
      expect(VoiceOwnerRequestSchema.safeParse({ ...finished, ...extra }).success).toBe(false);
    expect(
      VoiceOwnerRequestSchema.safeParse({ ...finished, audio: undefined }).success,
      "a finished call names its file",
    ).toBe(false);
  });
});

describe("a draft with no key", () => {
  const withoutKey = <T extends { apiKey: string }>({ apiKey: _, ...rest }: T) => rest;

  it("is a connection whose key may be left out, to keep the saved one", () => {
    const noKey = withoutKey(google);
    expect(VoiceDraftSchema.parse(noKey)).toEqual(noKey);
    expect(VoiceDraftSchema.parse(google)).toEqual(google);
    const serverNoKey = withoutKey(custom);
    expect(VoiceDraftSchema.parse(serverNoKey)).toEqual(serverNoKey);
    // A Google key that is typed must still be a key, and the rest of the rules still hold.
    expect(VoiceDraftSchema.safeParse({ ...google, apiKey: " " }).success).toBe(false);
    expect(VoiceDraftSchema.safeParse({ ...noKey, voice: "   " }).success).toBe(false);
    expect(
      VoiceDraftSchema.safeParse({ ...serverNoKey, baseUrl: "http://a.example" }).success,
    ).toBe(false);
  });

  it("is what a save takes, and a save with a key still parses", () => {
    const noKey = withoutKey(google);
    for (const connection of [google, noKey])
      expect(
        VoiceRequestSchema.safeParse({
          target: "voice",
          type: "save-connection",
          connection,
          remember: false,
        }).success,
      ).toBe(true);
  });
});

describe("an intent to make a line's voice", () => {
  const job: VoiceLocalJob = {
    requestId: crypto.randomUUID(),
    recordingId: crypto.randomUUID(),
    lineId: crypto.randomUUID(),
    textHash: "a".repeat(64),
    provider: "google",
    providerName: "Google Gemini",
    model: "gemini-3.8-flash-tts",
    voice: "Kore",
    connectionId: crypto.randomUUID(),
    status: "sending",
    error: null,
    stopRequested: false,
    audio: null,
    lengthMs: null,
    clipId: null,
    previousAudioId: null,
    createdAt: 0,
  };

  it("says why it failed exactly when it failed, and holds a reply only while one waits", () => {
    expect(VoiceLocalJobSchema.safeParse(job).success).toBe(true);
    expect(VoiceLocalJobSchema.safeParse({ ...job, status: "failed" }).success).toBe(false);
    expect(
      VoiceLocalJobSchema.safeParse({ ...job, status: "failed", error: "voice-lost" }).success,
    ).toBe(true);
    expect(VoiceLocalJobSchema.safeParse({ ...job, error: "voice-lost" }).success).toBe(false);
    const audio = { name: `${crypto.randomUUID()}.wav`, format: "wav", bytes: 10 };
    expect(VoiceLocalJobSchema.safeParse({ ...job, status: "ready", audio }).success).toBe(true);
    expect(VoiceLocalJobSchema.safeParse({ ...job, audio }).success).toBe(false);
  });

  it("holds no key and no words, and nothing else", () => {
    expect(VoiceLocalJobSchema.safeParse({ ...job, apiKey: "k" }).success).toBe(false);
    expect(VoiceLocalJobSchema.safeParse({ ...job, text: "Hi" }).success).toBe(false);
  });

  it("owns the clip it made, and no other", () => {
    const made = (patch: Partial<NonNullable<NarrationLine["audio"]>> = {}): NarrationLine => ({
      id: job.lineId,
      text: "Hi",
      startMs: 0,
      captionMs: null,
      journalId: null,
      audio: {
        id: crypto.randomUUID(),
        origin: "generated",
        durationMs: 1_000,
        bytes: 5,
        spokenText: "Hi",
        voiceName: "Kore",
        provider: "google",
        requestId: job.requestId,
        ...patch,
      },
    });
    expect(matchingVoiceAudio(made(), job)?.requestId).toBe(job.requestId);
    expect(matchingVoiceAudio(made({ requestId: crypto.randomUUID() }), job)).toBeNull();
    expect(matchingVoiceAudio(made({ provider: "custom" }), job)).toBeNull();
    expect(matchingVoiceAudio(made({ voiceName: "Puck" }), job)).toBeNull();
    expect(matchingVoiceAudio({ ...made(), audio: null }, job)).toBeNull();
    expect(matchingVoiceAudio(undefined, job)).toBeNull();
  });
});

describe("the name of a file that holds a voice", () => {
  it("follows what the audio really is", () => {
    expect(voiceExtension("audio/wav")).toBe("wav");
    expect(voiceExtension("audio/mpeg")).toBe("mp3");
    expect(voiceExtension("audio/ogg")).toBe("opus");
    expect(voiceExtension("audio/x-m4a")).toBeNull();
    expect(voiceExtension("")).toBeNull();
  });
});
