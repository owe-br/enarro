import { z } from "zod";
import { PROVIDER_PRESETS } from "@providerkit/core";
import type { Language } from "@enarro/shared";
import { NarrationTextSchema, NarrationVoiceSchema } from "@enarro/shared/narration";
import {
  NARRATION_MAX_LINES,
  NARRATION_MAX_IMPORT_BYTES,
  VOICE_NAME_MAX,
  VoiceNameSchema,
  VoiceProviderSchema,
  type NarrationClipRef,
  type NarrationLine,
} from "./narration.ts";
import { connectionOrigin } from "./agent.ts";
import { PROVIDERS, validEndpoint } from "./providers.ts";

/**
 * A voice connection is a second slot next to the AI one: the AI may be a plan sign-in, and
 * speech needs a key even then. A key lives here and in the one request that uses it. The UI
 * only ever sees `VoiceSettings`.
 */
export const VOICE_SLOT_KEY = "enarro-voice-provider";

const googleSpeech = PROVIDER_PRESETS.google.speech;
export const GOOGLE_SPEECH_MODEL = googleSpeech.defaultModel;
export const GOOGLE_DEFAULT_VOICE = googleSpeech.defaultVoice;
/** Documented Gemini prebuilt voice names (Google has no live voice-list endpoint). */
export const GOOGLE_VOICE_NAMES = googleSpeech.voices;
export const VOICE_PROVIDER_IDS = ["google", "elevenlabs", "deepgram", "custom"] as const;
/** Providers whose voices are ids from a live list, chosen in Settings by name. */
const LISTED_VOICE_PROVIDERS = ["elevenlabs", "deepgram"] as const;
export type ListedVoiceProvider = (typeof LISTED_VOICE_PROVIDERS)[number];
export function listsVoices(provider: string): provider is ListedVoiceProvider {
  return LISTED_VOICE_PROVIDERS.some((item) => item === provider);
}

const key = z.string().trim().max(4096);
const ModelIdSchema = z.string().trim().min(1).max(160);
const GoogleVoiceSchema = z
  .object({
    provider: z.literal("google"),
    apiKey: key.min(1),
    model: ModelIdSchema,
    voice: VoiceNameSchema,
  })
  .strict();
const CustomVoiceSchema = z
  .object({
    provider: z.literal("custom"),
    baseUrl: z.string().trim().max(2000).refine(validEndpoint, "invalid-endpoint"),
    // A local server may need none.
    apiKey: key,
    model: ModelIdSchema,
    voice: VoiceNameSchema,
  })
  .strict();

const VoiceLabelSchema = z.string().trim().min(1).max(VOICE_NAME_MAX);
const ElevenLabsVoiceSchema = z
  .object({
    provider: z.literal("elevenlabs"),
    apiKey: key.min(1),
    model: ModelIdSchema,
    // The voice id, from the account's own list.
    voice: VoiceNameSchema,
    // The voice's name in that list, so pages never show the id.
    voiceLabel: VoiceLabelSchema.optional(),
  })
  .strict();
const DeepgramVoiceSchema = z
  .object({
    provider: z.literal("deepgram"),
    apiKey: key.min(1),
    // Deepgram's voice id names its model too, so there is no model to choose.
    voice: VoiceNameSchema,
    voiceLabel: VoiceLabelSchema.optional(),
  })
  .strict();
export const VoiceConnectionSchema = z.discriminatedUnion("provider", [
  GoogleVoiceSchema,
  CustomVoiceSchema,
  ElevenLabsVoiceSchema,
  DeepgramVoiceSchema,
]);
export type VoiceConnection = z.infer<typeof VoiceConnectionSchema>;
export type VoiceProvider = VoiceConnection["provider"];

/**
 * What a save sends: the same connection, with the key left out to keep the one already saved for
 * this provider (and, for another server, this address). The page never holds the saved key.
 */
export const VoiceDraftSchema = z.discriminatedUnion("provider", [
  GoogleVoiceSchema.extend({ apiKey: key.min(1).optional() }),
  CustomVoiceSchema.extend({ apiKey: key.optional() }),
  ElevenLabsVoiceSchema.extend({ apiKey: key.min(1).optional() }),
  DeepgramVoiceSchema.extend({ apiKey: key.min(1).optional() }),
]);
export type VoiceDraft = z.infer<typeof VoiceDraftSchema>;

