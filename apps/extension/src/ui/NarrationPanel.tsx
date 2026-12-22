import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "@enarro/shared";
// no-inline: a data: URL opened in a new tab is blocked by Chrome, so these links must be files.
import fontLicense from "@enarro/ui/assets/fonts/OFL.txt?url&no-inline";
import fontSource from "@enarro/ui/assets/fonts/SOURCE.json?url&no-inline";
import type messages from "../i18n/narration/en.json";
import type { AgentRun } from "../shared/agent.ts";
import type { JournalEntry } from "../shared/protocol.ts";
import {
  NARRATION_MAX_LINES,
  NARRATION_EXPORT_KEY,
  VOICE_NAME_MAX,
  VoiceNameSchema,
  NarrationProjectSchema,
  NarrationExportStatusSchema,
  type NarrationClipRef,
  type NarrationLine,
  type NarrationProject,
  type NarrationExportStatus,
} from "../shared/narration.ts";
import { request } from "../shared/request.ts";
import {
  GOOGLE_VOICE_NAMES,
  VoiceErrorSchema,
  VoiceLocalJobSchema,
  lineVoice,
  voiceError,
  matchingVoiceAudio,
  voiceExtension,
  voiceOrigin,
  listsVoices,
  voiceProviderName,
  type VoiceLocalJob,
} from "../shared/voice.ts";
import { originPermission } from "../modules/browser/safety.ts";
import { discardVoiceFile } from "../modules/voice/files.ts";
import { inspectVoiceReply } from "../modules/voice/receive.ts";
import { actionLabel } from "../modules/recording/exports.ts";
import { readProject, readClip, saveProject } from "../modules/narration/store.ts";
import { measureVideo, clipDurationMs, type VideoFacts } from "../modules/narration/export.ts";
import {
  draftLines,
  presentationTimeline,
  narrationCaptions,
  lineDurationMs,
  hasExportableContent,
} from "../modules/narration/project.ts";
import {
  latestExportFile,
  readReadyExportFile,
  removeExportFiles,
  withExportLock,
  type ExportFile,
} from "../modules/narration/files.ts";
import { EditorDraftSchema, appendDraftText } from "../modules/narration/editor.ts";
import { narrationErrorKey } from "./narrationError.ts";
import { saveBlob } from "./download.ts";
import { clockText, parseClock } from "./editorTime.ts";
import { Icon } from "./Icon.tsx";
import { libraryUrl } from "./navigation.ts";
import { NarrationExportNotice } from "./NarrationExportNotice.tsx";
import { OwnVoiceState } from "./OwnVoiceState.tsx";
import { ScriptTimeline } from "./ScriptTimeline.tsx";
import { usePreferences } from "./usePreferences.ts";
import { useActiveLine, useVoicePreview, type VoicedLine } from "./usePlayerScript.ts";
import { useVoiceChoice, useVoiceJobs, useVoiceProblem, type VoiceProblem } from "./useVoice.ts";
import {
  VoiceSampleButton,
  useVoiceOptionLabel,
  useVoiceSample,
  voiceSampleUrl,
} from "./VoiceSample.tsx";
import { VoiceSampleReplay } from "./VoiceSampleReplay.tsx";

type CaptionTrack = { url: string; language: Language } | null;
type MessageKey = keyof typeof messages;
/** Where a message shows: under the editor's bar, the video copy or one line. */
type Scope = "main" | "export" | `line:${string}`;
const lineScope = (id: string): Scope => `line:${id}`;
/** A message in the editor: one of the strings above, or a voice problem that is already worded. */
type Feedback = { scope: Scope } & ({ key: MessageKey } | { problem: VoiceProblem });
const actionScope = (name: string): Scope =>
  name === "export" || name === "download-copy" || name === "cleanup" ? "export" : "main";
const blankLine = (startMs: number | null): NarrationLine => ({
  id: crypto.randomUUID(),
  text: "",
  startMs,
  captionMs: null,
  audio: null,
  journalId: null,
});
const focusById = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());

/** How long the lines stay still before they save on their own. */
const AUTOSAVE_DELAY_MS = 800;

/** The words for a failed editor action: a cancelled request, a conflict, or a narration code. */
function failureKey(cause: unknown): MessageKey {
  const code = cause instanceof Error ? cause.message : "";
  if (code === "narration-changed") return "conflict";
  if (code.startsWith("narration-")) return narrationErrorKey(cause);
  return "storageFailed";
}

/** Whether Undo would bring a line's audio back, which a save would delete. */
function bringsAudioBack(removed: { line: NarrationLine }[] | null): boolean {
  return removed?.some((entry) => entry.line.audio) ?? false;
}

/**
 * The captions and voice-over editor, laid out like the caption editors people already know
 * (YouTube Studio, Kapwing, VEED): the script on one side, the video with its timeline on the
 * other, and Export at the top. Every line keeps its own times, words and voice. Edits save on
 * their own.
 */
