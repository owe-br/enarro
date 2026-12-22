// Own-voice cases for narration-browser-proof.ts. A loopback server stands in for the speech
// provider: it answers the OpenAI wire (a binary reply), the Gemini wire (JSON with a base64 WAV)
// and the ElevenLabs wire (a voice list and a binary WAV), plus the ways a provider fails. The whole chain runs for real: Settings, the editor, the
// background, the offscreen page, ProviderKit, OPFS, the decoder, IndexedDB and the export. No
// provider, no real key, no paid call.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { ALL_FORMATS, BufferSource, Input } from "mediabunny";
import { TargetType, type Browser, type CDPSession, type Page, type Target } from "puppeteer-core";
import { z } from "zod";
import {
  NarrationExportStatusSchema,
  NarrationProjectSchema,
  type NarrationProject,
} from "../apps/extension/src/shared/narration.ts";
import {
  VOICE_SLOT_KEY,
  VoiceLocalJobsSchema,
  VoiceSettingsSchema,
  voiceJobsKey,
  type VoiceError,
  type VoiceLocalJob,
} from "../apps/extension/src/shared/voice.ts";
import { PROVIDERS } from "../apps/extension/src/shared/providers.ts";
import narrationEn from "../apps/extension/src/i18n/narration/en.json";
import providersEn from "../apps/extension/src/i18n/providers/en.json";
import { filled, savePreferences } from "./proof-helpers.ts";
import { subtitles } from "./narration-subtitles.ts";

// ---------- The speech provider on loopback ----------

type Shape = "openai" | "gemini" | "elevenlabs" | "deepgram";
type SpeechMode =
  | "ok"
  | "unauthorized"
  | "limit"
  | "no-model"
  | "no-voice"
  | "in-band"
  | "empty"
  | "oversize"
  | "incomplete"
  | "hold"
  | "drop"
  | "long";
type SpeechAudio = "mp3" | "wav";

interface SpeechCall {
  shape: Shape;
  mode: SpeechMode;
  /** The path and query the request went to. */
  path: string;
  /** The key came in the header this wire uses, and only there. */
  keyInHeaderOnly: boolean;
  body: unknown;
  /** The client closed the connection before the reply was whole. */
  aborted: boolean;
  /** Bytes of an endless reply that left the server. */
  sentBytes: number;
}

/** Words a vendor might put in an error. They echo the text and must never reach a person. */
const VENDOR_WORDS = "VENDOR-WORDS-NEVER-SHOWN";
const GOOGLE = "https://generativelanguage.googleapis.com";
const GOOGLE_NAME = PROVIDERS.google.name;
const ELEVENLABS = "https://api.elevenlabs.io";
const DEEPGRAM = "https://api.deepgram.com";
/** One voice of each family, and one in a language Enarro does not speak, which stays off the list. */
const DEEPGRAM_VOICES = {
  v1: [{ canonical_name: "aura-2-proof-en", name: "Proof Aura", languages: ["en", "en-US"] }],
  v2: [
    { canonical_name: "flux-proof-pt", name: "Proof Bianca", languages: ["pt", "pt-BR"] },
    { canonical_name: "flux-proof-de", name: "Proof Anke", languages: ["de", "de-DE"] },
  ],
};
/**
 * The voices the made-up ElevenLabs account has. Ada's sample is https and reaches the page;
 * Ben's is plain http, so it is dropped and Ben has no sample button.
 */
const ELEVENLABS_VOICES = [
  {
    voice_id: "proof-voice-ada",
    name: "Proof Ada",
    verified_languages: [{ language: "en" }],
    preview_url: "https://samples.invalid/proof-voice-ada.mp3",
  },
  {
    voice_id: "proof-voice-ben",
    name: "Proof Ben",
    verified_languages: [{ language: "en" }],
    preview_url: "http://samples.invalid/proof-voice-ben.mp3",
  },
] as const;
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, x-goog-api-key, xi-api-key",
  "access-control-allow-methods": "GET, POST",
  "access-control-expose-headers": "content-length, content-type",
  "cache-control": "no-store",
};

/** A 24 kHz mono 16-bit WAV, the format Gemini answers with. */
function tone(seconds: number): Uint8Array<ArrayBuffer> {
  const rate = 24_000;
  const frames = Math.round(seconds * rate);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i));
  };
  tag(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++)
    view.setInt16(44 + i * 2, Math.round(Math.sin((i / rate) * 2 * Math.PI * 330) * 6000), true);
  return bytes;
}

const MP3_FRAME_BYTES = 417;
const MP3_FRAME_SAMPLES = 1152;
const MP3_RATE = 44_100;
/** Silent MPEG-1 Layer III frames (44.1 kHz, 128 kbit/s). Chrome cannot encode MP3, so it is built by hand. */
function silentMp3(frames: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(frames * MP3_FRAME_BYTES);
  for (let i = 0; i < frames; i++) bytes.set([0xff, 0xfb, 0x90, 0x00], i * MP3_FRAME_BYTES);
  return bytes;
}
const mp3Frames = (seconds: number) => Math.ceil((seconds * MP3_RATE) / MP3_FRAME_SAMPLES);
/** What the frames hold, before any decoder padding. */
const mp3Seconds = (seconds: number) => (mp3Frames(seconds) * MP3_FRAME_SAMPLES) / MP3_RATE;

/** The reply Gemini's Interactions route gave on 2026-11-03, with the audio inline. */
function geminiReply(wav: Uint8Array, status = "completed", withAudio = true) {
  const outputTokens = Math.round(((wav.length - 44) / 48_000) * 25);
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  return {
    status,
    usage: {
      total_tokens: 4 + outputTokens,
      total_input_tokens: 4,
      input_tokens_by_modality: [{ modality: "text", tokens: 4 }],
      total_cached_tokens: 0,
      total_output_tokens: outputTokens,
      output_tokens_by_modality: [{ modality: "audio", tokens: outputTokens }],
      total_tool_use_tokens: 0,
      total_thought_tokens: 0,
      initial_input_tokens: 3,
    },
    created: now,
    updated: now,
    service_tier: "standard",
    steps: [
      {
        content: withAudio
          ? [
              {
                data: Buffer.from(wav).toString("base64"),
                mime_type: "audio/wav",
                type: "audio",
              },
            ]
          : [],
        type: "model_output",
      },
    ],
    object: "interaction",
    model: "gemini-3.8-flash-tts",
  };
}

const OpenAiBodySchema = z.object({ input: z.string() });
/** ElevenLabs and Deepgram both take the words as `text`. */
const TextBodySchema = z.object({ text: z.string() });
const GeminiBodySchema = z.object({
  input: z.array(z.object({ content: z.array(z.object({ text: z.string() })) })),
});