/**
 * What the slot holds: the connection and a random id that changes on every save. A call keeps
 * the id it started with, so it can tell its connection from a newer one. The id is not made from
 * the key.
 */
const withId = { id: z.uuid() };
export const StoredVoiceSchema = z.discriminatedUnion("provider", [
  GoogleVoiceSchema.extend(withId),
  CustomVoiceSchema.extend(withId),
  ElevenLabsVoiceSchema.extend(withId),
  DeepgramVoiceSchema.extend(withId),
]);

/** What the page may know about the slot. Never the key. */
export const VoiceSettingsSchema = z
  .object({
    provider: VoiceProviderSchema,
    model: z.string().max(160),
    voice: z.string().max(VOICE_NAME_MAX),
    // ElevenLabs and Deepgram: the name of the voice id in `voice`.
    voiceLabel: z.string().max(VOICE_NAME_MAX).optional(),
    baseUrl: z.string().max(2000).optional(),
    hasKey: z.boolean(),
    remembered: z.boolean(),
  })
  .strict();
export type VoiceSettings = z.infer<typeof VoiceSettingsSchema>;

/** A one-way tag of the random save id, never of the credential. Picking a voice keeps it. */
const SampleScopeSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const VoiceSampleSettingsSchema = VoiceSettingsSchema.extend({
  sampleScope: SampleScopeSchema,
});

/** The model that speaks. A Deepgram voice is its own model. */
export function voiceModel(connection: VoiceConnection): string {
  return connection.provider === "deepgram" ? connection.voice : connection.model;
}

/** The values the slot holds that must never reach a model, a chat entry, a log or a line of text. */
export function voiceSecrets(connection: VoiceConnection): string[] {
  return [connection.apiKey].filter(Boolean);
}

/** Every way a voice call ends badly. Each has its own words and its own fix. */
export const VOICE_ERRORS = [
  "voice-not-connected",
  "voice-permission",
  "voice-key-refused",
  "voice-limit",
  "voice-model",
  // ElevenLabs: the voice id is not on the account (any more).
  "voice-unknown-voice",
  "voice-rejected",
  "voice-content",
  "voice-secret",
  "voice-bad-audio",
  "voice-lost",
  "voice-unreachable",
  "voice-stopped",
  "voice-busy",
  "voice-unavailable",
  // Found by the editor, around the call: the words or the connection moved on, or the audio is too long.
  "voice-changed",
  "voice-switched",
  "voice-stale",
  "voice-too-long",
] as const;
export const VoiceErrorSchema = z.enum(VOICE_ERRORS);
export type VoiceError = z.infer<typeof VoiceErrorSchema>;

/** The closed code for anything thrown on the way. Vendor text never gets this far. */
export function voiceError(cause: unknown): VoiceError {
  const parsed = VoiceErrorSchema.safeParse(cause instanceof Error ? cause.message : "");
  return parsed.success ? parsed.data : "voice-unavailable";
}

/** The container the audio really is. Raw PCM is never asked for, so it never comes back. */
export const VoiceFormatSchema = z.enum(["wav", "mp3", "opus", "aac", "flac"]);
export type VoiceFormat = z.infer<typeof VoiceFormatSchema>;
export const VOICE_MIME = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
} as const satisfies Record<VoiceFormat, string>;

/** Google, ElevenLabs and Deepgram make WAV. A server that copies OpenAI's route is asked for MP3, and may answer otherwise. */
export function voiceFormat(provider: VoiceProvider): VoiceFormat {
  return provider === "custom" ? "mp3" : "wav";
}

export const LISTED_VOICE_SITES = {
  elevenlabs: {
    name: "ElevenLabs",
    origin: "https://api.elevenlabs.io",
    keyUrl: "https://elevenlabs.io/app/settings/api-keys",
  },
  deepgram: {
    name: "Deepgram",
    origin: "https://api.deepgram.com",
    // Signs a new person up, then opens the keys page.
    keyUrl: "https://console.deepgram.com/signup?jump=keys",
  },
} as const satisfies Record<ListedVoiceProvider, { name: string; origin: string; keyUrl: string }>;