export function NarrationPanel({
  recordingId,
  title,
  backHref,
  language,
  source,
  player,
  playerElement,
  copyRevision,
  evidence,
  exportStatus,
  onCaptions,
  onPreviewCopy,
}: {
  recordingId: string;
  title: string;
  backHref: string;
  language: Language | null;
  source: Blob | null;
  /** The recording's player, with its notes, placed beside the script. */
  player: ReactNode;
  playerElement: HTMLVideoElement | null;
  copyRevision: number | null;
  evidence: { entries: JournalEntry[]; run: AgentRun | null; track: CaptionTrack };
  exportStatus: NarrationExportStatus | null;
  onCaptions: (track: CaptionTrack) => void;
  onPreviewCopy: (copy: { blob: Blob; revision: number } | null) => void;
}) {
  const { t, i18n } = useTranslation("narration");
  const { t: commonT } = useTranslation();
  const { t: p } = useTranslation("providers");
  const regional = usePreferences();
  const [project, setProject] = useState<NarrationProject | null>(null);
  const current = useRef<NarrationProject | null>(null);
  const base = useRef<number | null>(null);
  const [dirty, setDirty] = useState(false);
  // An autosave that failed waits for the next edit or a press on Save, so it never loops.
  const [autosaveFailed, setAutosaveFailed] = useState(false);
  const autosave = useRef<Promise<void>>(Promise.resolve());
  const [conflict, setConflict] = useState<NarrationProject | null>(null);
  const [recovered, setRecovered] = useState<NarrationProject | null>(null);
  const recoveredRef = useRef<NarrationProject | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const [facts, setFacts] = useState<VideoFacts | null>(null);
  const [measureFailed, setMeasureFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const alive = useRef(true);
  const localMedia = useRef(new AbortController());
  const [error, setError] = useState<Feedback | null>(null);
  const [notice, setNotice] = useState<{ key: MessageKey; scope: Scope } | null>(null);
  const voice = useVoiceChoice();
  const voiceJobs = useVoiceJobs(recordingId, () =>
    setError({ key: "storageFailed", scope: "main" }),
  );
  const voiceProblem = useVoiceProblem();
  const sample = useVoiceSample();
  const voiceOption = useVoiceOptionLabel();
  const attemptedVoice = useRef(new Set<string>());
  // The text being typed in another server's voice field. The project only ever holds a whole name.
  const [voiceDraft, setVoiceDraft] = useState<string | null>(null);
  const [copy, setCopy] = useState<ExportFile | null>(null);
  const [cleanup, setCleanup] = useState(false);
  // ponytail: one level of undo for removing lines, until the next edit. A save deletes the removed
  // lines' audio clips, so while the undo brings audio back, nothing saves on its own.
  const [removed, setRemoved] = useState<{ line: NarrationLine; index: number }[] | null>(null);
  const undoButton = useRef<HTMLButtonElement>(null);
  const draftKey = `enarro-narration-editor:${recordingId}`;
  const seconds = (ms: number) =>
    new Intl.NumberFormat(regional.formatLocale, { maximumFractionDigits: 1 }).format(ms / 1000);
  const clock = (ms: number) => clockText(ms, regional.formatLocale);
  const list = (numbers: number[]) =>
    new Intl.ListFormat(regional.formatLocale, { type: "conjunction" }).format(numbers.map(String));

  useEffect(() => {
    alive.current = true;
    localMedia.current = new AbortController();
    return () => {
      alive.current = false;
      localMedia.current.abort();
    };
  }, []);
  useEffect(() => {
    if (removed) undoButton.current?.focus();
  }, [removed]);

  function keepDraft(next: NarrationProject, expected = base.current, isDirty = true): void {
    try {
      sessionStorage.setItem(
        draftKey,
        JSON.stringify({
          baseRevision: expected,
          dirty: isDirty,
          project: next,
          recovered: recoveredRef.current,
        }),
      );
    } catch {
      setError({ key: "storageFailed", scope: "main" });
    }
  }
  function edit(next: NarrationProject): void {
    current.current = next;
    setProject(next);
    setDirty(true);
    setAutosaveFailed(false);
    setNotice(null);
    setRemoved(null);
    keepDraft(next);
  }
  function editLine(id: string, patch: Partial<NarrationLine>): void {
    const next = current.current;
    if (next)
      edit({
        ...next,
        lines: next.lines.map((line) => (line.id === id ? { ...line, ...patch } : line)),
      });
  }

  useEffect(() => {
    if (!language) return;
    const lifecycle = { active: true };
    void (async () => {
      const saved = await readProject(recordingId);
      const fixed = i18n.getFixedT(language, "translation");
      const draft = sessionStorage.getItem(draftKey);
      const parsed = draft === null ? null : EditorDraftSchema.parse(JSON.parse(draft));
      if (
        parsed &&
        (parsed.project.recordingId !== recordingId || parsed.project.language !== language)
      )
        throw new Error("narration-changed");
      const local = parsed?.dirty ? parsed : null;
      const next =
        local?.project ??
        saved ??
        NarrationProjectSchema.parse({
          recordingId,
          revision: 0,
          language,
          voice: "Kore",
          captions: evidence.track !== null,
          burnCaptions: evidence.track !== null,
          lines: draftLines(evidence.run, evidence.entries, (entry) =>
            actionLabel(entry, "guide", fixed),
          ),
          updatedAt: Date.now(),
        });
      if (!lifecycle.active) return;
      base.current = local ? local.baseRevision : (saved?.revision ?? null);
      current.current = next;
      recoveredRef.current = parsed?.recovered ?? null;
      setRecovered(parsed?.recovered ?? null);
      setProject(next);
      setDirty(local !== null || saved === null);
      setConflict(local && (saved?.revision ?? null) !== local.baseRevision ? saved : null);
      setLoadError(false);
    })().catch(() => {
      if (lifecycle.active) setLoadError(true);
    });
    return () => {
      lifecycle.active = false;
    };
    // The recording's language and first draft are immutable. UI language changes only relabel controls.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [recordingId, language, loadVersion]);

  useEffect(() => {
    if (!source) return;
    let live = true;
    const controller = new AbortController();
    void measureVideo(source, controller.signal).then(
      (value) => {
        if (live) {
          setFacts(value);
          setMeasureFailed(false);
        }
      },
      () => {
        if (live) setMeasureFailed(true);
      },
    );
    return () => {
      live = false;
      controller.abort();
    };
  }, [source]);

  const timeline = project && facts ? presentationTimeline(project, facts.durationMs) : null;
  // The script as the editor shows it: every line with words, whether or not the export will carry
  // it. With captions off, a line with no voice yet still has its block and its problems.
  const scriptView =
    project && facts
      ? presentationTimeline({ ...project, captions: true }, facts.durationMs)
      : null;
  const playingCopy = copyRevision !== null;
  const matchingScript = !playingCopy || (!dirty && copyRevision === project?.revision);
  const captionText =
    project?.captions &&
    timeline &&
    matchingScript &&
    !timeline.issues.length &&
    !(playingCopy && project.burnCaptions)
      ? narrationCaptions(timeline, playingCopy ? "copy" : "original")
      : null;
  useEffect(() => {
    // Until an editor track takes over, leave the plan captions on the original.
    if (!captionText || !language) return;
    const url = URL.createObjectURL(new Blob([captionText], { type: "text/vtt" }));
    onCaptions({ url, language });
    return () => {
      onCaptions(null);
      URL.revokeObjectURL(url);
    };
  }, [captionText, language, onCaptions]);

  // The original plays with every line's voice, the way the copy will sound. A copy already has it.
  const voiced: VoicedLine[] = (timeline?.lines ?? []).flatMap((placed) => {
    const line = project?.lines.find((entry) => entry.id === placed.id);
    return line?.audio && placed.audioId
      ? [{ ...placed, audioId: placed.audioId, durationMs: line.audio.durationMs }]
      : [];
  });
  const loadClip = useCallback((id: string) => readClip(id), []);
  useVoicePreview(playerElement, voiced, loadClip, !playingCopy);
  const activeId = useActiveLine(playingCopy ? null : playerElement, scriptView?.lines ?? []);
  // The script follows the video while it plays, unless the person is writing in it.
  useEffect(() => {
    if (!activeId || !playerElement || playerElement.paused) return;
    if (document.activeElement?.closest(".script-lines")) return;
    document.querySelector(`[data-line-id="${activeId}"]`)?.scrollIntoView({
      block: "nearest",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }, [activeId, playerElement]);

  useEffect(() => {
    let live = true;
    void latestExportFile(recordingId).then(
      (value) => {
        if (live) setCopy(value);
      },
      (cause: unknown) => {
        if (!(cause instanceof DOMException && cause.name === "NotFoundError") && live)
          setError({ key: "loadCopiesFailed", scope: "export" });
      },
    );
    return () => {
      live = false;
    };
  }, [recordingId, exportStatus?.updatedAt]);
  useEffect(() => {
    void request(
      { target: "narration-export", type: "status" },
      NarrationExportStatusSchema.nullable(),
    ).catch(() => {
      if (alive.current) setError({ key: "loadCopiesFailed", scope: "export" });
    });
  }, []);

  async function refreshConflict(): Promise<void> {
    const latest = await readProject(recordingId);
    if (alive.current) setConflict(latest);
  }
  async function save(
    signal?: AbortSignal,
    clip?: { id: string; blob: Blob },
  ): Promise<NarrationProject> {
    const snapshot = current.current;
    if (!snapshot) throw new Error("narration-project-missing");
    const saved = await saveProject(snapshot, base.current, clip, signal);
    base.current = saved.revision;
    if (alive.current) setRemoved((gone) => (bringsAudioBack(gone) ? null : gone));
    if (current.current === snapshot) {
      current.current = saved;
      if (alive.current) {
        setProject(saved);
        setDirty(false);
        setConflict(null);
      }
      if (recoveredRef.current) keepDraft(saved, saved.revision, false);
      else sessionStorage.removeItem(draftKey);
    } else if (current.current) {
      const edited = { ...current.current, revision: saved.revision };
      current.current = edited;
      if (alive.current) {
        setProject(edited);
        setDirty(true);
      }
      keepDraft(edited, saved.revision);
    }
    return saved;
  }
  // The provider and model the editor shows. The words of a problem name them.
  const ownContext = () => ({
    provider: voice.saved ? voiceProviderName(voice.saved) : "",
    model: voice.saved?.model ?? "",
  });
  async function act(
    name: string,
    work: () => Promise<void> | void,
    lineId?: string,
  ): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      // The work reads the lines as they are now, so a save already on its way finishes first.
      await autosave.current;
      await work();
    } catch (cause) {
      if (alive.current) {
        const code = cause instanceof Error ? cause.message : "";
        const scope = lineId ? lineScope(lineId) : actionScope(name);
        const voiceCode = VoiceErrorSchema.safeParse(code);
        if (voiceCode.success)
          setError({ problem: voiceProblem(voiceCode.data, ownContext()), scope });
        else setError({ key: failureKey(cause), scope });
        if (code === "narration-changed") await refreshConflict();
      }
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(null);
    }
  }

  async function commitClip(
    lineId: string,
    blob: Blob,
    ref: NarrationClipRef,
    signal?: AbortSignal,
  ): Promise<void> {
    const previous = current.current;
    if (!previous?.lines.some((line) => line.id === lineId)) throw new Error("narration-changed");
    const next = {
      ...previous,
      lines: previous.lines.map((line) => (line.id === lineId ? { ...line, audio: ref } : line)),
    };
    current.current = next;
    try {
      await save(signal, { id: ref.id, blob });
    } catch (error) {
      // Do not write an unsaved clip ID into state or sessionStorage.
      if (current.current === next) current.current = previous;
      throw error;
    }
  }
  function audioBlob(audio: NarrationClipRef | null): Promise<Blob> {
    if (!audio) return Promise.reject(new Error("narration-clip-missing"));
    return readClip(audio.id);
  }
  /**
   * The reply an own provider sent, waiting in the private file space. It is checked against the
   * line, measured, kept as the line's clip, and only then removed from the file space.
   */
  async function receiveVoice(job: VoiceLocalJob): Promise<void> {
    const line = current.current?.lines.find((entry) => entry.id === job.lineId);
    if (!line || !job.audio) throw new Error("narration-changed");
    const where = {
      target: "voice",
      recordingId,
      lineId: job.lineId,
      requestId: job.requestId,
    } as const;
    // A clip from this very request is already on the line when only the last message was lost.
    let clipId = matchingVoiceAudio(line, job)?.id;
    if (!clipId) {
      const receipt = await inspectVoiceReply(job, line);
      if (receipt.kind === "drop") {
        await request(
          {
            ...where,
            type: "dropped",
            reason: receipt.reason,
            ...(receipt.lengthMs === undefined ? {} : { lengthMs: receipt.lengthMs }),
          },
          VoiceLocalJobSchema,
        );
        await discardVoiceFile(job.audio.name).catch(() => undefined);
        return;
      }
      clipId = crypto.randomUUID();
      await commitClip(line.id, receipt.blob, {
        id: clipId,
        origin: "generated",
        durationMs: receipt.durationMs,
        bytes: receipt.blob.size,
        spokenText: line.text,
        voiceName: job.voice,
        provider: job.provider,
        requestId: job.requestId,
      });
    }
    await request({ ...where, type: "saved", clipId }, VoiceLocalJobSchema);
    await discardVoiceFile(job.audio.name).catch(() => undefined);
  }

  // A reply that came while no page was open, or before the last edit was saved, is added once the
  // line says the same words. It is a local step: it never sends a request.
  useEffect(() => {
    if (busyRef.current || dirty || conflict || !project) return;
    const waiting = voiceJobs.find(
      (record) =>
        record.status === "ready" &&
        record.audio !== null &&
        !record.clipId &&
        !attemptedVoice.current.has(record.requestId) &&
        project.lines.some((line) => line.id === record.lineId),
    );
    if (!waiting) return;
    attemptedVoice.current.add(waiting.requestId);
    void act(`receive:${waiting.lineId}`, () => receiveVoice(waiting), waiting.lineId);
    // oxlint-disable-next-line react/exhaustive-deps
  }, [project, voiceJobs, dirty, conflict, busy]);

  // Edits save on their own a moment after the typing stops, like other editors. Not during a
  // conflict, after a failed save, or while Undo would bring back a line's audio.
  const autosaves = dirty && !conflict && !autosaveFailed && !bringsAudioBack(removed);
  useEffect(() => {
    if (!autosaves || busy !== null) return;
    const timer = setTimeout(() => {
      if (busyRef.current) return;
      autosave.current = save().then(
        () => undefined,
        async (cause: unknown) => {
          if (!alive.current) return;
          setAutosaveFailed(true);
          setError({ key: failureKey(cause), scope: "main" });
          if (cause instanceof Error && cause.message === "narration-changed")
            await refreshConflict();
        },
      );
    }, AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
    // Each new version of the lines restarts the wait; save reads the newest lines itself.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [project, autosaves, busy]);

  // Who speaks: the provider saved in Settings, or null when none is.
  const ownVoice = voice.saved;
  const way = ownVoice?.provider ?? null;
  async function recoverDraft(append: boolean): Promise<void> {
    const local = current.current;
    const latest = await readProject(recordingId);
    if (!local || !latest) throw new Error("narration-changed");
    recoveredRef.current = local;
    setRecovered(local);
    const next = append ? appendDraftText(latest, local) : latest;
    base.current = latest.revision;
    current.current = next;
    setProject(next);
    setConflict(null);
    setDirty(append);
    keepDraft(next, latest.revision, append);
  }

  const thisExport =
    !exportStatus?.plan && exportStatus?.recordingId === recordingId ? exportStatus : null;
  const exportRunning = exportStatus?.state === "running";
  const settingsLink = (
    <a className="button secondary" href={libraryUrl("#settings/voice")}>
      <Icon name="settings" size={18} />
      {t("openVoiceSettings")}
    </a>
  );
  const feedback = (scope: Scope) => (
    <>
      {error?.scope === scope && !("key" in error && error.key === "conflict" && conflict) && (
        <div className="feedback error" role="alert">
          <p>{"problem" in error ? error.problem.text : t(error.key)}</p>
          {"key" in error && error.key === "loadCopiesFailed" && (
            <div className="actions">
              <button className="secondary" onClick={() => location.reload()}>
                <Icon name="refreshCw" size={18} />
                {t("reloadRecording")}
              </button>
            </div>
          )}
          {"problem" in error && error.problem.fix && <div className="actions">{settingsLink}</div>}
        </div>
      )}
      {notice?.scope === scope && (
        <p role="status" className="hint">
          {t(notice.key)}
        </p>
      )}
    </>
  );
  const back = (
    <a className="button quiet icon-link" href={backHref} title={t("backToVideo")}>
      <Icon name="arrowLeft" />
      <span className="sr-only">{t("backToVideo")}</span>
    </a>
  );
  const heading = (
    <div className="editor-title">
      <h1 id="narration-heading" tabIndex={-1}>
        {t("heading")}
      </h1>
      <p title={title}>{title}</p>
    </div>
  );
  if (!language || !project)
    return (
      <section className="narration-editor" aria-labelledby="narration-heading">
        <header className="editor-bar">
          {back}
          {heading}
        </header>
        <div className="editor-state">
          {!language ? (
            <p>{t("languageRequired", { section: commonT("moreExports") })}</p>
          ) : loadError ? (
            <div className="feedback error" role="alert">
              <p>{t("loadFailed")}</p>
              <div className="actions">
                <button className="secondary" onClick={() => setLoadVersion((value) => value + 1)}>
                  <Icon name="refreshCw" size={18} />
                  {t("openAgain")}
                </button>
              </div>
            </div>
          ) : (
            <p className="hint" role="status">
              {t("loading")}
            </p>
          )}
        </div>
      </section>
    );

  /** Media time on the original player, or null while it can't say. */
  const playheadMs = () =>
    !playingCopy && playerElement && Number.isFinite(playerElement.currentTime)
      ? Math.round(playerElement.currentTime * 1000)
      : null;
  const addLine = () => {
    const at = playheadMs();
    const line = blankLine(at);
    // A new line goes after the last one that starts before it, so the script stays in time order.
    const after =
      at === null
        ? project.lines.length
        : project.lines.findLastIndex((entry) => entry.startMs !== null && entry.startMs <= at) + 1;
    const lines = [...project.lines];
    lines.splice(after, 0, line);
    edit({ ...project, lines });
    focusById(`words-${line.id}`);
  };
  const removeLines = (ids: string[]) => {
    const gone = project.lines.flatMap((line, index) =>
      ids.includes(line.id) ? [{ line, index }] : [],
    );
    edit({ ...project, lines: project.lines.filter((line) => !ids.includes(line.id)) });
    setRemoved(gone);
  };
  const seek = (ms: number) => {
    if (playerElement) playerElement.currentTime = ms / 1000;
  };
  /** Times refer to the original, so a press while the copy plays brings the original back first. */
  const playFrom = (ms: number) => {
    if (playingCopy) onPreviewCopy(null);
    else if (playerElement) {
      playerElement.currentTime = ms / 1000;
      void playerElement.play().catch(() => undefined);
    }
  };

  const shownVoice = lineVoice(way ?? "google", project.voice, ownVoice?.voice ?? null);
  const voiceLabel = (name: string) => (ownVoice?.voice === name && ownVoice.voiceLabel) || name;
  const voiceReady = ownVoice !== null;
  // One request at a time: the provider's reply for another line is still on its way.
  const anyOwnSending = voiceJobs.some((record) => record.status === "sending");
  /** Trim a line's words and put the voice that will speak them in the project the request reads. */
  const prepareLine = (lineId: string, voiceName: string) => {
    const base = current.current;
    if (!base) return;
    edit({
      ...base,
      voice: voiceName,
      lines: base.lines.map((entry) =>
        entry.id === lineId ? { ...entry, text: entry.text.trim() } : entry,
      ),
    });
  };
  function generate(line: NarrationLine): void {
    if (!ownVoice) return;
    void act(
      `generate:${line.id}`,
      async () => {
        // Permission first: the click's user gesture must reach Chrome's prompt.
        const granted = await chrome.permissions.request({
          origins: [originPermission(voiceOrigin(ownVoice))],
        });
        if (!granted) throw new Error("voice-permission");
        prepareLine(line.id, shownVoice);
        const saved = await save();
        await request(
          {
            target: "voice",
            type: "generate",
            recordingId,
            lineId: line.id,
            revision: saved.revision,
          },
          VoiceLocalJobSchema,
        );
      },
      line.id,
    );
  }

  const issuesOf = (id: string) =>
    new Set(scriptView?.issues.filter((issue) => issue.lineId === id).map((issue) => issue.issue));
  const numbered = (issue: "unplaced" | "outside" | "stale-audio") =>
    project.lines.flatMap((line, index) => (issuesOf(line.id).has(issue) ? [index + 1] : []));
  const unplaced = numbered("unplaced");
  const outside = numbered("outside");
  const stale = numbered("stale-audio");

  const rows: ReactElement[] = project.lines.map((line, index) => {
    const number = index + 1;
    const ownJob = voiceJobs.find((entry) => entry.lineId === line.id);
    const ownPending = ownJob?.status === "sending";
    const issues = issuesOf(line.id);
    const lineBusy = busy?.endsWith(`:${line.id}`) ?? false;
    const placed = timeline?.lines.find((entry) => entry.id === line.id);
    const generating = (lineBusy && (busy?.startsWith("generate:") ?? false)) || ownPending;
    const canGenerate =
      voiceReady && !!line.text.trim() && busy === null && !generating && !anyOwnSending;
    const endMs = line.startMs === null ? null : line.startMs + lineDurationMs(line);
    const menuId = `line-menu-${line.id}`;
    return (
      <li
        key={line.id}
        className="script-line narration-line"
        data-line-id={line.id}
        data-active={line.id === activeId || undefined}
        data-problem={issues.size > 0 || undefined}
      >
        <div className="line-head">
          <span className="line-number" aria-hidden="true">
            {number}
          </span>
          <span className="line-times">
            <ClockField
              id={`start-${line.id}`}
              field="narration-start"
              label={t("startLabel", { number })}
              valueMs={line.startMs}
              placeholder="-:--"
              locale={regional.formatLocale}
              problem={issues.has("unplaced") || issues.has("outside")}
              onCommit={(ms) => editLine(line.id, { startMs: ms })}
            />
            <button
              className="quiet icon-button line-place"
              data-action="narration-place"
              aria-label={t("setStart", { number })}
              title={t("setStartHint")}
              onClick={() => {
                const at = playheadMs();
                if (at === null) {
                  if (playingCopy) onPreviewCopy(null);
                  else setError({ key: "openPlayer", scope: lineScope(line.id) });
                  return;
                }
                editLine(line.id, { startMs: at });
              }}
            >
              <Icon name="clock" size={18} />
            </button>
            <span className="line-dash" aria-hidden="true">
              –
            </span>
            {endMs !== null && project.captions && !line.audio ? (
              <ClockField
                id={`end-${line.id}`}
                field="narration-end"
                label={t("endLabel", { number })}
                valueMs={endMs}
                locale={regional.formatLocale}
                onCommit={(ms) => {
                  const length = ms === null || line.startMs === null ? null : ms - line.startMs;
                  if (length === null || (length > 0 && length <= 60_000))
                    editLine(line.id, { captionMs: length });
                  else setError({ key: "endTooEarly", scope: lineScope(line.id) });
                }}
              />
            ) : (
              <span className="line-end">{endMs === null ? "" : clock(endMs)}</span>
            )}
          </span>
          <span className="line-tools">
            <button
              className="quiet icon-button"
              data-action="narration-play-line"
              aria-label={t("playLine", { number })}
              title={t("playLine", { number })}
              disabled={line.startMs === null}
              onClick={() => line.startMs !== null && playFrom(line.startMs)}
            >
              <Icon name="play" size={18} />
            </button>
            {line.audio && !issues.has("stale-audio") ? (
              <span
                className="line-voice"
                title={
                  line.audio.origin === "imported"
                    ? t("imported")
                    : line.audio.voiceName
                      ? t("generatedVoice", { voice: voiceLabel(line.audio.voiceName) })
                      : t("olderVoice")
                }
              >
                <Icon name="volume2" size={16} />
                {t("secondsValue", { seconds: seconds(line.audio.durationMs) })}
              </span>
            ) : (
              voiceReady && (
                <button
                  className="secondary small line-generate"
                  data-action="narration-generate"
                  disabled={!canGenerate}
                  title={anyOwnSending && !ownPending ? t("ownOtherBusy") : undefined}
                  onClick={() => generate(line)}
                >
                  <Icon name="audioLines" size={16} />
                  {generating ? t("generating") : t(line.audio ? "generateAgain" : "generate")}
                </button>
              )
            )}
            <button
              className="quiet icon-button"
              popoverTarget={menuId}
              aria-label={t("lineActions", { number })}
              title={t("lineActions", { number })}
            >
              <Icon name="ellipsis" size={18} />
            </button>
            <div id={menuId} popover="auto" className="line-menu">
              {line.audio && voiceReady && !issues.has("stale-audio") && (
                <button
                  className="quiet"
                  data-action="narration-generate"
                  disabled={!canGenerate}
                  onClick={() => {
                    document.getElementById(menuId)?.hidePopover();
                    generate(line);
                  }}
                >
                  <Icon name="audioLines" size={18} />
                  {t("generateAgain")}
                </button>
              )}
              <label className="line-menu-item">
                <Icon name="folderOpen" size={18} />
                {lineBusy && busy?.startsWith("import:") ? t("working") : t("import")}
                <input
                  className="sr-only"
                  type="file"
                  data-action="narration-import"
                  accept="audio/*"
                  disabled={busy !== null}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    document.getElementById(menuId)?.hidePopover();
                    if (!file) return;
                    void act(
                      `import:${line.id}`,
                      async () => {
                        const durationMs = await clipDurationMs(file, localMedia.current.signal);
                        await commitClip(
                          line.id,
                          file,
                          {
                            id: crypto.randomUUID(),
                            origin: "imported",
                            durationMs,
                            bytes: file.size,
                            spokenText: null,
                          },
                          localMedia.current.signal,
                        );
                      },
                      line.id,
                    );
                  }}
                />
              </label>
              {line.audio && (
                <>
                  <button
                    className="quiet"
                    disabled={busy !== null}
                    onClick={() => {
                      document.getElementById(menuId)?.hidePopover();
                      void act(
                        `download:${line.id}`,
                        async () => {
                          const blob = await audioBlob(line.audio);
                          // The name follows what the file really is, not the provider's promise.
                          const extension = voiceExtension(blob.type);
                          saveBlob(
                            blob,
                            `enarro-${number}-${line.audio?.origin === "generated" ? "voice" : "audio"}${extension ? `.${extension}` : ""}`,
                          );
                          setNotice({ key: "downloadStarted", scope: lineScope(line.id) });
                        },
                        line.id,
                      );
                    }}
                  >
                    <Icon name="download" size={18} />
                    {t("downloadAudio")}
                  </button>
                  <button
                    className="quiet"
                    disabled={busy !== null}
                    onClick={() => {
                      document.getElementById(menuId)?.hidePopover();
                      editLine(line.id, { audio: null });
                    }}
                  >
                    <Icon name="x" size={18} />
                    {t("removeAudio")}
                  </button>
                </>
              )}
              <button
                className="quiet danger-text"
                data-action="narration-remove"
                disabled={busy !== null || ownPending}
                onClick={() => {
                  document.getElementById(menuId)?.hidePopover();
                  removeLines([line.id]);
                }}
              >
                <Icon name="trash" size={18} />
                {t("removeLine", { number })}
              </button>
            </div>
          </span>
        </div>
        <textarea
          lang={language}
          id={`words-${line.id}`}
          data-field="narration-text"
          aria-label={t("line", { number })}
          value={line.text}
          maxLength={2_000}
          rows={1}
          placeholder={t("linePlaceholder")}
          onChange={(event) => editLine(line.id, { text: event.target.value })}
        />
        {issues.has("stale-audio") && (
          <p className="line-note">
            <Icon name="circleAlert" size={16} />
            {t("staleTag")}
          </p>
        )}
        {placed && Math.round(placed.holdMs / 100) > 0 && (
          <p className="line-note quiet-note">
            {t("holdPicture", { seconds: seconds(placed.holdMs) })}
          </p>
        )}
        {ownJob && (
          <OwnVoiceState
            job={ownJob}
            receiving={busy === `receive:${line.id}`}
            mustSave={(dirty && !autosaves) || conflict !== null}
            busy={busy !== null}
            onStop={() => {
              void request(
                {
                  target: "voice",
                  type: "stop",
                  recordingId,
                  lineId: line.id,
                  requestId: ownJob.requestId,
                },
                VoiceLocalJobSchema,
              ).catch((cause: unknown) =>
                setError({
                  problem: voiceProblem(voiceError(cause), ownContext()),
                  scope: lineScope(line.id),
                }),
              );
            }}
            onAdd={() => {
              void act(`receive:${line.id}`, () => receiveVoice(ownJob), line.id);
            }}
          />
        )}
        {feedback(lineScope(line.id))}
      </li>
    );
  });
  if (removed?.length) {
    const first = removed[0]?.index ?? 0;
    rows.splice(
      Math.min(first, rows.length),
      0,
      <li key="removed" className="narration-removed">
        <p role="status">
          {removed.length === 1
            ? t("lineRemoved", { number: first + 1 })
            : t("linesRemoved", { count: removed.length })}
        </p>
        <button
          ref={undoButton}
          className="text-action"
          onClick={() => {
            const lines = [...project.lines];
            for (const { line, index } of removed) lines.splice(index, 0, line);
            edit({ ...project, lines });
            if (removed[0]) focusById(`words-${removed[0].line.id}`);
          }}
        >
          <Icon name="rotateCcw" size={18} />
          {t("undo")}
        </button>
      </li>,
    );
  }

  const exportDisabled = busy !== null || exportRunning;
  const sourceName =
    way === null || way === "custom" ? p("voiceCustom") : voiceProviderName({ provider: way });
  const pickVoice = (name: string) => {
    edit({ ...project, voice: VoiceNameSchema.parse(name) });
    sample.play(voiceSampleUrl(name, project.language));
  };

  let saveStatus: MessageKey = "saved";
  if (dirty) saveStatus = autosaves ? "saving" : "localDraft";

  return (
    <section className="narration-editor" aria-labelledby="narration-heading" data-dirty={dirty}>
      <header className="editor-bar">
        {back}
        {heading}
        <p className="narration-save-state" role="status" data-dirty={dirty}>
          {dirty ? (
            <span className="narration-unsaved" aria-hidden="true" />
          ) : (
            <Icon name="circleCheck" size={16} />
          )}
          {t(saveStatus)}
        </p>
        {dirty && !autosaves && (
          <button
            className="secondary"
            data-action="narration-save"
            disabled={busy !== null}
            onClick={() => {
              void act("save", async () => {
                await save();
              });
            }}
          >
            {busy === "save" ? t("saving") : t("save")}
          </button>
        )}
        <button
          data-action="narration-export"
          disabled={exportDisabled}
          onClick={() => {
            void act("export", async () => {
              if (!facts || !timeline) throw new Error("narration-source-unreadable");
              if (timeline.issues.length) throw new Error("narration-unplaced");
              if (!hasExportableContent(project, timeline)) throw new Error("narration-empty");
              const saved = await save();
              await request(
                {
                  target: "narration-export",
                  type: "start",
                  recordingId,
                  revision: saved.revision,
                },
                NarrationExportStatusSchema,
              );
            });
          }}
        >
          <Icon name="clapperboard" size={18} />
          {busy === "export" ? t("working") : t("export")}
        </button>
      </header>

      <div className="editor-notes">
        {feedback("main")}
        {feedback("export")}
        {thisExport && <NarrationExportNotice status={thisExport} />}
        {exportRunning && exportStatus.recordingId !== recordingId && (
          <p className="hint" role="status">
            {t("exportBusy")}{" "}
            <a className="text-action" href={libraryUrl("#recordings")}>
              {commonT("backToRecordings")}
            </a>
          </p>
        )}
        {copy && (
          <div className="editor-copy narration-exports">
            <p>
              {copy.revision !== project.revision || dirty
                ? t("olderCopy", { revision: copy.revision })
                : t("exportComplete", { revision: copy.revision })}
            </p>
            <div className="actions">
              <button
                className="secondary small"
                data-action="narration-download-copy"
                disabled={busy !== null}
                onClick={() => {
                  void act("download-copy", async () => {
                    const verified = await readReadyExportFile(copy.name);
                    saveBlob(
                      verified.file,
                      `enarro-${recordingId.slice(0, 8)}-narrated.${copy.name.endsWith(".mp4") ? "mp4" : "webm"}`,
                    );
                    setNotice({ key: "downloadStarted", scope: "export" });
                  });
                }}
              >
                <Icon name="download" size={16} />
                {t("downloadCopy")}
              </button>
              <button
                className="secondary small"
                data-action="narration-preview-copy"
                onClick={() => onPreviewCopy({ blob: copy.file, revision: copy.revision })}
              >
                <Icon name="play" size={16} />
                {t("previewCopy")}
              </button>
              {cleanup ? (
                <>
                  <span className="hint">{t("cleanupConfirm")}</span>
                  <button
                    className="danger small"
                    data-action="narration-clean-confirm"
                    disabled={busy !== null || exportRunning}
                    onClick={() => {
                      void act("cleanup", async () => {
                        await withExportLock(recordingId, async () => {
                          await removeExportFiles(recordingId, null, "editor");
                          const values: Record<string, unknown> =
                            await chrome.storage.local.get(NARRATION_EXPORT_KEY);
                          const status = NarrationExportStatusSchema.safeParse(
                            values[NARRATION_EXPORT_KEY],
                          );
                          if (
                            status.success &&
                            !status.data.plan &&
                            status.data.recordingId === recordingId &&
                            status.data.state !== "running"
                          )
                            await chrome.storage.local.remove(NARRATION_EXPORT_KEY);
                        });
                        setCopy(null);
                        onPreviewCopy(null);
                        setCleanup(false);
                        setNotice({ key: "cleaned", scope: "export" });
                      });
                    }}
                  >
                    {t("confirmCleanup")}
                  </button>
                  <button className="quiet small" onClick={() => setCleanup(false)}>
                    {t("keepCopies")}
                  </button>
                </>
              ) : (
                <button
                  className="quiet small"
                  data-action="narration-cleanup"
                  disabled={busy !== null || exportRunning}
                  onClick={() => setCleanup(true)}
                >
                  <Icon name="trash" size={16} />
                  {t("cleanup")}
                </button>
              )}
            </div>
          </div>
        )}
        {conflict && (
          <div className="narration-conflict" role="alert" data-narration-conflict>
            <p>{t("conflict")}</p>
            <h3>{t("savedVersion")}</h3>
            <ol>
              {conflict.lines.map((line) => (
                <li key={line.id}>{line.text}</li>
              ))}
            </ol>
            <div className="actions">
              <button
                disabled={busy !== null}
                data-action="narration-keep-saved"
                onClick={() => {
                  void act("recover", () => recoverDraft(false));
                }}
              >
                {t("keepSaved")}
              </button>
              <button
                className="secondary"
                disabled={busy !== null}
                data-action="narration-append"
                onClick={() => {
                  void act("recover", () => recoverDraft(true));
                }}
              >
                {t("appendText")}
              </button>
            </div>
          </div>
        )}
        {recovered && (
          <details className="disclosure narration-recovered" open>
            <summary>
              <Icon name="chevronRight" size={18} />
              {t("recovered")}
            </summary>
            <div className="stack">
              <textarea
                readOnly
                aria-label={t("recovered")}
                value={recovered.lines.map((line) => line.text).join("\n\n")}
                rows={4}
              />
              <div className="actions">
                <button
                  className="secondary"
                  onClick={() =>
                    saveBlob(
                      new Blob([JSON.stringify(recovered, null, 2)], {
                        type: "application/json",
                      }),
                      "enarro-draft.json",
                    )
                  }
                >
                  <Icon name="download" size={18} />
                  {t("downloadDraft")}
                </button>
              </div>
            </div>
          </details>
        )}
      </div>

      <div className="editor-body">
        <section className="editor-script narration-script" aria-labelledby="script-heading">
          <div className="script-head">
            <h2 id="script-heading">{t("scriptHeading")}</h2>
            <p className="hint" role="status">
              {facts
                ? timeline && timeline.holds.length > 0 && !timeline.issues.length
                  ? t("lengthWithPauses", {
                      video: clock(facts.durationMs),
                      copy: clock(timeline.durationMs),
                    })
                  : t("measured", { time: clock(facts.durationMs) })
                : !measureFailed && t("measuring")}
            </p>
            <button
              className="secondary small"
              data-action="narration-add"
              disabled={busy !== null || project.lines.length >= NARRATION_MAX_LINES}
              title={t("addLineHint")}
              onClick={addLine}
            >
              <Icon name="plus" size={16} />
              {t("addLine")}
            </button>
          </div>
          {measureFailed && (
            <p className="script-problems" role="status">
              <Icon name="circleAlert" size={18} />
              {t("measureFailed")}
            </p>
          )}
          {(unplaced.length > 0 || outside.length > 0 || stale.length > 0) && (
            <div className="script-problems" role="status">
              <Icon name="circleAlert" size={18} />
              <div>
                {unplaced.length > 0 && (
                  <>
                    <p>{t("unplacedSummary", { count: unplaced.length, lines: list(unplaced) })}</p>
                    <button
                      className="text-action"
                      data-action="narration-remove-unplaced"
                      disabled={busy !== null}
                      onClick={() =>
                        removeLines(
                          project.lines
                            .filter((line) => issuesOf(line.id).has("unplaced"))
                            .map((line) => line.id),
                        )
                      }
                    >
                      {t("removeUnplaced", { count: unplaced.length })}
                    </button>
                  </>
                )}
                {outside.length > 0 && (
                  <p>
                    {t("outsideSummary", {
                      count: outside.length,
                      lines: list(outside),
                      end: facts ? clock(facts.durationMs) : "",
                    })}
                  </p>
                )}
                {stale.length > 0 && (
                  <p>{t("staleSummary", { count: stale.length, lines: list(stale) })}</p>
                )}
              </div>
            </div>
          )}
          {rows.length ? (
            <ol className="script-lines narration-lines">{rows}</ol>
          ) : (
            <div className="empty narration-empty">
              <h3>{t("emptyHeading")}</h3>
              <p>{t("emptyHelp")}</p>
              <button className="secondary" data-action="narration-add" onClick={addLine}>
                <Icon name="plus" size={18} />
                {t("addLine")}
              </button>
            </div>
          )}
        </section>

        <div className="editor-stage">
          {player}
          {facts && (
            <ScriptTimeline
              durationMs={facts.durationMs}
              player={playingCopy ? null : playerElement}
              activeId={activeId}
              blocks={(scriptView?.lines ?? []).map((placed) => ({
                id: placed.id,
                number: project.lines.findIndex((line) => line.id === placed.id) + 1,
                startMs: placed.sourceStartMs,
                endMs: placed.sourceEndMs,
                voiced: placed.audioId !== null,
              }))}
              onSeek={seek}
              onMove={(id, ms) => editLine(id, { startMs: ms })}
              onPick={(id) => focusById(`words-${id}`)}
            />
          )}
          <div className="editor-settings">
            <section className="setting-group" aria-labelledby="captions-heading">
              <h2 id="captions-heading">{t("captions")}</h2>
              <label className="check">
                <input
                  data-action="narration-captions"
                  type="checkbox"
                  checked={project.captions}
                  onChange={(event) => edit({ ...project, captions: event.target.checked })}
                />
                {t("showCaptions")}
              </label>
              {project.captions && (
                <label className="check">
                  <input
                    data-action="narration-burn-captions"
                    type="checkbox"
                    checked={project.burnCaptions ?? false}
                    onChange={(event) => edit({ ...project, burnCaptions: event.target.checked })}
                  />
                  {t("burnCaptions")}
                </label>
              )}
              <p className="hint">
                {t(
                  !project.captions
                    ? "captionsOff"
                    : project.burnCaptions
                      ? "burnCaptionsHelp"
                      : "captionsHelp",
                )}
              </p>
              {project.captions && (
                <button
                  className="text-action"
                  data-action="narration-vtt"
                  disabled={busy !== null}
                  onClick={() => {
                    void act("vtt", () => {
                      if (!timeline || timeline.issues.length)
                        throw new Error("narration-unplaced");
                      if (!hasExportableContent(project, timeline))
                        throw new Error("narration-empty");
                      saveBlob(
                        new Blob([narrationCaptions(timeline)], { type: "text/vtt;charset=utf-8" }),
                        `enarro-${recordingId.slice(0, 8)}-captions.vtt`,
                      );
                      setNotice({ key: "downloadStarted", scope: "main" });
                    });
                  }}
                >
                  <Icon name="captions" size={18} />
                  {t("downloadVtt")}
                </button>
              )}
            </section>

            <section className="setting-group narration-voice" aria-labelledby="voice-heading">
              <div className="setting-head">
                <h2 id="voice-heading">{t("voiceHeading")}</h2>
                {way !== null && (
                  <p className="hint">
                    {sourceName}
                    {ownVoice && ownVoice.provider !== "deepgram" && ` · ${ownVoice.model}`} ·{" "}
                    <a className="text-action" href={libraryUrl("#settings/voice")}>
                      {t("voiceProviderChange")}
                    </a>
                  </p>
                )}
              </div>
              {voice.failed && (
                <p role="alert" className="hint">
                  {p("voiceReadFailed")}
                </p>
              )}
              {way === null && voice.loaded && !voice.failed && (
                <>
                  <p>{t("ownNone")}</p>
                  <a className="button secondary" href={libraryUrl("#settings/voice")}>
                    <Icon name="audioLines" size={18} />
                    {t("setupVoice")}
                  </a>
                </>
              )}
              {way !== null && (
                <div className="voice-pick">
                  <label htmlFor="narration-voice" className="sr-only">
                    {t("voice")}
                  </label>
                  {listsVoices(way) ? (
                    <output id="narration-voice">{voiceLabel(shownVoice)}</output>
                  ) : way === "custom" ? (
                    <input
                      id="narration-voice"
                      spellCheck={false}
                      autoComplete="off"
                      maxLength={VOICE_NAME_MAX}
                      value={voiceDraft ?? shownVoice}
                      onChange={(event) => {
                        setVoiceDraft(event.target.value);
                        const name = VoiceNameSchema.safeParse(event.target.value);
                        if (name.success) edit({ ...project, voice: name.data });
                      }}
                      onBlur={() => setVoiceDraft(null)}
                    />
                  ) : (
                    <select
                      id="narration-voice"
                      value={shownVoice}
                      onChange={(event) => pickVoice(event.target.value)}
                    >
                      {!GOOGLE_VOICE_NAMES.some((item) => item === shownVoice) && (
                        <option value={shownVoice}>{shownVoice}</option>
                      )}
                      {GOOGLE_VOICE_NAMES.map((name) => (
                        <option key={name} value={name}>
                          {voiceOption(name)}
                        </option>
                      ))}
                    </select>
                  )}
                  <VoiceSampleButton
                    url={voiceSampleUrl(shownVoice, project.language)}
                    name={shownVoice}
                    sample={sample}
                  />
                </div>
              )}
              {ownVoice && way !== "google" && voice.sampleScope && (
                <VoiceSampleReplay
                  scope={voice.sampleScope}
                  voice={way === "custom" ? (voiceDraft ?? shownVoice) : shownVoice}
                  language={project.language}
                />
              )}
              {ownVoice && (
                <p className="hint">
                  {ownVoice.provider === "google"
                    ? t("ownDataGoogle")
                    : t("ownDataCustom", { host: voiceProviderName(ownVoice) })}
                </p>
              )}
            </section>
          </div>
          {facts?.hasAudio && <p className="hint">{t("sourceAudio")}</p>}
          <details className="disclosure narration-licenses">
            <summary>
              <Icon name="chevronRight" size={18} />
              {t("licenses")}
            </summary>
            <ul>
              <li>
                <a
                  href={chrome.runtime.getURL("third-party/mediabunny.LICENSE.txt")}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t("mediaLicense")}
                </a>
              </li>
              <li>
                <a
                  href={chrome.runtime.getURL("third-party/mediabunny.SOURCE.txt")}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t("mediaSource")}
                </a>
              </li>
              <li>
                <a href={fontLicense} target="_blank" rel="noreferrer">
                  {t("fontLicense")}
                </a>
              </li>
              <li>
                <a href={fontSource} target="_blank" rel="noreferrer">
                  {t("fontSource")}
                </a>
              </li>
            </ul>
          </details>
        </div>
      </div>
    </section>
  );
}

/** A time field that takes what people type (4,2 or 0:04,2) and keeps it until it makes sense. */
function ClockField({
  id,
  field,
  label,
  valueMs,
  locale,
  placeholder,
  problem = false,
  onCommit,
}: {
  id: string;
  field: string;
  label: string;
  valueMs: number | null;
  locale: string;
  placeholder?: string;
  problem?: boolean;
  onCommit: (ms: number | null) => void;
}) {
  const { t } = useTranslation("narration");
  const [draft, setDraft] = useState<string | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const commit = () => {
    if (draft === null) return;
    const ms = draft.trim() === "" ? null : parseClock(draft);
    if (draft.trim() !== "" && ms === null) {
      setUnreadable(true);
      return;
    }
    onCommit(ms);
    setDraft(null);
    setUnreadable(false);
  };
  return (
    <input
      id={id}
      className="clock-field"
      data-field={field}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      spellCheck={false}
      aria-label={label}
      aria-invalid={problem || unreadable || undefined}
      title={unreadable ? t("timeUnreadable") : undefined}
      placeholder={placeholder}
      value={draft ?? (valueMs === null ? "" : clockText(valueMs, locale))}
      onChange={(event) => {
        setDraft(event.target.value);
        setUnreadable(false);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        if (event.key === "Escape") {
          setDraft(null);
          setUnreadable(false);
        }
      }}
    />
  );
}
