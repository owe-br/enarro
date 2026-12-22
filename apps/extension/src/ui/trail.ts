import { actionLabel, type StepTranslate } from "../modules/recording/exports.ts";
import { MAX_SETUP_LOG, RunSchema, type AgentRun } from "../shared/agent.ts";
import { PressIssueSchema, type JournalEntry, type Recording } from "../shared/protocol.ts";
import { agentStatusKeys, timecode } from "./format.ts";

/** The last action on this step, not an earlier problem the agent worked past. */
export function failedAction(
  run: AgentRun,
  video: readonly JournalEntry[],
): JournalEntry | undefined {
  if (run.status !== "failed") return undefined;
  const entry = (inSetup(run) ? run.setupLog : video)?.at(-1);
  if (!entry || entry.planStep !== run.planStep || entry.outcome === "ok") return undefined;
  return entry;
}

/** A copyable diagnostic, built from fixed fields. Never copy page labels, URLs or notes. */
export function actionLog(
  run: Pick<
    AgentRun,
    | "status"
    | "turns"
    | "notice"
    | "activity"
    | "videoClock"
    | "planStep"
    | "setupLog"
    | "setupCause"
    | "error"
    | "preparing"
    | "recordingId"
  >,
  video: readonly JournalEntry[],
  version: string,
): string {
  const lines = [
    `Enarro ${version} | ${run.status} | turns=${run.turns}`,
    `${inSetup(run) ? "setup" : run.recordingId ? "video" : "plan"} ${run.planStep ?? "-"}`,
  ];
  const cause = run.setupCause ?? RunSchema.shape.setupCause.safeParse(run.error).data;
  if (run.error === "agent-interrupted") {
    lines.push(
      `agent-interrupted | activity=${run.activity?.kind ?? "-"} | notice=${run.notice?.kind ?? "-"} | paused=${!!run.videoClock?.paused}`,
    );
  } else if (cause) lines.push(cause);
  function add(phase: string, entries: readonly JournalEntry[]) {
    for (const entry of entries.slice(-MAX_SETUP_LOG)) {
      const error = entry.error && RunSchema.shape.setupCause.safeParse(entry.error).data;
      const issue = PressIssueSchema.safeParse(entry.pressIssue).data;
      const details = [error, issue && `before-release:${issue}`].filter(Boolean).join(" ");
      lines.push(
        `${phase} ${entry.planStep ?? "-"} +${Math.round(entry.atMs)}ms ${entry.kind} ${entry.outcome} (${Math.round(entry.durationMs)}ms)${details ? ` ${details}` : ""}`,
      );
    }
  }
  add("setup", run.setupLog ?? []);
  add("video", video);
  return lines.join("\n");
}

/** Rows the chat keeps in view while recording. Earlier ones fold behind one button. */
const TRAIL_IN_VIEW = 5;

export interface TrailRow {
  entry: JournalEntry;
  label: string;
  /** Done in the setup steps, before the recording: it has no video time. */
  setup?: boolean;
}

/** What the viewer sees in the video, in order and in one wording. Page reads stay out. */
export function trailRows(entries: readonly JournalEntry[], t: StepTranslate): TrailRow[] {
  return entries.flatMap((entry) => {
    const label = actionLabel(entry, "done", t);
    return label === null ? [] : [{ entry, label }];
  });
}

/** The run's whole trail: what the agent did before recording, then the video's steps. */
export function runRows(
  setupLog: readonly JournalEntry[],
  entries: readonly JournalEntry[],
  t: StepTranslate,
): TrailRow[] {
  return [
    ...trailRows(setupLog, t).map((row) => ({ ...row, setup: true })),
    ...trailRows(entries, t),
  ];
}

/** The newest rows stay in view; `earlier` counts the ones folded above them. */
export function foldTrail<T>(
  rows: readonly T[],
  expanded: boolean,
): { earlier: number; shown: readonly T[] } {
  const earlier = Math.max(0, rows.length - TRAIL_IN_VIEW);
  return { earlier, shown: expanded ? rows : rows.slice(earlier) };
}

/** The errors that end a run during its setup steps, before anything records. */
const SETUP_ENDS: ReadonlySet<string> = new Set(["agent-setup-failed", "agent-setup-stopped"]);

/** The run works on its setup steps, or ended in them. Its planStep counts setup steps then. */
export function inSetup(run: Partial<Pick<AgentRun, "preparing" | "error">>): boolean {
  return run.preparing === true || SETUP_ENDS.has(run.error ?? "");
}

/**
 * The step the agent says it works on, for "Step 3 of 7", or for "Before recording, step 1 of 2"
 * while the setup steps run. Null until it names one.
 */
export function planProgress(
  run: Pick<AgentRun, "plan" | "planStep"> &
    Partial<Pick<AgentRun, "setup" | "preparing" | "error">>,
): { current: number; total: number; step: string; setup: boolean } | null {
  const setup = inSetup(run);
  const list = setup ? (run.setup ?? []) : run.plan;
  const step = run.planStep ? list[run.planStep - 1] : undefined;
  return run.planStep && step !== undefined
    ? { current: run.planStep, total: list.length, step, setup }
    : null;
}

/**
 * A finished run in one line: its status, the steps the video shows and the video's length.
 * A skipped action stays in the fold but is not counted: it never ran, so the video can't show it.
 * Nor is a setup step: it happened before the recording.
 */
export function runSummary(
  status: AgentRun["status"],
  rows: readonly TrailRow[],
  recording: Pick<Recording, "durationMs"> | undefined,
  t: StepTranslate,
): string {
  const word = t(agentStatusKeys[status]);
  if (!recording) return word;
  const duration = timecode(recording.durationMs);
  const count = rows.filter(
    ({ entry, setup }) => !setup && !entry.paused && entry.outcome !== "declined",
  ).length;
  return count
    ? t("runSummary", { status: word, count, duration })
    : t("runSummaryVideo", { status: word, duration });
}
