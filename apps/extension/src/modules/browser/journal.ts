import type { JournalEntry, Recording } from "../../shared/protocol";
import { bounded, ProofError, redactUrl, safeError, UnconfirmedPress } from "./safety";

type Outcome = JournalEntry["outcome"];
type Logged = Pick<JournalEntry, "kind" | "label" | "outcome"> &
  Partial<Pick<JournalEntry, "startedBy" | "note" | "paused">>;

/** `recording`: what the entries belong to and when their clock starts (the video's start). */
export function createJournal(
  recording: Pick<Recording, "id" | "startedAt">,
  onEntry: (entry: JournalEntry) => Promise<void>,
  getUrl: () => string,
) {
  async function write(
    logged: Logged & Pick<JournalEntry, "error" | "pressIssue" | "x" | "y">,
    startedAt: number,
    endedAt = Date.now(),
  ): Promise<void> {
    const entry: JournalEntry = {
      ...logged,
      id: crypto.randomUUID(),
      recordingId: recording.id,
      atMs: Math.max(0, startedAt - recording.startedAt),
      durationMs: Math.max(0, endedAt - startedAt),
      label: logged.label.slice(0, 160),
      url: redactUrl(getUrl()),
    };
    try {
      // A stopped run still saves its final failed step. The write has its own deadline.
      await bounded(() => onEntry(entry));
    } catch {
      throw new ProofError("journal");
    }
  }

  /** Runs one action and logs it. `onError` names the outcome when an error is not a plain failure. */
  async function step<T>(
    kind: JournalEntry["kind"],
    label: string,
    action: () => Promise<T>,
    options: {
      point?: (value: T) => { x: number; y: number };
      onError?: (error: ProofError) => Outcome;
    } = {},
  ): Promise<T> {
    const startedAt = Date.now();
    let result: { ok: true; value: T } | { ok: false; error: ProofError };
    try {
      result = { ok: true, value: await action() };
    } catch (error) {
      result = { ok: false, error: safeError(error) };
    }
    await write(
      {
        kind,
        label,
        outcome: result.ok ? "ok" : (options.onError?.(result.error) ?? "failed"),
        error: result.ok ? null : result.error.message,
        ...(!result.ok && result.error instanceof UnconfirmedPress
          ? { pressIssue: result.error.issue }
          : {}),
        ...(result.ok && options.point ? options.point(result.value) : {}),
      },
      startedAt,
    );
    if (!result.ok) throw result.error;
    return result.value;
  }

  /** Logs what happened without running anything: a declined action or a turn in control. */
  function note(logged: Logged, startedAt: number, endedAt?: number): Promise<void> {
    return write({ ...logged, error: null }, startedAt, endedAt);
  }

  return { step, note };
}