export function createSpeechFixture() {
  const key = `proof-voice-key-${crypto.randomUUID().replaceAll("-", "")}`;
  const calls: SpeechCall[] = [];
  /** Each read of the ElevenLabs voice list: whether the key came in its header and only there. */
  const voiceLists: boolean[] = [];
  /** The same, for each of the two Deepgram catalogs. */
  const deepgramLists: boolean[] = [];
  const unexpected: string[] = [];
  let preflights = 0;
  let mode: SpeechMode = "ok";
  let audio: SpeechAudio = "mp3";
  let seconds = 1.5;
  let releaseHold: () => void = () => undefined;

  /** A body that never ends. The client has to stop reading by itself. */
  function endless(call: SpeechCall, head: string, tail: string): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    const filler = new Uint8Array(1024 * 1024).fill(0x41);
    let started = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!started) {
          started = true;
          controller.enqueue(encoder.encode(head));
          return;
        }
        if (call.sentBytes > 256 * filler.length) {
          controller.enqueue(encoder.encode(tail));
          controller.close();
          return;
        }
        call.sentBytes += filler.length;
        controller.enqueue(filler);
      },
      cancel() {
        call.aborted = true;
      },
    });
  }

  /** Headers go out and the socket then dies, so the client sees a lost connection, not a status. */
  function dropped(): ReadableStream<Uint8Array> {
    let sent = false;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));
          await sleep(30);
          return;
        }
        controller.error(new Error("The proof server dropped the socket on purpose"));
      },
    });
  }

  async function answer(shape: Shape, call: SpeechCall, text: string): Promise<Response> {
    const echo = `Could not read "${text}". ${VENDOR_WORDS}`;
    if (shape === "elevenlabs") {
      // The body ElevenLabs sends today for a voice id the account does not have.
      if (mode === "no-voice")
        return Response.json(
          {
            detail: {
              type: "not_found",
              code: "voice_not_found",
              status: "voice_not_found",
              message: echo,
              request_id: crypto.randomUUID(),
            },
          },
          { status: 404, headers: cors },
        );
      if (mode === "ok")
        return new Response(tone(seconds), { headers: { ...cors, "content-type": "audio/wav" } });
      unexpected.push(`ElevenLabs answer for ${mode}`);
      return new Response(null, { status: 500, headers: cors });
    }
    if (shape === "deepgram") {
      if (mode === "ok")
        return new Response(tone(seconds), { headers: { ...cors, "content-type": "audio/wav" } });
      unexpected.push(`Deepgram answer for ${mode}`);
      return new Response(null, { status: 500, headers: cors });
    }
    const failure = (status: number, openai: object, google: object) =>
      Response.json(shape === "openai" ? { error: openai } : { error: google }, {
        status,
        headers: cors,
      });
    switch (mode) {
      case "ok":
      case "long": {
        const length = mode === "long" ? 190 : seconds;
        if (shape === "gemini") return Response.json(geminiReply(tone(length)), { headers: cors });
        const body = audio === "wav" ? tone(length) : silentMp3(mp3Frames(length));
        return new Response(body, {
          headers: { ...cors, "content-type": audio === "wav" ? "audio/wav" : "audio/mpeg" },
        });
      }
      case "unauthorized":
        return failure(
          401,
          { message: echo, type: "invalid_request_error", code: "invalid_api_key" },
          { code: 401, message: echo, status: "UNAUTHENTICATED" },
        );
      case "limit":
        return failure(
          429,
          { message: echo, type: "rate_limit_exceeded", code: "rate_limit_exceeded" },
          { code: 429, message: echo, status: "RESOURCE_EXHAUSTED" },
        );
      case "no-model":
        return failure(
          404,
          {
            message: `The model does not exist. ${echo}`,
            type: "invalid_request_error",
            code: "model_not_found",
          },
          { code: 404, message: `models/x is not found. ${echo}`, status: "NOT_FOUND" },
        );
      case "in-band":
        // A 200 that holds an error: some gateways answer like this.
        return shape === "openai"
          ? Response.json(
              { error: { message: echo, type: "insufficient_quota", code: "insufficient_quota" } },
              { headers: cors },
            )
          : Response.json(
              { error: { code: 429, message: echo, status: "RESOURCE_EXHAUSTED" } },
              { headers: cors },
            );
      case "empty":
        return shape === "openai"
          ? new Response(new Uint8Array(), { headers: { ...cors, "content-type": "audio/mpeg" } })
          : Response.json(geminiReply(tone(1), "completed", false), { headers: cors });
      case "incomplete":
        // Gemini cut the clip short: it says so and bills what it made.
        return Response.json(geminiReply(tone(0.2), "incomplete"), { headers: cors });
      case "oversize":
        return new Response(
          endless(
            call,
            shape === "openai"
              ? "ÿû\u0090\u0000"
              : '{"status":"completed","steps":[{"type":"model_output","content":[{"type":"audio","mime_type":"audio/wav","data":"',
            '"}]}]}',
          ),
          {
            headers: {
              ...cors,
              "content-type": shape === "openai" ? "audio/mpeg" : "application/json",
            },
          },
        );
      case "drop":
        return new Response(dropped(), { headers: { ...cors, "content-type": "audio/mpeg" } });
      case "hold": {
        await new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
        if (call.aborted) return new Response(null, { status: 499, headers: cors });
        return shape === "gemini"
          ? Response.json(geminiReply(tone(seconds)), { headers: cors })
          : new Response(silentMp3(mp3Frames(seconds)), {
              headers: { ...cors, "content-type": "audio/mpeg" },
            });
      }
      case "no-voice":
        // Only ElevenLabs has voices of an account, above.
        unexpected.push(`${shape} answer for no-voice`);
        return new Response(null, { status: 500, headers: cors });
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "OPTIONS") {
        preflights++;
        return new Response(null, { status: 204, headers: cors });
      }
      const onlyInHeader = (carrier: string, wanted: string, raw: string) =>
        request.headers.get(carrier) === wanted &&
        !request.url.includes(key) &&
        !raw.includes(key) &&
        [...request.headers].every(([name, value]) => name === carrier || !value.includes(key));
      if (request.method === "GET" && url.pathname === "/elevenlabs/v2/voices") {
        const keyed = onlyInHeader("xi-api-key", key, "");
        voiceLists.push(keyed);
        if (!keyed)
          return Response.json(
            { detail: { status: "invalid_api_key" } },
            { status: 401, headers: cors },
          );
        return Response.json({ voices: ELEVENLABS_VOICES, has_more: false }, { headers: cors });
      }
      if (request.method === "GET" && url.pathname === "/elevenlabs/v1/models") {
        const keyed = onlyInHeader("xi-api-key", key, "");
        if (!keyed)
          return Response.json(
            { detail: { status: "invalid_api_key" } },
            { status: 401, headers: cors },
          );
        return Response.json(
          [
            {
              model_id: "eleven_multilingual_v2",
              name: "Eleven Multilingual v2",
              can_do_text_to_speech: true,
              languages: [{ language_id: "en" }],
            },
          ],
          { headers: cors },
        );
      }
      const catalog = /^\/deepgram\/(v1|v2)\/models$/.exec(url.pathname)?.[1];
      if (request.method === "GET" && (catalog === "v1" || catalog === "v2")) {
        deepgramLists.push(onlyInHeader("authorization", `Token ${key}`, ""));
        return Response.json({ tts: DEEPGRAM_VOICES[catalog] }, { headers: cors });
      }
      if (request.method === "GET" && url.pathname === "/google/v1beta/models") {
        const keyed = onlyInHeader("x-goog-api-key", key, "");
        if (!keyed)
          return Response.json(
            { error: { message: "bad key", status: "UNAUTHENTICATED" } },
            { status: 401, headers: cors },
          );
        return Response.json(
          {
            models: [
              {
                name: "models/gemini-3.8-flash-tts",
                displayName: "Gemini 3.8 Flash TTS",
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          },
          { headers: cors },
        );
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "proof-voice-model" }] }, { headers: cors });
      }
      const shape: Shape | null =
        url.pathname === "/v1/audio/speech"
          ? "openai"
          : url.pathname === "/google/v1beta/interactions"
            ? "gemini"
            : url.pathname.startsWith("/elevenlabs/v1/text-to-speech/")
              ? "elevenlabs"
              : url.pathname === "/deepgram/v2/speak"
                ? "deepgram"
                : null;
      if (!shape || request.method !== "POST") {
        unexpected.push(`${request.method} ${url.pathname}`);
        return new Response(null, { status: 404, headers: cors });
      }
      const raw = await request.text();
      const body: unknown = JSON.parse(raw);
      const carrier = {
        openai: "authorization",
        gemini: "x-goog-api-key",
        elevenlabs: "xi-api-key",
        deepgram: "authorization",
      }[shape];
      const scheme = { openai: "Bearer ", gemini: "", elevenlabs: "", deepgram: "Token " }[shape];
      const wanted = scheme + key;
      const call: SpeechCall = {
        shape,
        mode,
        path: url.pathname + url.search,
        keyInHeaderOnly: onlyInHeader(carrier, wanted, raw),
        body,
        aborted: false,
        sentBytes: 0,
      };
      calls.push(call);
      request.signal.addEventListener("abort", () => {
        call.aborted = true;
        releaseHold();
      });
      const text =
        shape === "openai"
          ? OpenAiBodySchema.parse(body).input
          : shape === "elevenlabs" || shape === "deepgram"
            ? TextBodySchema.parse(body).text
            : (GeminiBodySchema.parse(body).input[0]?.content[0]?.text ?? "");
      return answer(shape, call, text);
    },
  });

  return {
    key,
    origin: server.url.origin,
    calls,
    voiceLists,
    deepgramLists,
    unexpected,
    get preflights() {
      return preflights;
    },
    /** Change how the next requests are answered. */
    set(next: { mode?: SpeechMode; audio?: SpeechAudio; seconds?: number }) {
      mode = next.mode ?? mode;
      audio = next.audio ?? audio;
      seconds = next.seconds ?? seconds;
    },
    /** Let a held request answer. */
    release() {
      releaseHold();
    },
    stop: () => server.stop(true),
  };
}
export type SpeechFixture = ReturnType<typeof createSpeechFixture>;

// ---------- The proof ----------

const words = [
  "Open the settings page.",
  "Click the Billing tab.",
  "Check the plan name.",
  "Press Save to finish.",
] as const;
const starts = [0.5, 2.2, 3.4, 5] as const;
const CUSTOM_VOICE = "nova";
const CUSTOM_MODEL = "tts-proof";

const HookSchema = z.object({
  events: z.array(z.string()),
  replies: z.array(z.string()),
});
const SnapshotSchema = z.object({
  dom: z.string(),
  local: z.string(),
  session: z.string(),
  web: z.string(),
  database: z.string(),
  holdsSlot: z.boolean(),
});

/** The English words of each way a voice ends badly, as the editor writes them. */
const problemWords = {
  "voice-key-refused": providersEn.voiceKeyRefused,
  "voice-limit": providersEn.voiceLimit,
  "voice-model": providersEn.voiceModel,
  "voice-unknown-voice": providersEn.voiceUnknownVoice,
  "voice-rejected": providersEn.voiceRejected,
  "voice-secret": providersEn.voiceSecret,
  "voice-permission": providersEn.permissionDenied,
  "voice-bad-audio": narrationEn.ownBadAudio,
  "voice-lost": narrationEn.ownLost,
  "voice-unreachable": providersEn.voiceUnreachable,
  "voice-stopped": narrationEn.ownStopped,
  "voice-too-long": narrationEn.ownTooLong,
} as const satisfies Partial<Record<VoiceError, string>>;

interface Scenario {
  mode: SpeechMode;
  /** The closed code the editor keeps, or "ready" for a clip that lands. */
  outcome: keyof typeof problemWords | "ready";
}

