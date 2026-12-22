import { z } from "zod";
import { DECLINE_NOTE_MAX, PlanCursorSchema, SUPPORTED_LANGUAGES } from "@enarro/shared";

export { PROOF_ORIGIN } from "./fixture.ts";

export const RecordingSchema = z.object({
  id: z.uuid(),
  title: z.string().min(1).max(160),
  source: z.enum(["tab", "display"]),
  // Missing only on older recordings whose language has not been recovered or chosen.
  language: z.enum(SUPPORTED_LANGUAGES).optional(),
  status: z.enum(["recording", "complete", "partial"]),
  owner: z.enum(["offscreen", "display"]),
  tabId: z.number().int().nonnegative().nullable(),
  startedAt: z.number().nonnegative(),
  updatedAt: z.number().nonnegative(),
  endedAt: z.number().nonnegative().nullable(),
  durationMs: z.number().nonnegative(),
  bytes: z.number().int().nonnegative(),
  chunks: z.number().int().nonnegative(),
  mimeType: z.string(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export type Recording = z.infer<typeof RecordingSchema>;

/** Media time at the last pause or resume, sampled by the page that owns MediaRecorder. */
export const VideoClockSchema = z
  .object({
    paused: z.boolean(),
    at: z.number().nonnegative(),
    elapsedMs: z.number().nonnegative(),
  })
  .strict();
export type VideoClock = z.infer<typeof VideoClockSchema>;

export function videoPosition(start: number, clock: VideoClock | undefined, now: number): number {
  if (!clock) return Math.max(0, now - start);
  return clock.elapsedMs + (clock.paused ? 0 : Math.max(0, now - clock.at));
}

// The browser accepted the press. This check prevented release at an unverified target.
export const PressIssueSchema = z.enum([
  "moved",
  "covered",
  "stale",
  "blocked",
  "no-move",
  "no-press",
  "document",
  "page",
  "probe",
]);

export const JournalEntrySchema = z.object({
  id: z.uuid(),
  recordingId: z.uuid(),
  atMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative(),
  // switch: the agent showed another of the run's tabs. Its label is that tab's address.
  // key, type and script: a key press, typing and a script the agent ran on the page.
  kind: z.enum([
    "inspect",
    "click",
    "navigate",
    "credential",
    "fill",
    "scroll",
    "switch",
    "handoff",
    "key",
    "type",
    "script",
  ]),
  label: z.string().max(160),
  // unknown: the action started, then the person took over or stopped, so it may have happened.
  // declined: the action never ran because the person skipped it or took over instead.
  outcome: z.enum(["ok", "failed", "unknown", "declined"]),
  url: z.string(),
  error: z.string().nullable(),
  pressIssue: PressIssueSchema.optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  // On a handoff: whether the agent asked for it or the person pressed Take over.
  startedBy: z.enum(["agent", "person"]).optional(),
  // The journal retains the real wait, even when no frames were recorded during it.
  paused: z.literal(true).optional(),
  // The approved plan step the agent said it was working on. Older entries have none.
  planStep: PlanCursorSchema.optional(),
  // On a skipped action: what the person told the agent to do instead.
  note: z.string().max(DECLINE_NOTE_MAX).optional(),
});
export type JournalEntry = z.infer<typeof JournalEntrySchema>;

export const TargetTabSchema = z.object({
  id: z.number().int().nonnegative(),
  title: z.string(),
  url: z.string(),
});
export type TargetTab = z.infer<typeof TargetTabSchema>;

export const StatusSchema = z.object({
  target: TargetTabSchema.nullable(),
  activeRecordingId: z.uuid().nullable(),
  proofRunning: z.boolean(),
});

export const BackgroundRequestSchema = z.discriminatedUnion("type", [
  z.object({ target: z.literal("background"), type: z.literal("status") }).strict(),
  z.object({ target: z.literal("background"), type: z.literal("open-proof") }).strict(),
  z.object({ target: z.literal("background"), type: z.literal("open-library") }).strict(),
  z.object({ target: z.literal("background"), type: z.literal("open-panel") }).strict(),
  z
    .object({
      target: z.literal("background"),
      type: z.literal("select-tab"),
      tabId: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      target: z.literal("background"),
      type: z.literal("capture-tab"),
      tabId: z.number().int().nonnegative(),
      title: z.string().min(1).max(160),
    })
    .strict(),
  z.object({ target: z.literal("background"), type: z.literal("open-display") }).strict(),
  z
    .object({
      target: z.literal("background"),
      type: z.literal("validate-display"),
      recordingId: z.uuid(),
    })
    .strict(),
  z
    .object({
      target: z.literal("background"),
      type: z.literal("stop"),
      recordingId: z.uuid(),
    })
    .strict(),
  z
    .object({
      target: z.literal("background"),
      type: z.literal("run-proof"),
      recordingId: z.uuid(),
    })
    .strict(),
]);
export type BackgroundRequest = z.infer<typeof BackgroundRequestSchema>;

export const DisplayContextSchema = z.object({ language: z.enum(SUPPORTED_LANGUAGES) }).strict();

export const OffscreenRequestSchema = z.discriminatedUnion("type", [
  z
    .object({
      target: z.literal("offscreen"),
      type: z.literal("capture"),
      streamId: z.string().min(1),
      id: z.uuid(),
      title: z.string().min(1).max(160),
      tabId: z.number().int().nonnegative(),
      // The tab's size in CSS pixels when Start was pressed.
      width: z.number().int().positive().max(16_384),
      height: z.number().int().positive().max(16_384),
      language: z.enum(SUPPORTED_LANGUAGES),
    })
    .strict(),
  // A tab Chrome does not let Enarro capture without a click: its screencast, over a port.
  z
    .object({
      target: z.literal("offscreen"),
      type: z.literal("screencast"),
      id: z.uuid(),
      title: z.string().min(1).max(160),
      tabId: z.number().int().nonnegative(),
      width: z.number().int().positive().max(16_384),
      height: z.number().int().positive().max(16_384),
      language: z.enum(SUPPORTED_LANGUAGES),
    })
    .strict(),
  z
    .object({
      target: z.literal("offscreen"),
      type: z.enum(["stop", "pause", "resume"]),
      recordingId: z.uuid(),
    })
    .strict(),
  z.object({ target: z.literal("offscreen"), type: z.literal("current") }).strict(),
]);

export const DisplayRequestSchema = z
  .object({
    target: z.literal("display"),
    type: z.enum(["stop", "current", "cancel", "pause", "resume"]),
    recordingId: z.uuid(),
  })
  .strict();
