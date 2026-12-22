import type { AgentRun } from "../../shared/agent.ts";
import {
  NARRATION_MAX_LINES,
  NARRATION_SAMPLE_RATE,
  NarrationProjectSchema,
  type NarrationLine,
  type NarrationProject,
} from "../../shared/narration.ts";
import type { JournalEntry } from "../../shared/protocol.ts";
import type { VoiceProvider } from "../../shared/voice.ts";
import { planCues, planStepStarts, webVtt } from "../recording/exports.ts";

type LineIssue = "unplaced" | "outside" | "stale-audio";

interface PlacedLine {
  id: string;
  text: string;
  startMs: number;
  endMs: number;
  audioId: string | null;
  sourceStartMs: number;
  sourceEndMs: number;
  holdMs: number;
}

export interface Timeline {
  lines: PlacedLine[];
  issues: { lineId: string; issue: LineIssue }[];
  holds: { atMs: number; durationMs: number }[];
  durationMs: number;
}

// ponytail: use a reading pace until the recording has a measured clip from this voice.
const DEFAULT_CHARACTERS_PER_SECOND = 15;

export function captionDurationMs(text: string): number {
  const readingMs = (text.trim().length / DEFAULT_CHARACTERS_PER_SECOND) * 1000;
  return Math.min(7_000, Math.max(1_500, Math.round(readingMs)));
}

function isBlank(line: NarrationLine): boolean {
  return line.text.trim() === "" && line.audio === null;
}

const samples = (ms: number) => Math.round((ms / 1000) * NARRATION_SAMPLE_RATE);
const ms = (count: number) => (count / NARRATION_SAMPLE_RATE) * 1000;

/** Marked steps set boundaries even if a step has neither a caption nor a voice in this copy. */
function placedLines(lines: readonly NarrationLine[], videoEnd: number) {
  return lines
    .flatMap((line) => {
      if (isBlank(line) || line.startMs === null) return [];
      const start = samples(line.startMs);
      return start <= videoEnd ? [{ line, start }] : [];
    })
    .sort((a, b) => a.start - b.start);
}

interface VoiceWindow {
  availableMs: number;
  speechMs: number;
  estimated: boolean;
  endsAtNextLine: boolean;
}

/** Advice while writing, never an export limit. A text-only draft can become the next spoken line. */
export function voiceWindows(
  lines: readonly NarrationLine[],
  videoDurationMs: number,
  provider: VoiceProvider | null,
  voice: string,
): Map<string, VoiceWindow> {
  let measuredChars = 0;
  let measuredMs = 0;
  for (const { audio } of lines) {
    // A custom server's voice name need not mean the same thing at another address.
    if (
      provider &&
      provider !== "custom" &&
      audio?.origin === "generated" &&
      audio.voiceName === voice &&
      // Clips made with an Enarro account name no provider. Google spoke them.
      (audio.provider ?? "google") === provider &&
      audio.spokenText?.trim()
    ) {
      measuredChars += audio.spokenText.trim().length;
      measuredMs += audio.durationMs;
    }
  }
  const msPerChar = measuredChars
    ? measuredMs / measuredChars
    : 1000 / DEFAULT_CHARACTERS_PER_SECOND;
  const placed = placedLines(lines, samples(videoDurationMs));
  const windows = new Map<string, VoiceWindow>();
  for (const [index, { line, start }] of placed.entries()) {
    const next = placed[index + 1]?.start;
    const endsAtNextLine = next !== undefined && next < samples(videoDurationMs);
    const audio = line.audio;
    const measured = audio && (audio.origin === "imported" || audio.spokenText === line.text);
    windows.set(line.id, {
      availableMs: ms((next ?? samples(videoDurationMs)) - start),
      speechMs: measured ? audio.durationMs : line.text.trim().length * msPerChar,
      estimated: !measured,
      endsAtNextLine,
    });
  }
  return windows;
}

export function lineDurationMs(line: NarrationLine): number {
  return line.audio?.durationMs ?? line.captionMs ?? captionDurationMs(line.text);
}

/** Approved captions follow the original video clock, even across long steps and revisits. */
export function planTimeline(
  entries: readonly JournalEntry[],
  captions: readonly string[],
  durationMs: number,
): Timeline {
  const lines = planCues({ durationMs }, entries, captions).map((cue, index) => ({
    ...cue,
    id: String(index),
    sourceStartMs: cue.startMs,
    sourceEndMs: cue.endMs,
    audioId: null,
    holdMs: 0,
  }));
  return { lines, issues: [], holds: [], durationMs };
}