export async function runVoiceProof(options: {
  browser: Browser;
  page: Page;
  id: string;
  cache: string;
  fixture: SpeechFixture;
  sampleOnly?: boolean;
  source: { id: string };
  report: Record<string, unknown>;
  pageErrors: string[];
  mark: (phase: string) => void;
  click: (selector: string, target?: Page) => Promise<void>;
}) {
  const { browser, page, id, cache, fixture, source, report, pageErrors, mark, click } = options;
  const key = fixture.key;
  const baseUrl = `chrome-extension://${id}/library.html`;
  const offscreenUrl = `chrome-extension://${id}/offscreen.html`;
  const logs: string[] = [];
  const cases: Record<string, unknown>[] = [];
  const customProvider = new URL(fixture.origin).host;
  const sweeps: Record<string, unknown>[] = [];
  const started = Date.now();
  const step = (what: string) =>
    console.log(`  ${Math.round((Date.now() - started) / 1000)} s ${what}`);

  // ----- small helpers -----

  async function until<T>(
    label: string,
    read: () => Promise<T | false | null | undefined> | T | false | null | undefined,
    timeoutMs = 20_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await read();
      if (value) return value;
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await sleep(100);
    }
  }
  const textOf = (selector: string) =>
    page.$eval(selector, (element) => element.textContent.trim()).catch(() => null);
  async function shot(name: string) {
    await page.bringToFront();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${cache}/${name}.png`, fullPage: true });
  }
  const line = (n: number, part = "") => `.narration-line:nth-child(${n}) ${part}`.trim();
  const field = (n: number, name: "text" | "start") => line(n, `[data-field="narration-${name}"]`);

  // ----- the page: a record of what it asked and what it was told -----

  page.on("console", (message) => logs.push(`page: ${message.text()}`));
  await page.evaluateOnNewDocument(() => {
    const proof = { events: [] as string[], replies: [] as string[], allow: true };
    Reflect.set(window, "__voiceProof", proof);
    Reflect.set(chrome.permissions, "request", (query: chrome.permissions.Permissions) => {
      proof.events.push(`permission ${(query.origins ?? []).join(",")}`);
      return Promise.resolve(proof.allow);
    });
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    Reflect.set(chrome.runtime, "sendMessage", async (message: unknown) => {
      const kind =
        typeof message === "object" && message !== null
          ? `${String(Reflect.get(message, "target"))}/${String(Reflect.get(message, "type"))}`
          : "?";
      proof.events.push(`message ${kind}`);
      const answer: unknown = await Reflect.apply(send, chrome.runtime, [message]);
      proof.replies.push(JSON.stringify(answer) || "none");
      return answer;
    });
    chrome.runtime.onMessage.addListener((message: unknown) => {
      proof.replies.push(`broadcast ${JSON.stringify(message) || "none"}`);
      return false;
    });
  });
  const hook = async () =>
    HookSchema.parse(await page.evaluate((): unknown => Reflect.get(window, "__voiceProof")));
  async function resetEvents() {
    await page.evaluate(() => {
      const events: unknown = Reflect.get(Reflect.get(window, "__voiceProof") as object, "events");
      if (Array.isArray(events)) events.length = 0;
    });
  }
  async function allowPermission(allow: boolean) {
    await page.evaluate((allow) => {
      Reflect.set(Reflect.get(window, "__voiceProof") as object, "allow", allow);
    }, allow);
  }

  // ----- the service worker: Chrome ends it when idle, and a new one has no stub -----

  const watched = new WeakSet<Target>();
  async function liveWorker() {
    // Any message starts a worker that was ended.
    await page.evaluate(() => chrome.runtime.sendMessage({ target: "voice", type: "settings" }));
    const target = await browser.waitForTarget(
      (candidate) =>
        candidate.type() === TargetType.SERVICE_WORKER &&
        candidate.url().startsWith(`chrome-extension://${id}/`),
      { timeout: 30_000 },
    );
    const worker = await target.worker();
    assert(worker);
    if (!watched.has(target)) {
      watched.add(target);
      worker.on("console", (message) => {
        logs.push(`worker: ${message.text()}`);
        if (message.type() === "error") pageErrors.push(`worker: ${message.text()}`);
      });
    }
    // Headless Chrome cannot hold optional host access, and the proof answers the prompt itself.
    // The worker reads the voice lists, so those two hosts go to the loopback server.
    await worker.evaluate(
      (hosts) => {
        if (Reflect.get(chrome.permissions.contains, "stub") === true) return;
        const granted = () => Promise.resolve(true);
        Reflect.set(granted, "stub", true);
        Reflect.set(chrome.permissions, "contains", granted);
        const native = globalThis.fetch.bind(globalThis);
        Reflect.set(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const host = hosts.find(({ from }) => url.startsWith(from));
          return native(host ? host.to + url.slice(host.from.length) : input, init);
        });
      },
      [
        { from: `${ELEVENLABS}/`, to: `${fixture.origin}/elevenlabs/` },
        { from: `${DEEPGRAM}/`, to: `${fixture.origin}/deepgram/` },
      ],
    );
    return { target, worker };
  }

  // ----- the offscreen page: the call runs here, so the Gemini host is answered from here -----

  let offscreen: { target: Target; session: CDPSession } | null = null;
  const offscreenRequests: string[] = [];
  async function attachOffscreen() {
    // This message makes sure the page exists.
    await page.evaluate(() =>
      chrome.runtime.sendMessage({ target: "narration-export", type: "status" }),
    );
    const target = await browser.waitForTarget((candidate) => candidate.url() === offscreenUrl, {
      timeout: 20_000,
    });
    if (offscreen?.target === target) return offscreen.session;
    const session = await target.createCDPSession();
    await session.send("Runtime.enable");
    await session.send("Network.enable");
    session.on("Runtime.exceptionThrown", (event) =>
      pageErrors.push(`offscreen: ${JSON.stringify(event.exceptionDetails)}`),
    );
    session.on("Runtime.consoleAPICalled", (event) =>
      logs.push(
        `offscreen: ${event.args.map((arg) => String(arg.value ?? arg.description ?? "")).join(" ")}`,
      ),
    );
    session.on("Network.requestWillBeSent", ({ request }) => {
      if (request.method === "POST") offscreenRequests.push(request.url);
    });
    // The extension passes no base URL for these providers, so the kit calls the real hosts.
    // This sends the three hosts to the loopback server and keeps what the page asked for.
    await session.send("Runtime.evaluate", {
      expression: `(() => {
        if (globalThis.voiceProof) return;
        const native = globalThis.fetch.bind(globalThis);
        const seen = [];
        globalThis.voiceProof = { seen };
        globalThis.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          seen.push({ url, method: init && init.method, redirect: init && init.redirect });
          const google = ${JSON.stringify(GOOGLE)} + "/";
          const eleven = ${JSON.stringify(ELEVENLABS)} + "/";
          const deepgram = ${JSON.stringify(DEEPGRAM)} + "/";
          const local = ${JSON.stringify(fixture.origin)};
          const to = url.startsWith(google)
            ? local + "/google/" + url.slice(google.length)
            : url.startsWith(eleven)
              ? local + "/elevenlabs/" + url.slice(eleven.length)
              : url.startsWith(deepgram)
                ? local + "/deepgram/" + url.slice(deepgram.length)
                : input;
          return native(to, init);
        };
      })()`,
    });
    offscreen = { target, session };
    return session;
  }
  const SeenSchema = z.array(
    z.object({ url: z.string(), method: z.string().optional(), redirect: z.string().optional() }),
  );
  async function offscreenSeen() {
    assert(offscreen);
    const result = await offscreen.session.send("Runtime.evaluate", {
      expression: "JSON.stringify(globalThis.voiceProof.seen)",
      returnByValue: true,
    });
    return SeenSchema.parse(JSON.parse(z.string().parse(result.result.value)));
  }

  // ----- what is stored -----

  const recordingIds: { value: string } = { value: "" };
  async function voiceJobs(): Promise<VoiceLocalJob[]> {
    const jobKey = voiceJobsKey(recordingIds.value);
    return VoiceLocalJobsSchema.parse(
      (await page.evaluate((jobKey) => chrome.storage.local.get(jobKey), jobKey))[jobKey] ?? [],
    );
  }
  async function project(): Promise<NarrationProject> {
    return NarrationProjectSchema.parse(
      await page.evaluate(
        (recordingId) =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open("enarro-recordings");
            open.onerror = () => reject(new Error("Fixture database failed"));
            open.onsuccess = () => {
              const db = open.result;
              const tx = db.transaction("narration");
              const get = tx.objectStore("narration").get(recordingId);
              tx.oncomplete = () => {
                resolve(get.result);
                db.close();
              };
              tx.onabort = () => reject(new Error("Fixture read failed"));
            };
          }),
        recordingIds.value,
      ),
    );
  }

  /** Everything a person's page, or anything else on this device, could read back. No key in any of it. */
  async function sweep(label: string, expectSlot: boolean) {
    const snapshot = SnapshotSchema.parse(
      await page.evaluate(async (slot) => {
        const withoutSlot = async (area: chrome.storage.StorageArea) => {
          const rows = await area.get(null);
          return Object.fromEntries(Object.entries(rows).filter(([name]) => name !== slot));
        };
        const read = (store: string) =>
          new Promise<unknown[]>((resolve, reject) => {
            const open = indexedDB.open("enarro-recordings");
            open.onerror = () => reject(new Error("Fixture database failed"));
            open.onsuccess = () => {
              const db = open.result;
              const tx = db.transaction(store);
              const all = tx.objectStore(store).getAll();
              tx.oncomplete = () => {
                resolve(all.result);
                db.close();
              };
              tx.onabort = () => reject(new Error("Fixture read failed"));
            };
          });
        const inputs = [...document.querySelectorAll("input, textarea")].map((input) =>
          input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
            ? input.value
            : "",
        );
        return {
          dom: document.documentElement.outerHTML + inputs.join("\n"),
          // All of local storage, the slot included: a key that was not remembered is not there.
          local: JSON.stringify(await chrome.storage.local.get(null)),
          // The session minus the slot: chat entries, runs and the rest hold no key.
          session: JSON.stringify(await withoutSlot(chrome.storage.session)),
          web: JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
          database: JSON.stringify([
            await read("narration"),
            await read("journal"),
            await read("runs"),
            await read("recordings"),
          ]),
          holdsSlot: slot in (await chrome.storage.session.get(slot)),
        };
      }, VOICE_SLOT_KEY),
    );
    const { replies } = await hook();
    // The command that starts a call names the request and holds no key, because Chrome delivers a
    // runtime message to every open extension page. The key travels only in the reply to the
    // offscreen page's own question, which no other page receives. So no message the page was told
    // carries it at all, the broadcasts included.
    const heardKey = replies.filter((reply) => reply.includes(key));
    assert.equal(heardKey.length, 0, `${label}: a message the page was told carries the voice key`);
    const readable = {
      page: snapshot.dom,
      "local storage": snapshot.local,
      "session storage": snapshot.session,
      "window storage": snapshot.web,
      database: snapshot.database,
      "messages the page was told": replies.join("\n"),
      "console output": logs.join("\n"),
    };
    for (const [where, text] of Object.entries(readable))
      assert(!text.includes(key), `${label}: the voice key is in ${where}`);
    // The key lives in the session unless the person chose to remember it. It is never in local storage here.
    assert(!snapshot.local.includes(VOICE_SLOT_KEY), `${label}: the slot is in local storage`);
    assert.equal(snapshot.holdsSlot, expectSlot, `${label}: session slot`);
    const result = {
      label,
      repliesSeen: replies.length,
      messagesHeardWithKey: heardKey.length,
      logLines: logs.length,
    };
    sweeps.push(result);
    step(`checked for the key: ${label}`);
    return result;
  }

  // ----- Settings, Voice -----

  async function openSettings() {
    await page.goto(`${baseUrl}#settings/voice`);
    await page.waitForSelector('select[name="voice-provider"]');
  }
  const notice = () => textOf("p[role='status'].feedback");
  async function waitForNotice(expected: string) {
    await until(`the notice "${expected}"`, async () => (await notice()) === expected);
  }
  async function connect(way: "google" | "custom") {
    await page.waitForSelector('select[name="voice-provider"]');
    await page.select('select[name="voice-provider"]', way);
    await page.waitForSelector("form.settings-form");
    if (way === "custom") {
      await page.type('[id$="-baseUrl"]', `${fixture.origin}/v1`);
      await page.type('[id$="-apiKey"]', key);
      await page.type('[id$="-model"]', CUSTOM_MODEL);
      await page.type('[id$="-voice"]', CUSTOM_VOICE);
    } else {
      await page.type('[id$="-apiKey"]', key);
      await page.type('[id$="-model"]', "gemini-3.8-flash-tts");
    }
    await resetEvents();
    await page.click('form.settings-form button[type="submit"]');
    await waitForNotice(providersEn.voiceSavedNotice);
    const { events } = await hook();
    // Chrome's prompt comes first, once, for the provider's host and no other.
    const expectedOrigin = way === "custom" ? "http://127.0.0.1/*" : `${GOOGLE}/*`;
    assert.deepEqual(events.slice(0, 2), [
      `permission ${expectedOrigin}`,
      "message voice/save-connection",
    ]);
    assert.equal(events.filter((event) => event.startsWith("permission")).length, 1);
    const answer = z
      .object({ ok: z.literal(true), data: VoiceSettingsSchema })
      .parse(
        await page.evaluate(() =>
          chrome.runtime.sendMessage({ target: "voice", type: "settings" }),
        ),
      );
    const saved = answer.data;
    assert.equal(saved.hasKey, true);
    assert.equal(saved.remembered, false);
    assert.equal(saved.provider, way);
    // The page is told the provider, the model, the voice and whether a key exists. Never the key.
    assert.deepEqual(
      Object.keys(saved).sort(),
      way === "custom"
        ? ["baseUrl", "hasKey", "model", "provider", "remembered", "voice"]
        : ["hasKey", "model", "provider", "remembered", "voice"],
    );
  }

  async function tryVoice() {
    await resetEvents();
    await click(".voice-sample button");
  }

  // ----- the editor -----

  async function seedRecording(): Promise<string> {
    const recordingId = crypto.randomUUID();
    await page.evaluate(
      ({ sourceId, recordingId }) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("enarro-recordings");
          open.onerror = () => reject(new Error("Voice fixture storage failed"));
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction(["recordings", "chunks"], "readwrite");
            const chunk = tx.objectStore("chunks").get([sourceId, 0]);
            chunk.onsuccess = () => {
              const raw: unknown = chunk.result;
              if (
                !raw ||
                typeof raw !== "object" ||
                !("blob" in raw) ||
                !(raw.blob instanceof Blob)
              ) {
                tx.abort();
                return;
              }
              const now = Date.now();
              tx.objectStore("recordings").add({
                id: recordingId,
                title: "Voice proof",
                source: "tab",
                owner: "offscreen",
                language: "en",
                tabId: null,
                status: "complete",
                startedAt: now - 6000,
                updatedAt: now,
                endedAt: now,
                durationMs: 6000,
                bytes: raw.blob.size,
                chunks: 1,
                mimeType: raw.blob.type,
                width: 640,
                height: 360,
                error: null,
              });
              tx.objectStore("chunks").add({ recordingId, sequence: 0, blob: raw.blob });
            };
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onabort = () => {
              db.close();
              reject(new Error("Voice fixture seed failed"));
            };
          };
        }),
      { sourceId: source.id, recordingId },
    );
    return recordingId;
  }
  /**
   * Put words in a field the way the browser does when a person types them: the value and one input
   * event. Typing key by key is slow on a page that holds a video, and it adds nothing here.
   */
  async function setField(selector: string, value: string) {
    await page.$eval(
      selector,
      (element, value) => {
        if (!(element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement))
          throw new Error("Missing field");
        const prototype =
          element instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        // The setter on the prototype is the one React does not track, so it sees the change. It runs on the field.
        // oxlint-disable-next-line typescript/unbound-method
        const set = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
        if (!set) throw new Error("A field without a value setter");
        set.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
      },
      value,
    );
  }
  /** A time field keeps what was typed until Enter or leaving it, like a person would. */
  async function setTime(selector: string, value: string) {
    await setField(selector, value);
    await page.$eval(selector, (element) =>
      element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
  }
  /** A new line lands at the playhead, so the video goes to the line's start first. */
  async function seek(seconds: number) {
    await page.waitForFunction(
      () => (document.querySelector<HTMLVideoElement>(".media video")?.readyState ?? 0) >= 1,
      { polling: 100 },
    );
    await page.$eval(
      ".media video",
      async (video, seconds) => {
        if (!(video instanceof HTMLVideoElement)) throw new Error("Missing video");
        video.currentTime = seconds;
        await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
      },
      seconds,
    );
  }
  /** The voice a line holds: its length on the line, the voice's name in its title. */
  async function voiceChip(n: number) {
    return page
      .$eval(line(n, ".line-voice"), (chip) => ({
        text: chip.textContent.trim(),
        title: chip.getAttribute("title"),
      }))
      .catch(() => null);
  }
  const secondsText = (ms: number) =>
    `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(ms / 1000)} s`;
  async function addedVoice(n: number, durationMs: number, voice: string) {
    const expected = {
      text: secondsText(durationMs),
      title: filled(narrationEn.generatedVoice, { voice }),
    };
    await until(`the added voice on line ${n}`, async () => {
      const chip = await voiceChip(n);
      return chip?.text === expected.text && chip.title === expected.title ? true : null;
    });
  }
  // Edits save on their own; Save shows only when they could not.
  async function saveDraft() {
    if (await page.$('[data-action="narration-save"]'))
      await click('[data-action="narration-save"]');
    await page.waitForFunction(
      () => document.querySelector(".narration-editor")?.getAttribute("data-dirty") === "false",
      { polling: 100 },
    );
  }
  async function placeLines(count: number) {
    for (let n = 1; n <= count; n++) {
      if (n > 1) {
        await seek(starts[n - 1] ?? 0);
        await click('[data-action="narration-add"]');
        await page.waitForSelector(line(n));
      }
      await setField(field(n, "text"), words[n - 1] ?? "");
      await setTime(field(n, "start"), String(starts[n - 1]));
    }
    await saveDraft();
  }

  async function lineId(n: number): Promise<string> {
    const found = await page.$eval(line(n), (element) => element.getAttribute("data-line-id"));
    assert(found);
    return found;
  }
  /** The state an own-voice request reached on a line, once the editor has nothing left to wait for. */
  async function settled(n: number, earlier: string | undefined) {
    const id = await lineId(n);
    return until(
      `line ${n} to settle`,
      async () => {
        const target = (await voiceJobs()).find((job) => job.lineId === id);
        // The record of an earlier press stays until this press replaces it.
        if (!target || target.requestId === earlier || target.status === "sending") return null;
        // A reply that is ready is added by the editor; wait for the clip.
        if (target.status === "ready" && !target.clipId) return null;
        return target;
      },
      30_000,
    );
  }
  const band = (n: number) => textOf(line(n, ".narration-own p"));

  /** One press of Generate voice: what it asked Chrome, how many requests reached the server. */
  async function press(n: number, scenario: Scenario, shape: Shape, label: string) {
    const id = await lineId(n);
    await liveWorker();
    await attachOffscreen();
    fixture.set({ mode: scenario.mode });
    const before = fixture.calls.length;
    const earlier = (await voiceJobs()).find((job) => job.lineId === id)?.requestId;
    await resetEvents();
    // A line with a voice offers Generate again in its menu instead of on the row.
    if (!(await page.$(line(n, '.line-tools > [data-action="narration-generate"]'))))
      await click(line(n, '[popovertarget^="line-menu-"]'));
    await click(line(n, '[data-action="narration-generate"]'));
    const job = await settled(n, earlier);
    const { events } = await hook();
    const calls = fixture.calls.slice(before);
    // One press, one request, and Chrome's prompt came before the message to the background.
    assert.equal(calls.length, 1, `${label}: requests for one press`);
    const call = calls[0];
    assert(call);
    assert.equal(call.shape, shape);
    assert(call.keyInHeaderOnly, `${label}: the key is only in the ${shape} header`);
    assert.equal(events.filter((event) => event.startsWith("permission")).length, 1, label);
    const asked = events.findIndex((event) => event.startsWith("permission"));
    assert(asked >= 0 && asked < events.indexOf("message voice/generate"), `${label}: order`);
    const result: Record<string, unknown> = { label, shape, mode: scenario.mode, requests: 1 };
    if (scenario.outcome === "ready") {
      assert.equal(job.status, "ready", `${label}: status`);
      assert(job.clipId, `${label}: the clip landed`);
    } else {
      assert.equal(job.status, "failed", `${label}: status`);
      assert.equal(job.error, scenario.outcome, `${label}: code`);
      const provider = {
        gemini: GOOGLE_NAME,
        elevenlabs: "ElevenLabs",
        deepgram: "Deepgram",
        openai: customProvider,
      }[shape];
      await until(`${label}: the words`, async () => (await band(n)) !== null);
      const seconds = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(
        (job.lengthMs ?? 0) / 1000,
      );
      assert.equal(
        await band(n),
        filled(problemWords[scenario.outcome], {
          provider,
          name: provider,
          model: shape === "gemini" ? "gemini-3.8-flash-tts" : CUSTOM_MODEL,
          seconds,
        }),
        `${label}: the words`,
      );
      // The vendor's own words never reach a person.
      assert(!(await page.content()).includes(VENDOR_WORDS), `${label}: vendor words on the page`);
      result.code = job.error;
    }
    if (call.sentBytes > 0) {
      // An endless reply was cut off by the client long before it ended.
      assert(call.aborted, `${label}: the client stopped reading`);
      assert(call.sentBytes < 100 * 1024 * 1024, `${label}: the client kept reading`);
      result.serverSentMiB = Math.round(call.sentBytes / 1024 / 1024);
    }
    cases.push(result);
    step(label);
    return { job, call };
  }

  // =====================================================================================
  const sampleRecording = await seedRecording();
  mark("own-voice-settings");
  // The page opens fresh, so the record of messages starts empty.
  await page.goto(baseUrl);
  await page.reload();
  // Numbers read the same on any machine: this one would otherwise follow the device's region.
  await savePreferences(page, { language: "en", formatLocale: "en-US" });
  const { worker: firstWorker } = await liveWorker();
  const offscreenSession = await attachOffscreen();
  // The key must be in no log, so first prove that the page, the worker and the offscreen page all
  // reach the list that is searched for it.
  await page.evaluate(() => console.info("proof canary: page"));
  await firstWorker.evaluate(() => console.info("proof canary: worker"));
  await offscreenSession.send("Runtime.evaluate", {
    expression: 'console.info("proof canary: offscreen")',
  });
  await until("the three log canaries", () =>
    ["page", "worker", "offscreen"].every((where) =>
      logs.some((entry) => entry === `${where}: proof canary: ${where}`),
    ),
  );
  await openSettings();
  fixture.set({ mode: "ok", audio: "mp3", seconds: 1.5 });
  await connect("custom");
  await sweep("after saving Other", true);
  await shot("voice-settings-other-saved");

  // Try voice: one press, one request, the sentence in the video's language, the length measured.
  let before = fixture.calls.length;
  await tryVoice();
  await page.waitForSelector(".voice-sample audio", { timeout: 20_000 });
  const events = (await hook()).events;
  assert.equal(fixture.calls.length - before, 1, "Try voice sends one request");
  assert.equal(events.filter((event) => event.startsWith("permission")).length, 1);
  assert.equal(events[0], "permission http://127.0.0.1/*");
  const sampleCall = fixture.calls.at(-1);
  assert(sampleCall?.keyInHeaderOnly);
  assert.deepEqual(sampleCall.body, {
    model: CUSTOM_MODEL,
    input: providersEn.voiceSampleText,
    voice: CUSTOM_VOICE,
    response_format: "mp3",
  });
  const sampleStatus = await until("the sample status", async () =>
    textOf(".voice-sample p[role='status']"),
  );
  assert.match(sampleStatus, /^(Playing|Played|Ready), 1\.\d s/);
  await shot("voice-settings-sample-played");
  cases.push({ label: "sample, Other, mp3", shape: "openai", requests: 1, status: sampleStatus });

  await page.goto(`${baseUrl}#recording/voice-proof~${sampleRecording}/voice`);
  const sampleAudio = ".narration-voice audio";
  await page.waitForSelector(sampleAudio);
  await page.$eval(sampleAudio, (audio: HTMLAudioElement) => audio.play());
  await page.waitForFunction(
    (selector) => document.querySelector<HTMLAudioElement>(selector)?.ended,
    {},
    sampleAudio,
  );
  await setField("#narration-voice", "other-voice");
  assert.equal(await page.$(sampleAudio), null, "a different voice must not borrow this sample");
  assert.equal(
    fixture.calls.length - before,
    1,
    "playing in the editor must not send another request",
  );
  report.sampleReplay = {
    settingsToEditor: true,
    hiddenForAnotherVoice: true,
    synthesisRequests: 1,
  };
  if (options.sampleOnly) return;
  await openSettings();

  // Change keeps the saved key. Only the voice name changes, the key field stays empty, and the
  // next request still carries the saved key.
  mark("own-voice-change-keeps-key");
  const pressButton = (label: string) =>
    page.evaluate((label) => {
      const found = [...document.querySelectorAll("button")].find(
        (button) => button.textContent.trim() === label,
      );
      if (!found) throw new Error(`No button called ${label}`);
      found.click();
    }, label);
  await pressButton("Change");
  await page.waitForSelector("form.settings-form");
  assert(
    (await page.content()).includes(providersEn.voiceKeyKept),
    "the form says the key is kept",
  );
  assert.equal(
    await page.$eval('[id$="-apiKey"]', (input) =>
      input instanceof HTMLInputElement ? input.value : "?",
    ),
    "",
    "the form does not hold the key",
  );
  await setField('[id$="-voice"]', "changed-voice");
  await page.click('form.settings-form button[type="submit"]');
  await waitForNotice(providersEn.voiceSavedNotice);
  before = fixture.calls.length;
  await tryVoice();
  await until("the request with the changed voice", () =>
    fixture.calls.length > before ? true : null,
  );
  const keptCall = fixture.calls.at(-1);
  assert(keptCall?.keyInHeaderOnly, "the saved key went with the request, with none typed again");
  assert.deepEqual(keptCall.body, {
    model: CUSTOM_MODEL,
    input: providersEn.voiceSampleText,
    voice: "changed-voice",
    response_format: "mp3",
  });
  await page.waitForSelector(".voice-sample audio", { timeout: 20_000 });
  await pressButton("Change");
  await page.waitForSelector("form.settings-form");
  await setField('[id$="-voice"]', CUSTOM_VOICE);
  await page.click('form.settings-form button[type="submit"]');
  await waitForNotice(providersEn.voiceSavedNotice);
  cases.push({ label: "Change keeps the saved key", shape: "openai", requests: 1 });
  await sweep("after changing a saved server", true);

  // A server that gives no answer: the words say so and offer Change. Nothing reached any server,
  // and the saved key did not go to the address it was not saved for.
  mark("own-voice-unreachable");
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const closedHost = `127.0.0.1:${closed.port}`;
  await closed.stop(true);
  await pressButton("Change");
  await page.waitForSelector("form.settings-form");
  await setField('[id$="-baseUrl"]', `http://${closedHost}/v1`);
  assert(
    (await page.content()).includes(providersEn.voiceKeyDropped),
    "the form says a new address drops the key",
  );
  await page.click('form.settings-form button[type="submit"]');
  await waitForNotice(providersEn.voiceSavedNotice);
  const droppedKey = z
    .object({ ok: z.literal(true), data: VoiceSettingsSchema })
    .parse(
      await page.evaluate(() => chrome.runtime.sendMessage({ target: "voice", type: "settings" })),
    );
  assert.equal(droppedKey.data.hasKey, false, "the key stayed behind with the old address");
  before = fixture.calls.length;
  await tryVoice();
  const noAnswer = await until("the words for a server that gives no answer", async () =>
    textOf("div[role='alert'].feedback.error p"),
  );
  assert.equal(noAnswer, filled(providersEn.voiceUnreachable, { provider: closedHost }));
  assert(await page.$("div[role='alert'].feedback.error .actions button"), "Change is offered");
  assert.equal(fixture.calls.length, before, "no request reached the proof server");
  await shot("voice-settings-unreachable");
  cases.push({ label: "sample, server gives no answer", shape: "openai", requests: 0 });
  // Back to the proof server, with the key typed again.
  await pressButton("Change");
  await page.waitForSelector("form.settings-form");
  await setField('[id$="-baseUrl"]', `${fixture.origin}/v1`);
  await page.type('[id$="-apiKey"]', key);
  await page.click('form.settings-form button[type="submit"]');
  await waitForNotice(providersEn.voiceSavedNotice);
  await sweep("after the unreachable case", true);

  // Chrome says no: nothing is sent.
  before = fixture.calls.length;
  await allowPermission(false);
  await tryVoice();
  const refusedBand = await until("the refusal", async () =>
    textOf("div[role='alert'].feedback.error p"),
  );
  assert.equal(refusedBand, filled(providersEn.permissionDenied, { name: customProvider }));
  assert.equal(fixture.calls.length, before, "a refused permission sends nothing");
  await allowPermission(true);
  cases.push({ label: "sample, permission refused", requests: 0 });

  // A reply that never comes: the page waits its 30 seconds, says the audio is lost and never asks again.
  mark("own-voice-sample-never-answered");
  before = fixture.calls.length;
  fixture.set({ mode: "hold" });
  await tryVoice();
  await until("the lost sample", async () => textOf("div[role='alert'].feedback.error p"), 60_000);
  assert.equal(
    await textOf("div[role='alert'].feedback.error p"),
    filled(providersEn.voiceLost, { provider: customProvider }),
  );
  assert.equal(fixture.calls.length - before, 1, "a lost sample was asked for once");
  assert(fixture.calls.at(-1)?.aborted, "the page closed the connection at its deadline");
  await sleep(3_000);
  assert.equal(fixture.calls.length - before, 1, "a lost sample is never asked for again");
  fixture.release();
  fixture.set({ mode: "ok" });
  await shot("voice-settings-sample-lost");
  cases.push({
    label: "sample, reply never comes",
    shape: "openai",
    requests: 1,
    deadlineMs: 30_000,
  });

  // =====================================================================================
  mark("own-voice-editor-other");
  recordingIds.value = await seedRecording();
  await page.goto(`${baseUrl}#recording/voice-proof~${recordingIds.value}/voice`);
  await page.reload();
  await page.waitForSelector(line(1, "textarea"));
  await page.waitForFunction(
    () => document.querySelector(".narration-editor")?.textContent.includes("Video: "),
    { polling: 100 },
  );
  await click('[data-action="narration-captions"]');
  await placeLines(3);
  assert(
    (await page.content()).includes(filled(narrationEn.ownDataCustom, { host: customProvider })),
    "the editor says where the words go and who bills",
  );

  // Line 1: the MP3 the server was asked for. The clip's length is the decoder's, never the provider's.
  fixture.set({ audio: "mp3", seconds: 1.5 });
  const first = await press(1, { mode: "ok", outcome: "ready" }, "openai", "Other, mp3, line 1");
  assert.deepEqual(first.call.body, {
    model: CUSTOM_MODEL,
    input: words[0],
    voice: CUSTOM_VOICE,
    response_format: "mp3",
  });
  let saved = await project();
  const mp3Clip = saved.lines[0]?.audio;
  assert(mp3Clip);
  assert.equal(mp3Clip.origin, "generated");
  assert.equal(mp3Clip.provider, "custom");
  assert.equal(mp3Clip.voiceName, CUSTOM_VOICE);
  assert.equal(mp3Clip.spokenText, words[0]);
  assert.equal(mp3Clip.requestId, first.job.requestId);
  assert(
    Math.abs(mp3Clip.durationMs / 1000 - mp3Seconds(1.5)) < 0.1,
    `the measured length ${mp3Clip.durationMs} ms follows the MP3 frames`,
  );
  await addedVoice(1, mp3Clip.durationMs, CUSTOM_VOICE);
  await shot("editor-own-voice-added");
  report.mp3 = {
    frames: mp3Frames(1.5),
    frameSeconds: mp3Seconds(1.5),
    measuredMs: mp3Clip.durationMs,
  };

  // Line 2: every way the server can fail. Each press asks once and ends in words, never in a retry.
  const failures: Scenario[] = [
    { mode: "unauthorized", outcome: "voice-key-refused" },
    { mode: "limit", outcome: "voice-limit" },
    { mode: "no-model", outcome: "voice-model" },
    { mode: "in-band", outcome: "voice-limit" },
    { mode: "empty", outcome: "voice-bad-audio" },
    { mode: "oversize", outcome: "voice-bad-audio" },
  ];
  const codes = { openai: new Map<string, string>(), gemini: new Map<string, string>() };
  for (const scenario of failures) {
    const other = await press(2, scenario, "openai", `Other, ${scenario.mode}, line 2`);
    codes.openai.set(scenario.mode, other.job.error ?? "ready");
    if (scenario.mode === "unauthorized") await shot("editor-own-voice-key-refused");
  }
  // A clip over the 180 s limit is measured by the page and kept out.
  fixture.set({ audio: "wav" });
  const tooLong = await press(
    2,
    { mode: "long", outcome: "voice-too-long" },
    "openai",
    "Other, 190 s, line 2",
  );
  assert(Math.abs((tooLong.job.lengthMs ?? 0) - 190_000) < 5, "the page measured 190 s");
  await shot("editor-own-voice-too-long");
  // A server that ignores the format it was asked for still lands: the kit names audio by its bytes.
  fixture.set({ audio: "wav", seconds: 1 });
  await press(
    2,
    { mode: "ok", outcome: "ready" },
    "openai",
    "Other, wav it was not asked for, line 2",
  );
  saved = await project();
  const wavClip = saved.lines[1]?.audio;
  assert(wavClip);
  assert(Math.abs(wavClip.durationMs - 1000) < 0.1, `a 1 s WAV measures ${wavClip.durationMs} ms`);
  assert.equal(wavClip.provider, "custom");

  // Line 3: Chrome says no, a server that never answers, a dropped socket, and a key in the words.
  fixture.set({ audio: "mp3", seconds: 1.5 });
  await allowPermission(false);
  before = fixture.calls.length;
  await click(line(3, '[data-action="narration-generate"]'));
  const denied = await until("the refusal in the editor", async () =>
    textOf(line(3, ".feedback.error p")),
  );
  assert.equal(denied, filled(providersEn.permissionDenied, { name: customProvider }));
  assert.equal(fixture.calls.length, before, "a refused permission sends nothing");
  const thirdLine = await lineId(3);
  assert.equal((await voiceJobs()).filter((job) => job.lineId === thirdLine).length, 0);
  await allowPermission(true);
  cases.push({ label: "Other, permission refused, line 3", shape: "openai", requests: 0 });

  fixture.set({ mode: "hold" });
  before = fixture.calls.length;
  await liveWorker();
  await attachOffscreen();
  await resetEvents();
  await click(line(3, '[data-action="narration-generate"]'));
  await until("the held request", () => (fixture.calls.length > before ? true : null));
  await page.waitForSelector(line(3, '.narration-own[data-job-state="sending"]'));
  assert.equal(await band(3), filled(narrationEn.ownGenerating, { provider: customProvider }));
  await shot("editor-own-voice-waiting");
  await click(line(3, '[data-action="narration-stop"]'));
  const stopped = await until("the stopped job", async () => {
    const job = (await voiceJobs()).find((entry) => entry.status === "stopped");
    return job ?? null;
  });
  assert.equal(stopped.stopRequested, true);
  await until("the server to see the stop", () => (fixture.calls.at(-1)?.aborted ? true : null));
  assert.equal(fixture.calls.length - before, 1, "Stop sends nothing new");
  assert.equal(await band(3), filled(narrationEn.ownStopped, { provider: customProvider }));
  assert.equal(
    (await hook()).events.filter((event) => event.startsWith("permission")).length,
    1,
    "Stop asks Chrome for nothing",
  );
  await shot("editor-own-voice-stopped");
  cases.push({
    label: "Other, Stop while waiting",
    shape: "openai",
    requests: 1,
    serverSawStop: true,
  });

  await press(
    3,
    { mode: "drop", outcome: "voice-lost" },
    "openai",
    "Other, dropped socket, line 3",
  );
  await shot("editor-own-voice-lost");
  const lostAt = fixture.calls.length;
  await page.reload();
  await page.waitForSelector(line(3, '.narration-own[data-job-state="failed"]'));
  await sleep(2_500);
  assert.equal(
    fixture.calls.length,
    lostAt,
    "a lost reply is not asked for again, not even after a reload",
  );
  assert.equal(await band(3), filled(narrationEn.ownLost, { provider: customProvider }));

  // A key typed into the words is refused before anything leaves the machine.
  fixture.set({ mode: "ok" });
  await setField(field(3, "text"), `Read this: ${key}`);
  before = fixture.calls.length;
  await click(line(3, '[data-action="narration-generate"]'));
  const secret = await until("the refused key", async () => {
    const job = (await voiceJobs()).find((entry) => entry.error === "voice-secret");
    return job ?? null;
  });
  assert.equal(fixture.calls.length, before, "a key in the words reaches no server");
  assert.equal(secret.status, "failed");
  assert.equal(await band(3), providersEn.voiceSecret);
  await setField(field(3, "text"), words[2]);
  await saveDraft();
  cases.push({ label: "Other, key typed in the words", shape: "openai", requests: 0 });
  await sweep("after the Other cases", true);

  // =====================================================================================
  mark("own-voice-editor-google");
  await openSettings();
  fixture.set({ mode: "ok" });
  await connect("google");
  await shot("voice-settings-google-saved");
  before = fixture.calls.length;
  await tryVoice();
  await page.waitForSelector(".voice-sample audio", { timeout: 20_000 });
  assert.equal(fixture.calls.length - before, 1, "Try voice sends one request");
  assert.equal(fixture.calls.at(-1)?.shape, "gemini");
  assert.equal((await hook()).events[0], `permission ${GOOGLE}/*`);
  cases.push({ label: "sample, Google", shape: "gemini", requests: 1 });

  await page.goto(`${baseUrl}#recording/voice-proof~${recordingIds.value}/voice`);
  await page.reload();
  await page.waitForSelector(line(3, '[data-action="narration-generate"]'));
  assert(
    (await page.content()).includes(narrationEn.ownDataGoogle),
    "the editor says where the words go and who bills",
  );
  // The voice is a pick from Google's 30. Puck is not the default.
  await page.select("#narration-voice", "Puck");

  for (const scenario of [
    ...failures,
    { mode: "incomplete", outcome: "voice-bad-audio" },
    { mode: "drop", outcome: "voice-lost" },
  ] satisfies Scenario[]) {
    const gemini = await press(3, scenario, "gemini", `Google, ${scenario.mode}, line 3`);
    codes.gemini.set(scenario.mode, gemini.job.error ?? "ready");
  }
  // Both wires fail the same way.
  for (const [mode, code] of codes.openai)
    assert.equal(codes.gemini.get(mode), code, `${mode} fails the same through both wires`);

  // Stop on the Gemini wire.
  fixture.set({ mode: "hold" });
  before = fixture.calls.length;
  await liveWorker();
  await resetEvents();
  await click(line(3, '[data-action="narration-generate"]'));
  await until("the held Gemini request", () => (fixture.calls.length > before ? true : null));
  await click(line(3, '[data-action="narration-stop"]'));
  await until("the server to see the stop", () => (fixture.calls.at(-1)?.aborted ? true : null));
  assert.equal(fixture.calls.length - before, 1);
  await until("the stopped words", async () =>
    (await band(3)) === filled(narrationEn.ownStopped, { provider: GOOGLE_NAME }) ? true : null,
  );
  cases.push({
    label: "Google, Stop while waiting",
    shape: "gemini",
    requests: 1,
    serverSawStop: true,
  });

  // The clip that lands: Gemini's WAV, Puck, and no output-token cap for an own key.
  fixture.set({ seconds: 1.4 });
  const google = await press(3, { mode: "ok", outcome: "ready" }, "gemini", "Google, line 3");
  assert.deepEqual(google.call.body, {
    model: "gemini-3.8-flash-tts",
    store: false,
    input: [{ type: "user_input", content: [{ type: "text", text: words[2] }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice: "Puck" }] },
  });
  saved = await project();
  const geminiClip = saved.lines[2]?.audio;
  assert(geminiClip);
  assert.equal(geminiClip.provider, "google");
  assert.equal(geminiClip.voiceName, "Puck");
  assert(
    Math.abs(geminiClip.durationMs - 1400) < 0.1,
    `a 1.4 s WAV measures ${geminiClip.durationMs} ms`,
  );
  assert.equal(geminiClip.spokenText, words[2]);
  await addedVoice(3, geminiClip.durationMs, "Puck");
  await shot("editor-own-voice-google-added");
  // Clips from two providers sit in one project.
  assert.deepEqual(
    saved.lines.map((entry) => entry.audio?.provider),
    ["custom", "custom", "google"],
  );

  // Where the key went: the provider's host, in the header of its own wire, and nowhere else.
  const seen = await offscreenSeen();
  assert(seen.length > 0);
  for (const request of seen) {
    const isGoogle = request.url.startsWith(GOOGLE);
    assert(
      request.url === `${GOOGLE}/v1beta/interactions` ||
        request.url === `${fixture.origin}/v1/audio/speech` ||
        // The one press that went to an address nobody listens on.
        request.url === `http://${closedHost}/v1/audio/speech`,
      `the offscreen page called ${request.url}`,
    );
    assert.equal(request.method, "POST");
    assert.equal(
      request.redirect,
      "error",
      `${isGoogle ? "Google" : "Other"} request follows no redirect`,
    );
  }
  const toClosedAddress = (url: string) => url.startsWith(`http://${closedHost}/`);
  assert(
    offscreenRequests.every((url) => url.startsWith(`${fixture.origin}/`) || toClosedAddress(url)),
  );
  assert.equal(
    offscreenRequests.filter(toClosedAddress).length,
    1,
    "one press went to the address nobody listens on, and one request",
  );
  assert.deepEqual(fixture.unexpected, []);
  await sweep("after the Google cases", true);

  // =====================================================================================
  mark("own-voice-stale-and-export");
  // The words change after the voice was made: the note shows and the export is refused.
  const statusBefore = JSON.stringify(
    await page.evaluate(() => chrome.storage.local.get("enarro-narration-export")),
  );
  await setField(field(2, "text"), `${words[1]} now`);
  const staleNote = line(2, ".line-note:not(.quiet-note)");
  await page.waitForSelector(staleNote);
  assert.equal(await textOf(staleNote), narrationEn.staleTag);
  assert.equal(
    await textOf(".script-problems p"),
    filled(narrationEn.staleSummary_one, { lines: "2" }),
    "one summary names the line",
  );
  assert.equal((await page.$$(".line-note:not(.quiet-note)")).length, 1, "no note on other lines");
  await click('[data-action="narration-export"]');
  assert.equal(
    await until("the refusal to export", async () => textOf("div[role='alert'].feedback.error p")),
    narrationEn.fixLines,
  );
  assert.equal(
    JSON.stringify(await page.evaluate(() => chrome.storage.local.get("enarro-narration-export"))),
    statusBefore,
    "no export started",
  );
  await shot("editor-own-voice-stale");
  await setField(field(2, "text"), words[1]);
  assert.equal(await page.$(staleNote), null, "the note goes when the words are back");
  assert.equal(await page.$(".script-problems"), null, "and so does the summary");
  await saveDraft();
  report.stale = {
    noteShown: true,
    oneSummary: true,
    exportRefused: true,
    noteGoneWhenWordsRestored: true,
  };

  // The sidecar captions carry the measured lengths.
  await page.evaluate(() => {
    const original: unknown = Reflect.get(HTMLAnchorElement.prototype, "click");
    if (typeof original !== "function") throw new Error("Native download is missing");
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download.endsWith(".vtt")) {
        Reflect.apply(original, this, []);
        return;
      }
      void fetch(this.href)
        .then((response) => response.text())
        .then((text) => Reflect.set(window, "voiceVttDownload", text));
    };
  });
  await click('[data-action="narration-vtt"]');
  const vtt = z
    .string()
    .parse(
      await until("the captions file", async () =>
        page.evaluate((): unknown => Reflect.get(window, "voiceVttDownload")),
      ),
    );
  saved = await project();
  const cueTimes = [
    ...vtt.matchAll(/(\d\d):(\d\d):(\d\d)\.(\d{3}) --> (\d\d):(\d\d):(\d\d)\.(\d{3})/g),
  ].map((match) => {
    const ms = (h: string, m: string, s: string, f: string) =>
      ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(f);
    return {
      start: ms(match[1] ?? "0", match[2] ?? "0", match[3] ?? "0", match[4] ?? "0"),
      end: ms(match[5] ?? "0", match[6] ?? "0", match[7] ?? "0", match[8] ?? "0"),
    };
  });
  assert.equal(cueTimes.length, 3);
  saved.lines.forEach((entry, index) => {
    const cue = cueTimes[index];
    assert(cue && entry.startMs !== null && entry.audio);
    assert(Math.abs(cue.start - entry.startMs) <= 1);
    assert(Math.abs(cue.end - (entry.startMs + entry.audio.durationMs)) <= 1.5);
    assert(vtt.includes(entry.text));
  });

  // The export mixes the three clips into a copy of the video and keeps the captions.
  await click('[data-action="narration-export"]');
  const done = await until(
    "the copy",
    async () => {
      const status = NarrationExportStatusSchema.safeParse(
        (await page.evaluate(() => chrome.storage.local.get("enarro-narration-export")))[
          "enarro-narration-export"
        ],
      );
      if (
        status.success &&
        status.data.recordingId === recordingIds.value &&
        status.data.state === "failed"
      )
        throw new Error(`The export failed: ${JSON.stringify(status.data)}`);
      return status.success &&
        status.data.recordingId === recordingIds.value &&
        status.data.state === "complete"
        ? status.data
        : null;
    },
    60_000,
  );
  assert(done.result);
  const encoded = z.string().parse(
    await page.evaluate(async (name) => {
      const directory = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("narrated");
      const bytes = new Uint8Array(
        await (await (await directory.getFileHandle(name)).getFile()).arrayBuffer(),
      );
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    }, done.result.name),
  );
  const copy = Buffer.from(encoded, "base64");
  assert(!copy.includes(key), "the voice key is not in the exported copy");
  const mp4 = done.result.name.endsWith(".mp4");
  const input = new Input({ source: new BufferSource(new Uint8Array(copy)), formats: ALL_FORMATS });
  const audioTracks = await input.getAudioTracks();
  const videoTracks = await input.getVideoTracks();
  assert.equal(videoTracks.length, 1);
  assert.equal(audioTracks.length, 1);
  const audioEnd = await audioTracks[0]?.computeDuration();
  const lastEnd =
    Math.max(...saved.lines.map((entry) => (entry.startMs ?? 0) + (entry.audio?.durationMs ?? 0))) /
    1000;
  assert(
    audioEnd !== undefined && audioEnd >= lastEnd - 0.05,
    `the audio reaches the last clip (${audioEnd} s)`,
  );
  const tracks = await subtitles(new Blob([new Uint8Array(copy)]), mp4);
  assert.equal(tracks.length, 1, "the copy keeps its caption track");
  const [track] = tracks;
  assert(track);
  assert.equal(track.language, "eng");
  const embedded = track.cues;
  assert.equal(embedded.length, 3);
  saved.lines.forEach((entry, index) => {
    const cue = embedded[index];
    assert(cue && entry.startMs !== null && entry.audio);
    assert.equal(cue.text.trim(), entry.text);
    assert(Math.abs(cue.startMs - entry.startMs) <= 2, `cue ${index + 1} starts with its line`);
    assert(
      Math.abs(cue.endMs - (entry.startMs + entry.audio.durationMs)) <= 2,
      `cue ${index + 1} lasts as long as its clip`,
    );
  });
  input.dispose();
  report.export = {
    container: mp4 ? "mp4" : "webm",
    audioTracks: audioTracks.length,
    audioEndSeconds: audioEnd,
    captionCues: embedded.map((cue) => [cue.startMs, cue.endMs]),
    sidecarCues: cueTimes,
    clips: saved.lines.map((entry) => ({
      provider: entry.audio?.provider,
      voice: entry.audio?.voiceName,
      durationMs: entry.audio?.durationMs,
    })),
  };
  await shot("editor-own-voice-exported");

  // =====================================================================================
  mark("own-voice-worker-restart-while-waiting");
  // The worker is ended while the provider is still thinking. The request was sent once; the
  // restarted worker says its reply is lost, sends nothing, and keeps the reply if it comes.
  await seek(starts[3]);
  await click('[data-action="narration-add"]');
  await page.waitForSelector(line(4));
  await setField(field(4, "text"), words[3]);
  await setTime(field(4, "start"), String(starts[3]));
  await saveDraft();
  const fourthLine = await lineId(4);
  fixture.set({ mode: "hold" });
  before = fixture.calls.length;
  const { target: oldTarget, worker: oldWorker } = await liveWorker();
  await attachOffscreen();
  await click(line(4, '[data-action="narration-generate"]'));
  await until("the held request", () => (fixture.calls.length > before ? true : null));
  await oldWorker.close();
  await until(
    "the worker to stop",
    () => (browser.targets().includes(oldTarget) ? null : true),
    10_000,
  );
  const { target: newTarget } = await liveWorker();
  assert.notEqual(newTarget, oldTarget);
  const lost = await until("the lost request", async () => {
    const job = (await voiceJobs()).find(
      (entry) => entry.lineId === fourthLine && entry.status === "failed",
    );
    return job ?? null;
  });
  assert.equal(lost.error, "voice-lost");
  await until("the lost words", async () =>
    (await band(4)) === filled(narrationEn.ownLost, { provider: GOOGLE_NAME }) ? true : null,
  );
  await shot("editor-own-voice-worker-restarted");
  // The provider answers after all. The offscreen page tells the worker that runs now, and the
  // audio the person paid for lands on the line. Nothing is asked again.
  fixture.set({ seconds: 1.3 });
  fixture.release();
  const late = await until("the late reply on the line", async () => {
    const job = (await voiceJobs()).find((entry) => entry.lineId === fourthLine);
    return job?.status === "ready" && job.clipId ? job : null;
  });
  assert.equal(late.requestId, lost.requestId);
  fixture.set({ mode: "ok" });
  await sleep(2_500);
  assert.equal(fixture.calls.length - before, 1, "the restarted worker sent nothing");
  saved = await project();
  const lateClip = saved.lines[3]?.audio;
  assert(lateClip);
  assert.equal(lateClip.requestId, lost.requestId, "the late reply is the clip");
  assert(Math.abs(lateClip.durationMs - 1300) < 0.1, "the late reply measures 1.3 s");
  await addedVoice(4, lateClip.durationMs, "Puck");
  const leftover = await page.evaluate(async () => {
    const directory = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("voice", { create: true });
    const names: string[] = [];
    for await (const name of directory.keys()) names.push(name);
    return names.length;
  });
  assert.equal(leftover, 0, "the page kept the late reply and removed its file");
  await shot("editor-own-voice-late-reply-kept");
  cases.push({
    label: "Google, worker ended while waiting, the late reply kept",
    shape: "gemini",
    requests: 1,
    lateReplyKept: true,
    leftoverReplyFiles: leftover,
  });

  // =====================================================================================
  mark("own-voice-elevenlabs");
  // ElevenLabs: the typed key lists the account's voices, the person picks one by its name, and
  // the line is spoken with its id. The key reaches ElevenLabs in its own header and nowhere else.
  await openSettings();
  await liveWorker();
  await attachOffscreen();
  fixture.set({ mode: "ok", seconds: 1.2 });
  await page.waitForSelector('select[name="voice-provider"]');
  await page.select('select[name="voice-provider"]', "elevenlabs");
  await page.waitForSelector("form.settings-form");
  assert.equal(await page.$('form.settings-form [id$="-baseUrl"]'), null, "no address to type");
  assert.equal((await page.$$('form.settings-form [id$="-apiKey"]')).length, 1, "one key field");
  await page.type('[id$="-apiKey"]', key);
  await page.type('[id$="-model"]', "eleven_multilingual_v2");
  await resetEvents();
  const listsBefore = fixture.voiceLists.length;
  await pressButton(providersEn.voiceShowVoices);
  const picker = 'form.settings-form select[id$="-voice"]';
  await page.waitForSelector(picker, { timeout: 20_000 });
  assert.deepEqual(
    fixture.voiceLists.slice(listsBefore),
    [true],
    "one list, the key in its header",
  );
  assert.deepEqual((await hook()).events.slice(0, 2), [
    `permission ${ELEVENLABS}/*`,
    "message voice/voices",
  ]);
  const [ada, ben] = ELEVENLABS_VOICES;
  // The first voice is picked for the person. The list shows names, not ids.
  assert.equal(
    await page.$eval(picker, (select) => (select instanceof HTMLSelectElement ? select.value : "")),
    ada.voice_id,
  );
  assert.deepEqual(
    await page.$$eval(`${picker} option`, (options) => options.map((option) => option.textContent)),
    [`${ada.name} (en)`, `${ben.name} (en)`],
  );
  const sampleButton = "form.settings-form .voice-sample-button";
  assert.equal(
    await page.$eval(sampleButton, (button) => button.getAttribute("aria-label")),
    filled(providersEn.voiceSamplePlay, { voice: ada.name }),
    "an https sample gets a play button named for the voice",
  );
  await page.select(picker, ben.voice_id);
  assert.equal(await page.$(sampleButton), null, "an http sample is dropped");
  await resetEvents();
  await page.click('form.settings-form button[type="submit"]');
  await waitForNotice(providersEn.voiceSavedNotice);
  assert.deepEqual((await hook()).events.slice(0, 2), [
    `permission ${ELEVENLABS}/*`,
    "message voice/save-connection",
  ]);
  const elevenSaved = z
    .object({ ok: z.literal(true), data: VoiceSettingsSchema })
    .parse(
      await page.evaluate(() => chrome.runtime.sendMessage({ target: "voice", type: "settings" })),
    );
  assert.deepEqual(elevenSaved.data, {
    provider: "elevenlabs",
    model: "eleven_multilingual_v2",
    voice: ben.voice_id,
    voiceLabel: ben.name,
    hasKey: true,
    remembered: false,
  });
  await shot("voice-settings-elevenlabs-saved");
  before = fixture.calls.length;
  await tryVoice();
  await page.waitForSelector(".voice-sample audio", { timeout: 20_000 });
  assert.equal(fixture.calls.length - before, 1, "Try voice sends one request");
  assert.equal(fixture.calls.at(-1)?.shape, "elevenlabs");
  cases.push({ label: "sample, ElevenLabs", shape: "elevenlabs", requests: 1 });
  await sweep("after saving ElevenLabs", true);

  await page.goto(`${baseUrl}#recording/voice-proof~${recordingIds.value}/voice`);
  await page.reload();
  await page.waitForSelector(line(4, '[popovertarget^="line-menu-"]'));
  // The editor names the picked voice, not its id, and says who gets the words and bills.
  assert.equal(await textOf("#narration-voice"), ben.name);
  assert(
    (await page.content()).includes(filled(narrationEn.ownDataCustom, { host: "ElevenLabs" })),
    "the editor says where the words go and who bills",
  );
  // A voice the account no longer has: the words say to pick another, and nothing is asked again.
  await press(
    4,
    { mode: "no-voice", outcome: "voice-unknown-voice" },
    "elevenlabs",
    "ElevenLabs, voice not on the account, line 4",
  );
  await shot("editor-own-voice-elevenlabs-unknown-voice");
  const eleven = await press(
    4,
    { mode: "ok", outcome: "ready" },
    "elevenlabs",
    "ElevenLabs, line 4",
  );
  assert.deepEqual(eleven.call.body, { text: words[3], model_id: "eleven_multilingual_v2" });
  assert.equal(
    eleven.call.path,
    `/elevenlabs/v1/text-to-speech/${ben.voice_id}?output_format=wav_24000`,
  );
  saved = await project();
  const elevenClip = saved.lines[3]?.audio;
  assert(elevenClip);
  assert.equal(elevenClip.provider, "elevenlabs");
  assert.equal(elevenClip.voiceName, ben.voice_id);
  assert.equal(elevenClip.spokenText, words[3]);
  assert(
    Math.abs(elevenClip.durationMs - 1200) < 0.1,
    `a 1.2 s WAV measures ${elevenClip.durationMs} ms`,
  );
  await addedVoice(4, elevenClip.durationMs, ben.name);
  await shot("editor-own-voice-elevenlabs-added");
  assert.deepEqual(fixture.unexpected, []);
  await sweep("after the ElevenLabs cases", true);

  // =====================================================================================
  mark("own-voice-deepgram");
  // Deepgram: no model to choose, because the voice is the model. The list leaves out a language
  // Enarro does not speak, and a Flux voice is spoken on the v2 route.
  await openSettings();
  await liveWorker();
  await attachOffscreen();
  await page.waitForSelector('select[name="voice-provider"]');
  await page.select('select[name="voice-provider"]', "deepgram");
  await page.waitForSelector("form.settings-form");
  assert.equal(await page.$('form.settings-form [id$="-model"]'), null, "no model to choose");
  await page.type('[id$="-apiKey"]', key);
  await resetEvents();
  await pressButton(providersEn.voiceShowVoices);
  await page.waitForSelector(picker, { timeout: 20_000 });
  assert.deepEqual(fixture.deepgramLists, [true, true], "both catalogs, the key in its header");
  assert.deepEqual((await hook()).events.slice(0, 2), [
    `permission ${DEEPGRAM}/*`,
    "message voice/voices",
  ]);
  assert.deepEqual(
    await page.$$eval(`${picker} option`, (options) => options.map((option) => option.textContent)),
    ["Proof Aura (en-US)", "Proof Bianca (pt-BR)"],
  );
  await page.select(picker, "flux-proof-pt");
  await shot("voice-settings-deepgram-form");
  await page.click('form.settings-form button[type="submit"]');
  await waitForNotice(providersEn.voiceSavedNotice);
  await shot("voice-settings-deepgram-saved");
  before = fixture.calls.length;
  await tryVoice();
  await page.waitForSelector(".voice-sample audio", { timeout: 20_000 });
  assert.equal(fixture.calls.length - before, 1, "Try voice sends one request");
  const deepgramCall = fixture.calls.at(-1);
  assert(deepgramCall?.keyInHeaderOnly);
  assert.equal(deepgramCall.shape, "deepgram");
  assert.equal(
    new URL(deepgramCall.path, fixture.origin).searchParams.get("model"),
    "flux-proof-pt",
  );
  cases.push({ label: "sample, Deepgram", shape: "deepgram", requests: 1 });
  await page.goto(`${baseUrl}#recording/voice-proof~${recordingIds.value}/voice`);
  await page.reload();
  await page.waitForSelector(line(4, '[popovertarget^="line-menu-"]'));
  assert.equal(await textOf("#narration-voice"), "Proof Bianca");
  await press(4, { mode: "ok", outcome: "ready" }, "deepgram", "Deepgram, line 4");
  saved = await project();
  const deepgramClip = saved.lines[3]?.audio;
  assert(deepgramClip);
  assert.equal(deepgramClip.provider, "deepgram");
  assert.equal(deepgramClip.voiceName, "flux-proof-pt");
  assert.deepEqual(fixture.unexpected, []);
  await sweep("after the Deepgram cases", true);

  // =====================================================================================
  mark("own-voice-remove-and-enarro-voice");
  await sweep("before removing", true);
  await openSettings();
  await page.waitForSelector(".voice-sample");
  // By its words: Choose from list, beside a typed model, is a quiet button too.
  await pressButton("Remove");
  await waitForNotice(providersEn.voiceRemoved);
  const gone = await page.evaluate(
    async (slot) => ({
      session: slot in (await chrome.storage.session.get(slot)),
      local: slot in (await chrome.storage.local.get(slot)),
    }),
    VOICE_SLOT_KEY,
  );
  assert.deepEqual(gone, { session: false, local: false }, "Remove clears the key everywhere");
  // With no voice left, the editor says where to add one and offers no Generate.
  await page.goto(`${baseUrl}#recording/voice-proof~${recordingIds.value}/voice`);
  await page.reload();
  await page.waitForSelector(".narration-voice");
  await until("the no-voice note", async () =>
    (await textOf(".narration-voice p")) === narrationEn.ownNone ? true : null,
  );
  const ownNotes = [
    narrationEn.ownDataGoogle,
    filled(narrationEn.ownDataCustom, { host: customProvider }),
    filled(narrationEn.ownDataCustom, { host: "ElevenLabs" }),
    filled(narrationEn.ownDataCustom, { host: "Deepgram" }),
  ];
  const editorText = await page.content();
  assert(!ownNotes.some((note) => editorText.includes(note)), "no own-voice note is left");
  await sweep("after removing", false);
  report.afterRemove = { editorSaysToAddAVoice: true, ownKeyForgotten: true };

  // =====================================================================================
  await savePreferences(page, { language: "en", formatLocale: null });
  assert.deepEqual(fixture.unexpected, []);
  const total = fixture.calls.length;
  report.ownVoice = {
    note: "A loopback server answered the four wires. The Gemini, ElevenLabs and Deepgram hosts were sent to it from the offscreen page, and the ElevenLabs and Deepgram voice lists from the worker. No paid call.",
    serverRequests: total,
    preflights: fixture.preflights,
    elevenLabsVoiceLists: fixture.voiceLists.length,
    deepgramVoiceLists: fixture.deepgramLists.length,
    everyRequestKeptTheKeyInItsHeaderOnly: fixture.calls.every((call) => call.keyInHeaderOnly),
    sameFailureThroughBothWires: Object.fromEntries(codes.openai),
    finding:
      "The command to the offscreen page names the request and holds no key. The offscreen page asks the background for the connection and gets it in a reply only it receives, once. No message the editor heard (messagesHeardWithKey), reply, broadcast, storage, database row, log or export holds the key.",
    logsReadFrom: ["page", "service worker", "offscreen page"],
    keyChecks: sweeps,
    cases,
  };
  const everythingLogged = JSON.stringify(report);
  assert(!everythingLogged.includes(key), "the voice key is not in the evidence");
}