/** The one origin that receives the voice key and the words. */
export function voiceOrigin(connection: { provider: VoiceProvider; baseUrl?: string }): string {
  if (listsVoices(connection.provider)) return LISTED_VOICE_SITES[connection.provider].origin;
  return connectionOrigin({
    provider: connection.provider,
    ...(connection.baseUrl === undefined ? {} : { baseUrl: connection.baseUrl }),
  });
}

/** Audio the voice owner wrote to the extension's private file space. Only this crosses messaging. */
export const VoiceAudioSchema = z
  .object({
    name: z.string().regex(/^[0-9a-f-]{36}\.(wav|mp3|opus|aac|flac)$/),
    format: VoiceFormatSchema,
    bytes: z.number().int().positive().max(NARRATION_MAX_IMPORT_BYTES),
  })
  .strict()
  .refine((audio) => audio.name.endsWith(`.${audio.format}`));
export type VoiceAudio = z.infer<typeof VoiceAudioSchema>;

/** The extension of a file that holds this audio. Null for a type the voice owner never writes. */
export function voiceExtension(mimeType: string): VoiceFormat | null {
  return VoiceFormatSchema.options.find((format) => VOICE_MIME[format] === mimeType) ?? null;
}

export const VOICE_SAMPLE_TIMEOUT_MS = 30_000;
// A long line takes a while: Gemini needed about 2 s for 1.5 s of audio once. The offscreen page
// waits; the worker stays awake with pings. Past this the reply counts as lost.
export const VOICE_LINE_TIMEOUT_MS = 240_000;

/** The name people read: Google, or the server's own address. */
export function voiceProviderName(connection: {
  provider: VoiceProvider;
  baseUrl?: string | undefined;
}): string {
  if (connection.provider === "google") return PROVIDERS.google.name;
  if (listsVoices(connection.provider)) return LISTED_VOICE_SITES[connection.provider].name;
  try {
    return new URL(connection.baseUrl ?? "").host;
  } catch {
    return connection.baseUrl ?? "";
  }
}

/**
 * The voice a line is spoken with. Google uses the 30 Gemini names. Another server gets the project's voice, or its own saved one while the project still holds a Gemini
 * name (the default, or a pick made for another provider).
 * ponytail: a server voice spelled exactly like a Gemini name reads as the saved voice. The
 * upgrade is a voice kept per provider in the project.
 */
export function lineVoice(
  provider: VoiceProvider,
  projectVoice: string,
  savedVoice: string | null,
): string {
  // The voice is an id from the provider's list, chosen in Settings.
  if (listsVoices(provider)) return savedVoice ?? projectVoice;
  const gemini = NarrationVoiceSchema.safeParse(projectVoice);
  if (provider === "google") {
    if (gemini.success) return gemini.data;
    if (savedVoice && projectVoice === savedVoice) return projectVoice;
    return savedVoice ?? GOOGLE_DEFAULT_VOICE;
  }
  return gemini.success && savedVoice ? savedVoice : projectVoice;
}

const JobKeys = {
  requestId: z.uuid(),
  recordingId: z.uuid(),
  lineId: z.uuid(),
};

/**
 * The intent to make one line's voice with the person's own provider. It is written before the
 * request and kept until the audio is on the line. It holds no key, no text and nothing made from
 * the key. After a request the provider may have billed, it says so in plain codes.
 */
