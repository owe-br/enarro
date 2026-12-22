import type { TFunction } from "i18next";
import type { AgentRun } from "../../shared/agent.ts";
import type { JournalEntry, Recording } from "../../shared/protocol.ts";

export interface ExportLabels {
  goal: string;
  plan: string;
  /** Shown above the plan when a step has a time. */
  planTimes: string;
  observed: string;
  noSteps: string;
  recording: string;
  task: string;
  modelReport: string;
  notVerified: string;
  recordingState: string;
  taskState: string;
}

/** Step wording in one language: the recording's for files, the interface's in the panel. */
export type StepTranslate = TFunction;
/** live: in flight, in the panel. done: logged, in the panel. guide: captions, guide and voice-over. */
export type StepForm = "live" | "done" | "guide";
type Step = Pick<JournalEntry, "kind" | "label" | "url" | "outcome" | "startedBy" | "paused">;

/** A page the way people say it: host and path. Null when the text is not a web address. */
function pageName(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.host + (url.pathname === "/" ? "" : url.pathname);
  } catch {
    return null;
  }
}

function actionKeys(kind: Exclude<Step["kind"], "inspect" | "handoff" | "script">, label: string) {
  switch (kind) {
    case "key":
      return { live: "stepKeyLive", done: "stepKeyDone", guide: "stepKey" } as const;
    case "type":
      return { live: "stepTypeLive", done: "stepTypeDone", guide: "stepType" } as const;
    case "click":
      return { live: "stepClickLive", done: "stepClickDone", guide: "stepClick" } as const;
    case "fill":
      return { live: "stepFillLive", done: "stepFillDone", guide: "stepFill" } as const;
    case "credential":
      return {
        live: "stepCredentialLive",
        done: "stepCredentialDone",
        guide: "agentFillPassword",
      } as const;
    case "navigate":
      return { live: "stepNavigateLive", done: "stepNavigateDone", guide: "stepNavigate" } as const;
    case "switch":
      return { live: "stepSwitchLive", done: "stepSwitchDone", guide: "stepSwitch" } as const;
    case "scroll":
      return label === "up"
        ? ({ live: "stepScrollUpLive", done: "stepScrollUpDone", guide: "exportScrollUp" } as const)
        : ({
            live: "stepScrollDownLive",
            done: "stepScrollDownDone",
            guide: "exportScrollDown",
          } as const);
  }
}

/**
 * The one wording of a step, shared by the panel, captions, the guide and voice-over drafts.
 * Null when that form leaves the step out: page reads never show, a handoff has its own card
 * while it lasts, and a declined action is not one of the video's steps.
 */
export function actionLabel(step: Step, form: StepForm, t: StepTranslate): string | null {
  if (step.kind === "inspect") return null;
  // Code the agent ran is not a step a viewer follows. The log keeps it, as evidence.
  if (step.kind === "script")
    return form === "live" || form === "guide" || step.outcome === "declined"
      ? null
      : t("stepScriptDone");
  if (step.kind === "handoff") {
    if (form === "live") return null;
    if (step.paused) return form === "guide" ? null : t("stepVideoPaused");
    if (form === "guide") return t("stepHandoff");
    return t(step.startedBy === "agent" ? "stepHandedOver" : "stepTookOver");
  }
  const keys = actionKeys(step.kind, step.label);
  const values = {
    control: step.label,
    // A tab goes by its site alone: "the facebook.com tab".
    page:
      step.kind === "switch"
        ? (URL.parse(step.label)?.host ?? step.label)
        : (pageName(step.label) ?? pageName(step.url) ?? step.label),
  };
  if (form === "live") return t(keys.live, values);
  const action = t(keys.guide, values);
  switch (step.outcome) {
    case "ok":
      return form === "guide" ? action : t(keys.done, values);
    case "failed":
      return t("stepFailed", { step: action });
    case "unknown":
      return t("stepUnsure", { step: action });
    case "declined":
      return form === "guide" ? null : t("stepSkipped", { step: action });
  }
}

/** The steps a file shows, in its wording. */
function guideSteps(entries: readonly JournalEntry[], t: StepTranslate) {
  return entries.flatMap((entry) => {
    const text = actionLabel(entry, "guide", t);
    return text === null ? [] : [{ entry, text }];
  });
}

/**
 * When each approved plan step began, as the agent tells it: the earliest logged step the files
 * show (no page reads, no skipped actions) while the agent said it worked on that plan step.
 * Keyed by step number from 1. A step with no such entry has no time.
 */
export function planStepStarts(entries: readonly JournalEntry[]): Map<number, JournalEntry> {
  const starts = new Map<number, JournalEntry>();
  for (const entry of entries) {
    if (entry.paused || !entry.planStep || entry.kind === "inspect" || entry.outcome === "declined")
      continue;
    const known = starts.get(entry.planStep);
    if (!known || entry.atMs < known.atMs) starts.set(entry.planStep, entry);
  }
  return starts;
}

