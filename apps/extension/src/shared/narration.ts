import { z } from "zod";
import { SUPPORTED_LANGUAGES } from "@enarro/shared";
import { NARRATION_MAX_TEXT_LENGTH } from "@enarro/shared/narration";

export const NARRATION_MAX_LINES = 120;
export const NARRATION_SAMPLE_RATE = 48_000;
// ponytail: one ceiling for imported clips. A 32 MiB WAV is about three minutes of 48 kHz stereo; raise it with a streamed decoder.
export const NARRATION_MAX_IMPORT_BYTES = 32 * 1024 * 1024;
// Bound native decoding before it allocates PCM, then check the actual decoded buffer too.
export const NARRATION_MAX_CLIP_DURATION_MS = 180_000;
export const NARRATION_MAX_DECODED_BYTES = 64 * 1024 * 1024;

/**
 * A voice as its provider spells it. Google uses the 30 Gemini names; another server uses
 * whatever its own list says.
 */
export const VOICE_NAME_MAX = 80;
export const VoiceNameSchema = z.string().trim().min(1).max(VOICE_NAME_MAX);
/** Who made a clip. Clips from before every voice was the person's own have none. */
export const VoiceProviderSchema = z.enum(["google", "custom", "elevenlabs", "deepgram"]);

/** Audio saved for one line. Generated audio remembers the exact text it speaks, so an edit marks it out of date. */
export const NarrationClipRefSchema = z
  .object({
    id: z.uuid(),
    origin: z.enum(["generated", "imported"]),
    durationMs: z.number().positive().max(NARRATION_MAX_CLIP_DURATION_MS),
    bytes: z.number().int().positive().max(NARRATION_MAX_IMPORT_BYTES),
    spokenText: z.string().max(NARRATION_MAX_TEXT_LENGTH).nullable(),
    voiceName: VoiceNameSchema.optional(),
    provider: VoiceProviderSchema.optional(),
    requestId: z.uuid().optional(),
  })
  .strict()
  .refine((clip) =>
    clip.origin === "generated" ? clip.spokenText !== null : clip.spokenText === null,
  )
  // Only a generated clip has a provider that made it.
  .refine((clip) => clip.provider === undefined || clip.origin === "generated");
export type NarrationClipRef = z.infer<typeof NarrationClipRefSchema>;

const NarrationLineSchema = z
  .object({
    id: z.uuid(),
    text: z.string().max(NARRATION_MAX_TEXT_LENGTH),
    // Media time from the video playhead. Null until the person places the line.
    startMs: z.number().nonnegative().nullable(),
    // How long a caption without audio stays on screen.
    captionMs: z.number().positive().max(60_000).nullable(),
    audio: NarrationClipRefSchema.nullable(),
    journalId: z.uuid().nullable(),
  })
  .strict();
export type NarrationLine = z.infer<typeof NarrationLineSchema>;

export const NarrationProjectSchema = z
  .object({
    recordingId: z.uuid(),
    revision: z.number().int().nonnegative(),
    // One language per video: the run's language, used by the lines, the caption track and the guide.
    language: z.enum(SUPPORTED_LANGUAGES),
    voice: VoiceNameSchema,
    captions: z.boolean(),
    burnCaptions: z.boolean().optional(),
    lines: z.array(NarrationLineSchema).max(NARRATION_MAX_LINES),
    updatedAt: z.number().nonnegative(),
  })
  .strict()
  .refine((project) => new Set(project.lines.map((line) => line.id)).size === project.lines.length);
export type NarrationProject = z.infer<typeof NarrationProjectSchema>;

export const NarrationClipSchema = z
  .object({
    id: z.uuid(),
    recordingId: z.uuid(),
    blob: z
      .instanceof(Blob)
      .refine((blob) => blob.size > 0 && blob.size <= NARRATION_MAX_IMPORT_BYTES),
    createdAt: z.number().nonnegative(),
  })
  .strict();

export const NarrationExportStatusSchema = z
  .object({
    id: z.uuid(),
    recordingId: z.uuid(),
    revision: z.number().int().nonnegative(),
    plan: z.literal(true).optional(),
    state: z.enum(["running", "complete", "cancelled", "interrupted", "failed"]),
    progress: z.number().min(0).max(1),
    error: z
      .string()
      .regex(/^narration-[a-z-]+$/)
      .nullable(),
    baselineName: z.string().max(180).nullable(),
    result: z
      .object({
        name: z.string().regex(/^[0-9a-f-]{36}\.(?:\d+|plan)\.[0-9a-f-]{36}\.(mp4|webm)$/),
        bytes: z.number().int().positive(),
        mimeType: z.string().max(160),
      })
      .strict()
      .nullable(),
    updatedAt: z.number().nonnegative(),
  })
  .strict()
  .refine((status) =>
    status.state === "complete"
      ? status.result !== null && status.progress === 1
      : status.progress < 1 && status.result === null,
  );
export type NarrationExportStatus = z.infer<typeof NarrationExportStatusSchema>;
export const NarrationExportRequestSchema = z.discriminatedUnion("type", [
  z
    .object({
      target: z.literal("narration-export"),
      type: z.literal("plan"),
      recordingId: z.uuid(),
    })
    .strict(),
  z
    .object({
      target: z.literal("narration-export"),
      type: z.literal("start"),
      recordingId: z.uuid(),
      revision: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ target: z.literal("narration-export"), type: z.literal("status") }).strict(),
  z
    .object({ target: z.literal("narration-export"), type: z.literal("stop"), id: z.uuid() })
    .strict(),
]);
export type NarrationExportRequest = z.infer<typeof NarrationExportRequestSchema>;
export const OffscreenNarrationRequestSchema = z
  .object({
    target: z.literal("offscreen-narration"),
    contextId: z.uuid(),
    command: NarrationExportRequestSchema,
  })
  .strict();

export const NarrationOwnerRequestSchema = z.discriminatedUnion("type", [
  z
    .object({ target: z.literal("narration-owner"), type: z.literal("load"), contextId: z.uuid() })
    .strict(),
  z
    .object({
      target: z.literal("narration-owner"),
      type: z.literal("save"),
      contextId: z.uuid(),
      status: NarrationExportStatusSchema,
    })
    .strict(),
]);
export const NARRATION_EXPORT_KEY = "enarro-narration-export";