export const VoiceLocalJobSchema = z
  .object({
    ...JobKeys,
    // sha256 of the trimmed words: enough to see that the line still says them.
    textHash: z.string().regex(/^[0-9a-f]{64}$/),
    provider: VoiceProviderSchema,
    // The name people read, as it was when the request went out.
    providerName: z.string().min(1).max(253),
    model: z.string().min(1).max(160),
    voice: VoiceNameSchema,
    connectionId: z.uuid(),
    status: z.enum(["sending", "ready", "failed", "stopped"]),
    error: VoiceErrorSchema.nullable(),
    stopRequested: z.boolean(),
    // The reply, waiting in the private file space until a page has measured and kept it.
    audio: VoiceAudioSchema.nullable(),
    // How long the reply was, when it was too long to keep.
    lengthMs: z.number().positive().nullable(),
    clipId: z.uuid().nullable(),
    previousAudioId: z.uuid().nullable(),
    createdAt: z.number().nonnegative(),
  })
  .strict()
  .refine((job) => (job.status === "failed") === (job.error !== null))
  .refine((job) => job.status === "ready" || job.audio === null);
export type VoiceLocalJob = z.infer<typeof VoiceLocalJobSchema>;
export const VoiceLocalJobsSchema = z.array(VoiceLocalJobSchema).max(NARRATION_MAX_LINES);

export const VOICE_JOBS_PREFIX = "enarro-voice-jobs:";
export function voiceJobsKey(recordingId: string): string {
  z.uuid().parse(recordingId);
  return `${VOICE_JOBS_PREFIX}${recordingId}`;
}

/** The clip this request made, once it is on the line. Another clip, or none, is null. */
export function matchingVoiceAudio(
  line: NarrationLine | undefined,
  job: VoiceLocalJob,
): NarrationClipRef | null {
  const clip = line?.audio;
  return clip?.origin === "generated" &&
    clip.requestId === job.requestId &&
    clip.provider === job.provider &&
    clip.voiceName === job.voice
    ? clip
    : null;
}

const selection = z.object({
  target: z.literal("voice"),
  recordingId: JobKeys.recordingId,
  lineId: JobKeys.lineId,
});
const jobSelection = selection.extend({ requestId: JobKeys.requestId });

export const VoiceRequestSchema = z.discriminatedUnion("type", [
  z.object({ target: z.literal("voice"), type: z.literal("sample-settings") }).strict(),
  z.object({ target: z.literal("voice"), type: z.literal("settings") }).strict(),
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("save-connection"),
      connection: VoiceDraftSchema,
      remember: z.boolean(),
    })
    .strict(),
  // The Google key of the AI connection, copied once in the background. The page never holds it.
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("use-google-key"),
      model: GoogleVoiceSchema.shape.model,
      voice: GoogleVoiceSchema.shape.voice,
      remember: z.boolean(),
    })
    .strict(),
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("choose-voice"),
      voice: VoiceNameSchema,
      // ElevenLabs and Deepgram: the voice's name, kept beside its id.
      label: VoiceLabelSchema.optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("choose-model"),
      model: ModelIdSchema,
    })
    .strict(),
  // Live speech models for a saved voice provider or a form draft before saving.
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("models"),
      provider: VoiceProviderSchema.exclude(["deepgram"]).optional(),
      apiKey: key.optional(),
      baseUrl: z.string().trim().max(2000).optional(),
      useGoogleKey: z.boolean().optional(),
    })
    .strict(),
  // The voices a key can use. The key typed in the form, or else the saved one; the background
  // asks the provider and answers with names, ids and public samples only.
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("voices"),
      provider: z.enum(LISTED_VOICE_PROVIDERS),
      apiKey: key.min(1).optional(),
    })
    .strict(),
  z.object({ target: z.literal("voice"), type: z.literal("forget") }).strict(),
  z
    .object({
      target: z.literal("voice"),
      type: z.literal("sample"),
      text: NarrationTextSchema,
      sampleScope: SampleScopeSchema,
      // A precondition, not an override: only test the voice the person saw on the button.
      voice: VoiceNameSchema,
    })
    .strict(),
  // One line, one paid request. The saved project at this revision says what to speak.
  selection
    .extend({ type: z.literal("generate"), revision: z.number().int().nonnegative() })
    .strict(),
  jobSelection.extend({ type: z.literal("stop") }).strict(),
  // The page kept the reply as this clip.
  jobSelection.extend({ type: z.literal("saved"), clipId: z.uuid() }).strict(),
  // The page could not or should not use the reply.
  jobSelection
    .extend({
      type: z.literal("dropped"),
      reason: z.enum(["voice-bad-audio", "voice-too-long", "voice-stale", "voice-lost"]),
      lengthMs: z.number().positive().optional(),
    })
    .strict(),
]);
export type VoiceRequest = z.infer<typeof VoiceRequestSchema>;