/** Keep source anchors in the draft. Only the copy waits when a line needs more time. */
export function presentationTimeline(project: NarrationProject, videoDurationMs: number): Timeline {
  NarrationProjectSchema.parse(project);
  if (!Number.isFinite(videoDurationMs) || videoDurationMs <= 0)
    throw new Error("narration-source-unreadable");
  const videoEnd = samples(videoDurationMs);
  const result: Timeline = { lines: [], issues: [], holds: [], durationMs: videoDurationMs };
  const placed = placedLines(project.lines, videoEnd);
  for (const line of project.lines) {
    if (isBlank(line) || (!project.captions && line.audio === null)) continue;
    if (line.audio?.origin === "generated" && line.audio.spokenText !== line.text)
      result.issues.push({ lineId: line.id, issue: "stale-audio" });
    if (line.startMs === null) result.issues.push({ lineId: line.id, issue: "unplaced" });
    else if (samples(line.startMs) > videoEnd)
      result.issues.push({ lineId: line.id, issue: "outside" });
  }
  let added = 0;
  for (const [index, { line, start }] of placed.entries()) {
    if (!project.captions && !line.audio) continue;
    const next = placed[index + 1]?.start ?? videoEnd;
    const room = next - start;
    const desired = samples(lineDurationMs(line));
    // A default caption follows its step. Keep a real clip or an explicitly set reading time in full.
    const length =
      line.audio || line.captionMs !== null || room === 0 ? desired : Math.min(room, desired);
    const extra = Math.max(0, length - room);
    const sourceEnd = start + Math.min(room, length);
    result.lines.push({
      id: line.id,
      text: line.text.trim(),
      audioId: line.audio?.id ?? null,
      sourceStartMs: ms(start),
      sourceEndMs: sourceEnd === videoEnd ? videoDurationMs : ms(sourceEnd),
      holdMs: ms(extra),
      startMs: ms(start + added),
      endMs: ms(start + added + length),
    });
    if (extra <= 0) continue;
    const atMs = next === videoEnd ? videoDurationMs : ms(next);
    const previous = result.holds.at(-1);
    if (previous?.atMs === atMs) previous.durationMs += ms(extra);
    else result.holds.push({ atMs, durationMs: ms(extra) });
    added += extra;
  }
  result.durationMs += ms(added);
  return result;
}

export function hasExportableContent(project: NarrationProject, timeline: Timeline): boolean {
  return timeline.lines.some(
    (line) => line.audioId !== null || (project.captions && line.text !== ""),
  );
}

export function narrationCaptions(timeline: Timeline, clock: "copy" | "original" = "copy"): string {
  const cues = timeline.lines.map((line) => ({
    startMs: clock === "copy" ? line.startMs : line.sourceStartMs,
    endMs: clock === "copy" ? line.endMs : line.sourceEndMs,
    text: line.text,
  }));
  return webVtt(
    cues.filter((cue) => cue.text !== "" && Math.round(cue.startMs) < Math.round(cue.endMs)),
  );
}

/**
 * First draft: the approved plan steps (their captions, when the plan has them, so the voice and
 * the captions say the same thing), or the recorded actions when there was no plan. A plan line
 * starts where the agent said that step began; a step it never reached stays unplaced, like every
 * action line. A step without a caption gets an empty line. A null label leaves the action out.
 */
export function draftLines(
  run: AgentRun | null,
  entries: readonly JournalEntry[],
  label: (entry: JournalEntry) => string | null,
): NarrationLine[] {
  const line = (text: string, journalId: string | null): NarrationLine => ({
    id: crypto.randomUUID(),
    text,
    startMs: null,
    captionMs: null,
    audio: null,
    journalId,
  });
  if (run?.plan.length) {
    const starts = planStepStarts(entries);
    // Plan order, so line N stays step N. The agent may go back a step, so gaps are in time order.
    const lines = run.plan.map((step, index) => {
      const text = run.captions.length ? (run.captions[index] ?? "") : step;
      const start = starts.get(index + 1);
      return start ? { ...line(text, start.id), startMs: start.atMs } : line(text, null);
    });
    const placed = lines
      .filter((value): value is NarrationLine & { startMs: number } => value.startMs !== null)
      .sort((a, b) => a.startMs - b.startMs);
    placed.forEach((value, index) => {
      const gap = (placed[index + 1]?.startMs ?? Infinity) - value.startMs;
      // A caption that would run into the next line ends where it starts.
      if (gap > 0 && gap < captionDurationMs(value.text)) value.captionMs = gap;
    });
    return lines;
  }
  const actions = entries
    .filter((entry) => entry.kind !== "inspect")
    .flatMap((entry) => {
      const text = label(entry);
      return text === null ? [] : [line(text, entry.id)];
    })
    .slice(0, NARRATION_MAX_LINES);
  if (actions.length) return actions;
  return [line("", null)];
}