function timestamp(milliseconds: number): string {
  const whole = Math.max(0, Math.round(milliseconds));
  const hours = Math.floor(whole / 3_600_000);
  const minutes = Math.floor((whole % 3_600_000) / 60_000);
  const seconds = Math.floor((whole % 60_000) / 1000);
  return `${hours.toString().padStart(2, "0")}:${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}.${(whole % 1000).toString().padStart(3, "0")}`;
}

function plain(text: string): string {
  return text.replace(/\p{Cc}/gu, " ").replaceAll("-->", "→");
}

function markdown(text: string): string {
  return plain(text).replace(/[\\`*_{}[\]()#+.!|<>]/g, "\\$&");
}

export interface CaptionCue {
  startMs: number;
  endMs: number;
  text: string;
}

/** One cue per block. Control characters, including line breaks, become spaces so a cue cannot end early. */
export function webVtt(cues: readonly CaptionCue[]): string {
  const blocks = cues.map((cue) => {
    const escaped = plain(cue.text)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
    return `${timestamp(cue.startMs)} --> ${timestamp(cue.endMs)}\n${escaped}`;
  });
  return `WEBVTT\n\n${blocks.join("\n\n")}\n`;
}

/**
 * The plan's own captions, along the journal in time order: a caption starts each time the step
 * the agent works on changes, page reads included, and ends at the next change or the video's
 * end. A step the agent comes back to shows its caption again. The agent moves its step with a
 * call, and only a logged entry carries it, so a step whose calls log nothing (a wait, its done)
 * shows no caption and the previous one stays up.
 */
export function planCues(
  recording: Pick<Recording, "durationMs">,
  entries: readonly JournalEntry[],
  captions: readonly string[],
): CaptionCue[] {
  const changes: { step: number; startMs: number }[] = [];
  let openingReadsOnly: boolean | undefined;
  for (const entry of [...entries].sort((a, b) => a.atMs - b.atMs)) {
    if (entry.paused || entry.outcome === "declined") continue;
    if (entry.atMs >= recording.durationMs) break;
    // The first page read can precede the model's first step number by several seconds.
    if (!entry.planStep) {
      openingReadsOnly =
        openingReadsOnly !== false && entry.kind === "inspect" && entry.outcome === "ok";
      continue;
    }
    if (entry.planStep === changes.at(-1)?.step) continue;
    const fromStart = !changes.length && entry.planStep === 1 && openingReadsOnly;
    changes.push({ step: entry.planStep, startMs: fromStart ? 0 : entry.atMs });
  }
  return changes.flatMap(({ step, startMs }, index) => {
    const text = captions[step - 1] ?? "";
    const endMs = changes[index + 1]?.startMs ?? recording.durationMs;
    if (!text || Math.round(endMs) <= Math.round(startMs)) return [];
    return [{ startMs, endMs, text }];
  });
}

/**
 * Draft cues use journal offsets, not measured video frames. Waits and failed steps stay in the
 * footage. A plan with captions is captioned with them alone; otherwise each action names itself.
 */
export function captions(
  recording: Recording,
  entries: readonly JournalEntry[],
  t: StepTranslate,
  run: Pick<AgentRun, "captions"> | null = null,
): string {
  if (run?.captions.length) return webVtt(planCues(recording, entries, run.captions));
  const cues = guideSteps(entries, t).flatMap(({ entry, text }, index, all) => {
    const start = Math.min(entry.atMs, recording.durationMs);
    const next = all[index + 1]?.entry.atMs ?? recording.durationMs;
    const end = Math.min(
      recording.durationMs,
      next,
      Math.max(start + 2000, start + entry.durationMs),
    );
    if (Math.round(end) <= Math.round(start)) return [];
    return [{ startMs: start, endMs: end, text }];
  });
  return webVtt(cues);
}

export function writtenGuide(
  recording: Recording,
  entries: readonly JournalEntry[],
  run: AgentRun | null,
  labels: ExportLabels,
  t: StepTranslate,
): string {
  const steps = guideSteps(entries, t);
  const lines = [
    `# ${markdown(recording.title)}`,
    "",
    `${labels.recording}: ${labels.recordingState}`,
    ...(run ? [`${labels.task}: ${labels.taskState}`] : []),
    "",
    labels.notVerified,
  ];
  if (run) {
    const starts = planStepStarts(entries);
    const times = run.plan.map((_, index) => starts.get(index + 1)?.atMs);
    lines.push("", `## ${labels.goal}`, "", markdown(run.draft.goal), "", `## ${labels.plan}`, "");
    // The times are the agent's own account, so the guide says so.
    if (times.some((at) => at !== undefined)) lines.push(labels.planTimes, "");
    lines.push(
      ...run.plan.map((step, index) => {
        const at = times[index];
        return `${index + 1}. ${at === undefined ? "" : `${timestamp(at)} `}${markdown(step)}`;
      }),
    );
  }
  lines.push("", `## ${labels.observed}`, "");
  if (!steps.length) lines.push(labels.noSteps);
  for (const { entry, text } of steps) lines.push(`- ${timestamp(entry.atMs)} ${markdown(text)}`);
  if (run?.message) lines.push("", `## ${labels.modelReport}`, "", markdown(run.message));
  return `${lines.join("\n")}\n`;
}