/** The messages about one line's voice. The rest are about the saved connection and the sample. */
export type VoiceJobRequest = Extract<
  VoiceRequest,
  { type: "generate" | "stop" | "saved" | "dropped" }
>;
export function isVoiceJobRequest(message: VoiceRequest): message is VoiceJobRequest {
  return (
    message.type === "generate" ||
    message.type === "stop" ||
    message.type === "saved" ||
    message.type === "dropped"
  );
}

/**
 * One voice a key can use: its id, its name, the languages the provider lists for it and its
 * public sample, an https file the page can play with no key and no charge.
 */
const VoiceEntrySchema = z
  .object({
    id: VoiceNameSchema,
    name: VoiceLabelSchema,
    languages: z.array(z.string().max(16)).max(64),
    previewUrl: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .optional(),
  })
  .strict();
export const VoiceListSchema = z.array(VoiceEntrySchema).max(500);
export type VoiceEntry = z.infer<typeof VoiceEntrySchema>;

/** The voices that speak this language first, its region before others. The rest keep their order. */
export function voicesFor(voices: VoiceEntry[], language: Language): VoiceEntry[] {
  const [base = language] = language.split("-");
  const rank = ({ languages }: VoiceEntry): number => {
    if (languages.includes(language)) return 0;
    return languages.some((item) => item === base || item.startsWith(`${base}-`)) ? 1 : 2;
  };
  return voices.toSorted((a, b) => rank(a) - rank(b));
}

/** One live speech model returned by a voice provider's API. */
const VoiceModelEntrySchema = z
  .object({
    id: ModelIdSchema,
    name: z.string().min(1).max(160).optional(),
  })
  .strict();
export const VoiceModelsSchema = z.array(VoiceModelEntrySchema).max(200);
export type VoiceModelEntry = z.infer<typeof VoiceModelEntrySchema>;

/**
 * Background to the offscreen page: one call. The command names the request and never carries the
 * key: Chrome delivers a runtime message to every open extension page. The offscreen page asks for
 * the connection with `VoiceOwnerRequestSchema` and gets it in a reply that only it receives.
 */
export const SynthesizeCommandSchema = z
  .object({
    type: z.literal("synthesize"),
    requestId: z.uuid(),
    text: NarrationTextSchema,
    // Absent: the connection's own voice.
    voice: VoiceNameSchema.optional(),
    timeoutMs: z.number().int().min(1000).max(VOICE_LINE_TIMEOUT_MS),
  })
  .strict();
export const OffscreenVoiceRequestSchema = z
  .object({
    target: z.literal("offscreen-voice"),
    // The offscreen document this command is for, so a replaced document ignores it.
    contextId: z.uuid(),
    command: z.discriminatedUnion("type", [
      SynthesizeCommandSchema,
      // Stop this request: the call if it is running, or the call if it has not started yet.
      z.object({ type: z.literal("stop"), requestId: z.uuid() }).strict(),
      // Is a call running? The background asks before it writes a new intent.
      z.object({ type: z.literal("busy") }).strict(),
    ]),
  })
  .strict();
export type OffscreenVoiceRequest = z.infer<typeof OffscreenVoiceRequestSchema>;

/**
 * Offscreen page to background: the connection for one request, handed out once. Or a call that
 * ended with audio, whose reply may have had nobody to go to after the worker restarted. Neither
 * carries a key or words.
 */
const ownerAsk = {
  target: z.literal("voice-owner"),
  contextId: z.uuid(),
  requestId: z.uuid(),
};
export const VoiceOwnerRequestSchema = z.discriminatedUnion("type", [
  z.object({ ...ownerAsk, type: z.literal("connection") }).strict(),
  z.object({ ...ownerAsk, type: z.literal("finished"), audio: VoiceAudioSchema }).strict(),
]);
export type VoiceOwnerRequest = z.infer<typeof VoiceOwnerRequestSchema>;
