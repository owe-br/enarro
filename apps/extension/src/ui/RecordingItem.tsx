import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "@enarro/shared";
import {
  deleteRecording,
  listJournal,
  recordingBlob,
  recordingRun,
  recordingLanguage,
} from "../modules/recording/store.ts";
import {
  captions,
  planCues,
  webVtt,
  writtenGuide,
  type ExportLabels,
  type StepTranslate,
} from "../modules/recording/exports.ts";
import { planCopy } from "../modules/narration/plan-copy.ts";
import { NarrationExportStatusSchema, type NarrationExportStatus } from "../shared/narration.ts";
import { type JournalEntry, type Recording, RecordingSchema } from "../shared/protocol.ts";
import type { AgentRun } from "../shared/agent.ts";
import { request } from "../shared/request.ts";
import {
  agentStatusKeys,
  formatDuration,
  formatSize,
  formatTimestamp,
  partialKey,
  timecode,
} from "./format.ts";
import { libraryUrl, recordingFragment, useFragment } from "./navigation.ts";
import { usePreferences } from "./usePreferences.ts";
import { NarrationPanel } from "./NarrationPanel.tsx";
import { NarrationExportNotice, useNarrationExport } from "./NarrationExportNotice.tsx";
import { saveBlob } from "./download.ts";
import { Icon } from "./Icon.tsx";
import { TrailParts } from "./RunTrail.tsx";
import { Conversation } from "./Conversation.tsx";
import { runRows } from "./trail.ts";

function videoFilename(recording: Recording, original = false): string {
  const title = recording.title
    .replace(/\p{Cc}|[<>:"/\\|?*]/gu, "")
    .trim()
    .slice(0, 80);
  const format = recording.mimeType.startsWith("video/mp4") ? "mp4" : "webm";
  // The browser numbers a name that is already in the download folder.
  return `${title || "Enarro"}${original ? " (original)" : ""}.${format}`;
}

type Action =
  | "preview"
  | "download"
  | "original"
  | "journal"
  | "captions"
  | "guide"
  | "language"
  | "delete"
  | "stop";
const textExports = [
  { action: "captions", label: "downloadCaptions", icon: "captions" },
  { action: "guide", label: "downloadGuide", icon: "fileText" },
  { action: "journal", label: "downloadJournal", icon: "scrollText" },
] as const;

/**
 * One recording as a video card (row and result), as the full-page workspace (detail) or as the
 * video alone, to watch before deciding something else about it (review).
 * The card's poster is the file's own first frame, decoded by the browser, or a plain still.
 */
export function RecordingItem({
  recording,
  mode = "row",
  showConversation = false,
  onChange,
  onPreview,
  previewId,
}: {
  recording: Recording;
  mode?: "row" | "detail" | "result" | "review";
  showConversation?: boolean;
  onChange?: () => Promise<void>;
  onPreview?: (id: string | null) => void;
  previewId?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const { t: narrationT } = useTranslation("narration");
  const regional = usePreferences();
  const titleId = useId();
  const running = recording.status === "recording";
  const hasVideo = recording.bytes > 0;
  const [savedLanguage, setSavedLanguage] = useState<Language | null>(recording.language ?? null);
  const language = recording.language ?? savedLanguage;
  const [needsLanguage, setNeedsLanguage] = useState(false);
  const [preview, setPreview] = useState<{ url: string; captioned: boolean } | null>(null);
  const [poster, setPoster] = useState<string | null>(null);
  const [posterFailed, setPosterFailed] = useState(false);
  const [source, setSource] = useState<Blob | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  // The editor listens to the player itself, so it needs the element, not only the ref.
  const [playerElement, setPlayerElement] = useState<HTMLVideoElement | null>(null);
  const attachPlayer = useCallback((node: HTMLVideoElement | null) => {
    video.current = node;
    setPlayerElement(node);
  }, []);
  const fragment = useFragment();
  const editingScript = mode === "detail" && fragment.endsWith(`~${recording.id}/voice`);
  const posterButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef<"player" | "poster" | null>(null);
  const [editorTrack, setEditorTrack] = useState<{ url: string; language: Language } | null>();
  const [copyPreview, setCopyPreview] = useState<{ url: string; revision: number } | null>(null);
  const exportStatus = useNarrationExport();
  const [downloadJob, setDownloadJob] = useState<NarrationExportStatus | null>(null);
  const showCopy = useCallback((copy: { blob: Blob; revision: number } | null) => {
    setCopyPreview(copy ? { url: URL.createObjectURL(copy.blob), revision: copy.revision } : null);
  }, []);
  useEffect(
    () => () => {
      if (copyPreview) URL.revokeObjectURL(copyPreview.url);
    },
    [copyPreview],
  );
  const [autoPreviewFinished, setAutoPreviewFinished] = useState(false);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<
    | "recordingActionFailed"
    | "captionDownloadFailed"
    | "captionDownloadBusy"
    | "previewPlaybackFailed"
    | "noSavedVideo"
    | "recordingLanguageConflict"
    | "recordingLanguageSaveFailed"
    | null
  >(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [evidence, setEvidence] = useState<{
    entries: JournalEntry[];
    run: AgentRun | null;
    track: { url: string; language: Language } | null;
  } | null>(null);
  const planTrack = evidence?.track;
  // Only the editor writes its own captions; outside it the player shows the plan's.
  const editorCaptions = editingScript ? editorTrack : undefined;
  const captionTrack =
    editorCaptions === undefined && !copyPreview && !preview?.captioned
      ? planTrack
      : editorCaptions;
  const [evidenceFailed, setEvidenceFailed] = useState(false);
  const [evidenceVersion, setEvidenceVersion] = useState(0);
  const busyRef = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const filename = videoFilename(recording);
  // Only the card where Download was pressed may save the verified result of that job.
  useEffect(() => {
    if (!downloadJob || downloadJob.recordingId !== recording.id) return;
    const status =
      downloadJob.state === "running" && exportStatus?.id === downloadJob.id
        ? exportStatus
        : downloadJob;
    const replaced = exportStatus && exportStatus.updatedAt > status.updatedAt;
    if (status.state === "running" && !replaced) return;
    let alive = true;
    const ready = status.state === "complete" ? planCopy(recording.id) : Promise.resolve(null);
    void ready.then(
      (copy) => {
        if (!alive) return;
        setDownloadJob(null);
        if (copy && copy.name === status.result?.name) {
          saveBlob(copy.file, filename);
          setNotice(t("downloadStarted"));
        } else if (status.state === "complete" || replaced) setError("captionDownloadFailed");
      },
      () => {
        if (!alive) return;
        setDownloadJob(null);
        setError("captionDownloadFailed");
      },
    );
    return () => {
      alive = false;
    };
  }, [downloadJob, exportStatus, recording.id, filename, t]);
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview.url);
    },
    [preview],
  );
  // Focus follows the press: Play hands focus to the player, Close hands it back to the poster.
  useEffect(() => {
    const wanted = refocus.current;
    refocus.current = null;
    if (wanted === "player" && preview) video.current?.focus();
    if (wanted === "poster" && !preview) posterButton.current?.focus();
  }, [preview]);
  useEffect(() => {
    if (onPreview && previewId !== recording.id && preview) {
      const timer = setTimeout(() => setPreview(null), 0);
      return () => clearTimeout(timer);
    }
  }, [onPreview, previewId, preview, recording.id]);

  // ponytail: every card reads its own file and lets the browser decode the first frame. Chrome
  // suspends idle players, so this holds for dozens of rows; past that, decode only rows in view
  // (IntersectionObserver) or save a still next to the chunks.
  useEffect(() => {
    if (mode === "detail" || running || !hasVideo) return;
    let alive = true;
    let url: string | null = null;
    void recordingBlob(recording.id).then(
      (blob) => {
        if (!alive) return;
        if (!blob.size) {
          setPosterFailed(true);
          return;
        }
        url = URL.createObjectURL(blob);
        setPosterFailed(false);
        setPoster(url);
      },
      () => {
        if (alive) setPosterFailed(true);
      },
    );
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [mode, running, hasVideo, recording.id, recording.bytes]);

  useEffect(() => {
    if (mode !== "detail" && (running || !hasVideo)) return;
    let alive = true;
    let url: string | undefined;
    void recordingRun(recording.id)
      .then(async (run) => {
        const entries =
          mode === "detail" || run?.captions.length ? await listJournal(recording.id) : [];
        if (!alive) return;
        const cues = run?.captions.length
          ? planCues({ durationMs: recording.durationMs }, entries, run.captions)
          : [];
        if (cues.length) url = URL.createObjectURL(new Blob([webVtt(cues)], { type: "text/vtt" }));
        setEvidence({
          entries,
          run,
          track: url && run ? { url, language: run.draft.language } : null,
        });
        setEvidenceFailed(false);
      })
      .catch(() => {
        if (alive) setEvidenceFailed(true);
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [
    recording.id,
    recording.updatedAt,
    recording.durationMs,
    mode,
    running,
    hasVideo,
    evidenceVersion,
  ]);

  useEffect(() => {
    if (mode !== "detail" || recording.status === "recording" || recording.bytes === 0) return;
    let alive = true;
    void recordingBlob(recording.id).then(
      (blob) => {
        if (!alive) return;
        if (blob.size) {
          setSource(blob);
          setPreview({ url: URL.createObjectURL(blob), captioned: false });
        } else setError("noSavedVideo");
        setAutoPreviewFinished(true);
      },
      () => {
        if (alive) {
          setError("recordingActionFailed");
          setAutoPreviewFinished(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [mode, recording.id, recording.status, recording.bytes]);

  useEffect(() => {
    if (mode !== "detail" || recording.status === "recording") return;
    let alive = true;
    void recordingLanguage(recording.id).then(
      (value) => {
        if (alive) {
          setSavedLanguage(value);
          setNeedsLanguage(value === null);
        }
      },
      () => {
        if (alive) setError("recordingLanguageSaveFailed");
      },
    );
    return () => {
      alive = false;
    };
  }, [mode, recording.id, recording.status]);

  function labels(fixedT: StepTranslate, run: AgentRun | null): ExportLabels {
    return {
      goal: fixedT("exportGoal"),
      plan: fixedT("exportPlan"),
      planTimes: fixedT("exportPlanTimes"),
      observed: fixedT("exportObserved"),
      noSteps: fixedT("exportNoSteps"),
      recording: fixedT("exportRecording"),
      task: fixedT("exportTask"),
      modelReport: fixedT("exportModelReport"),
      notVerified: fixedT("exportNotVerified"),
      recordingState: fixedT(recording.status),
      taskState: run ? fixedT(agentStatusKeys[run.status]) : "",
    };
  }
  async function act(action: Action): Promise<void> {
    if (busyRef.current && action !== "stop") return;
    busyRef.current = true;
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      switch (action) {
        case "preview": {
          // The editor always needs the original. Until the copy is ready the player can
          // show the same cues using its built-in caption track.
          const copy =
            planTrack && mode !== "detail" ? await planCopy(recording.id).catch(() => null) : null;
          const blob = copy?.file ?? (await recordingBlob(recording.id));
          if (!blob.size) throw new Error("no-saved-video");
          if (!mounted.current) return;
          onPreview?.(recording.id);
          if (mode === "detail") setSource(blob);
          setCopyPreview(null);
          setPreview({ url: URL.createObjectURL(blob), captioned: copy !== null });
          break;
        }
        case "download":
        case "original": {
          if (action === "download" && planTrack) {
            const copy = await planCopy(recording.id);
            if (copy) saveBlob(copy.file, filename);
            else {
              const job = await request(
                { target: "narration-export", type: "plan", recordingId: recording.id },
                NarrationExportStatusSchema,
              );
              if (!job.plan || job.recordingId !== recording.id)
                throw new Error("narration-changed");
              if (mounted.current) setDownloadJob(job);
              return;
            }
          } else {
            const blob = await recordingBlob(recording.id);
            if (!blob.size) throw new Error("no-saved-video");
            saveBlob(blob, videoFilename(recording, action === "original"));
          }
          break;
        }
        case "journal":
          saveBlob(
            new Blob(
              [JSON.stringify({ recording, entries: await listJournal(recording.id) }, null, 2)],
              { type: "application/json" },
            ),
            `enarro-${recording.id.slice(0, 8)}.json`,
          );
          break;
        case "captions":
        case "guide": {
          const frozenLanguage = await recordingLanguage(recording.id);
          if (frozenLanguage === null) {
            setNeedsLanguage(true);
            return;
          }
          setSavedLanguage(frozenLanguage);
          setNeedsLanguage(false);
          const [entries, run] = await Promise.all([
            listJournal(recording.id),
            recordingRun(recording.id),
          ]);
          const fixedT = i18n.getFixedT(frozenLanguage);
          saveBlob(
            new Blob(
              [
                action === "captions"
                  ? captions(recording, entries, fixedT, run)
                  : writtenGuide(recording, entries, run, labels(fixedT, run), fixedT),
              ],
              {
                type:
                  action === "captions" ? "text/vtt;charset=utf-8" : "text/markdown;charset=utf-8",
              },
            ),
            `enarro-${recording.id.slice(0, 8)}.${action === "captions" ? "vtt" : "md"}`,
          );
          break;
        }
        case "language": {
          const selected = await recordingLanguage(recording.id, regional.language);
          setSavedLanguage(selected);
          setNeedsLanguage(false);
          setNotice(t("recordingLanguageSaved"));
          await onChange?.();
          return;
        }
        case "delete":
          await deleteRecording(recording.id);
          setPreview(null);
          setConfirmDelete(false);
          location.hash = "#recordings";
          await onChange?.();
          // The card is gone; its list keeps focus instead of dropping it on the page.
          if (mode === "row") document.querySelector<HTMLElement>("main h1")?.focus();
          break;
        case "stop":
          await request(
            { target: "background", type: "stop", recordingId: recording.id },
            RecordingSchema,
          );
          await onChange?.();
          break;
      }
      if (mounted.current && !["preview", "stop", "delete"].includes(action))
        setNotice(t("downloadStarted"));
    } catch (cause) {
      if (!mounted.current) return;
      if (action === "download" && planTrack) {
        const blocked =
          cause instanceof Error &&
          ["narration-export-busy", "narration-capture-busy"].includes(cause.message);
        setError(blocked ? "captionDownloadBusy" : "captionDownloadFailed");
      } else {
        setError(
          cause instanceof Error && cause.message === "no-saved-video"
            ? "noSavedVideo"
            : cause instanceof Error && cause.message === "recording-language-mismatch"
              ? "recordingLanguageConflict"
              : action === "language"
                ? "recordingLanguageSaveFailed"
                : "recordingActionFailed",
        );
      }
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(null);
    }
  }
  function closePlayer(): void {
    refocus.current = "poster";
    setPreview(null);
    setCopyPreview(null);
    onPreview?.(null);
  }

  const detail = mode === "detail";
  const editing = editingScript;
  const offerVoice = mode === "result" && hasVideo;
  const format = recording.mimeType.startsWith("video/mp4") ? "MP4" : "WebM";
  // Rows stay in their own page (panel or full page); a result card opens the full page in a new tab.
  const href =
    mode === "result" ? libraryUrl(recordingFragment(recording)) : recordingFragment(recording);
  const visibleLanguage = language ?? evidence?.run?.draft.language;
  const playing = copyPreview?.url ?? preview?.url;
  const readingSteps = !evidence && !evidenceFailed;
  const noCaptionTime = Boolean(evidence?.run?.captions.length && !planTrack);
  // A press while the copy is still being made saves it as soon as it is ready.
  const captionsRunning =
    exportStatus?.plan === true &&
    exportStatus.recordingId === recording.id &&
    exportStatus.state === "running";
  const downloadLabel = planTrack
    ? t(captionsRunning ? "downloadWhenCaptioned" : "downloadCaptioned", { format })
    : noCaptionTime || evidenceFailed
      ? t("downloadOriginal")
      : t("downloadFormat", { format });
  const aspectRatio =
    recording.width > 0 && recording.height > 0
      ? `${recording.width} / ${recording.height}`
      : undefined;
  const durationText = formatDuration(recording.durationMs, regional.formatLocale);
  const loggedSteps = detail
    ? runRows(evidence?.run?.setupLog ?? [], evidence?.entries ?? [], t)
    : [];
  const videoBytes =
    planTrack && exportStatus?.plan && exportStatus.recordingId === recording.id
      ? exportStatus.result?.bytes
      : !planTrack && recording.bytes;

  const badge = (
    <span className={`state badge ${recording.status}`}>
      {running ? (
        <span className="state-mark" aria-hidden="true" />
      ) : (
        recording.status === "partial" && <Icon name="circleAlert" size={16} />
      )}
      {t(recording.status)}
    </span>
  );

  // A still never pretends to be a frame: the live dot, "no video", or the player loading.
  const still = (
    <div className="poster-still">
      {running ? (
        <i className="rec-dot" aria-hidden="true" />
      ) : !hasVideo ? (
        <>
          <Icon name="film" size={28} />
          <span>{t("noVideoHeading")}</span>
        </>
      ) : autoPreviewFinished ? (
        <button
          className="secondary"
          data-action="preview"
          disabled={busy !== null}
          onClick={() => {
            void act("preview");
          }}
        >
          <Icon name="play" size={18} />
          {busy === "preview" ? t("openingPreview") : t("preview")}
        </button>
      ) : (
        <p role="status">{t("openingPreview")}</p>
      )}
    </div>
  );

  const media = (
    <div
      className={hasVideo || running ? "media" : "media no-video"}
      style={aspectRatio && hasVideo ? { aspectRatio } : undefined}
    >
      {playing ? (
        <video
          ref={attachPlayer}
          key={playing}
          src={playing}
          controls
          playsInline
          autoPlay={!detail}
          aria-label={recording.title}
          onError={() => setError("previewPlaybackFailed")}
        >
          {captionTrack && (
            <track
              key={captionTrack.url}
              src={captionTrack.url}
              kind="captions"
              srcLang={captionTrack.language}
              label={narrationT("captions")}
              default
            />
          )}
        </video>
      ) : !detail && hasVideo && !running ? (
        <button
          ref={posterButton}
          className="poster"
          data-action="preview"
          disabled={busy !== null}
          aria-busy={busy === "preview"}
          aria-label={t("preview")}
          aria-describedby={titleId}
          onClick={() => {
            refocus.current = "player";
            void act("preview");
          }}
        >
          {posterFailed ? (
            <span className="poster-format">{format}</span>
          ) : (
            poster && (
              <video
                src={poster}
                preload="metadata"
                muted
                playsInline
                tabIndex={-1}
                aria-hidden="true"
                onError={() => setPosterFailed(true)}
              />
            )
          )}
          <span className="play-mark" aria-hidden="true">
            <Icon name="play" size={22} />
          </span>
        </button>
      ) : (
        still
      )}
      {!detail && !playing && <span className="hud-state">{badge}</span>}
      {!detail && !playing && hasVideo && !running && (
        <span className="timecode">
          <span aria-hidden="true">{timecode(recording.durationMs)}</span>
          <span className="sr-only">{durationText}</span>
        </span>
      )}
      {!detail && playing && (
        <span className="media-corner">
          <button
            className="icon-button media-button"
            aria-label={t("closePreview")}
            title={t("closePreview")}
            onClick={closePlayer}
          >
            <Icon name="x" />
          </button>
        </span>
      )}
    </div>
  );

  const deleteControl = !running && mode !== "result" && (
    <div className="delete-recording">
      <button
        ref={deleteButton}
        className={detail ? "quiet delete-trigger" : "quiet icon-button delete-trigger"}
        aria-expanded={confirmDelete}
        aria-label={detail ? undefined : t("deleteLocalRecording")}
        title={detail ? undefined : t("deleteLocalRecording")}
        onClick={() => setConfirmDelete((open) => !open)}
      >
        <Icon name="trash" size={detail ? 18 : 20} />
        {detail && t("deleteLocalRecording")}
      </button>
      {confirmDelete && (
        <div className="delete-confirm">
          <p>{t("deleteConfirm")}</p>
          <div className="actions">
            <button
              className="danger"
              disabled={busy !== null}
              onClick={() => {
                void act("delete");
              }}
            >
              {busy === "delete" ? t("pending") : t("delete")}
            </button>
            <button
              className="secondary"
              onClick={() => {
                setConfirmDelete(false);
                deleteButton.current?.focus();
              }}
            >
              {t("keepRecording")}
            </button>
          </div>
        </div>
      )}
    </div>
  );

  const actions = (
    <div className="actions recording-actions">
      {running ? (
        <button
          className="stop"
          disabled={busy === "stop"}
          onClick={() => {
            void act("stop");
          }}
        >
          <Icon name="square" size={18} />
          {busy === "stop" ? t("stopping") : t("stop")}
        </button>
      ) : (
        <>
          {hasVideo && (
            <button
              className={mode === "row" ? "secondary" : undefined}
              data-action="download"
              disabled={busy !== null || readingSteps || downloadJob !== null}
              onClick={() => {
                void act("download");
              }}
            >
              <Icon name="download" size={18} />
              {downloadJob
                ? t("waitingForCaptions")
                : busy === "download"
                  ? t("pending")
                  : downloadLabel}
            </button>
          )}
          {mode === "row" && (
            <a className="button quiet" href={href} aria-describedby={titleId}>
              {t("openRecording")}
            </a>
          )}
          {detail && hasVideo && (
            <a
              className="button secondary"
              data-action="narration-open"
              href={recordingFragment(recording, "voice")}
            >
              <Icon name="captions" size={18} />
              {narrationT("editScript")}
            </a>
          )}
          {mode === "result" && hasVideo && (
            <a
              className="button secondary"
              data-action="open-full-page"
              href={href}
              target="_blank"
              rel="noreferrer"
              title={t("openFullPage")}
            >
              <Icon name="maximize2" size={18} />
              {t("fullPageShort")}
            </a>
          )}
          {offerVoice && (
            <a
              className="button secondary"
              data-action="narration-open"
              href={libraryUrl(recordingFragment(recording, "voice"))}
              target="_blank"
              rel="noreferrer"
              title={narrationT("addVoiceOver")}
            >
              <Icon name="audioLines" size={18} />
              {t("voiceOverShort")}
            </a>
          )}
        </>
      )}
    </div>
  );

  const exports = !running && (
    <details className="more-exports disclosure">
      <summary>
        <Icon name="chevronRight" size={18} />
        {t("moreExports")}
      </summary>
      <div className="stack">
        <p className="hint">{t("textExportsHelp")}</p>
        {needsLanguage && (
          <div className="recording-language-choice">
            <p role="status">{t("recordingLanguageUnknown")}</p>
            <button
              className="secondary"
              data-action="recording-language"
              disabled={busy !== null}
              onClick={() => {
                void act("language");
              }}
            >
              {busy === "language"
                ? t("pending")
                : t("useRecordingLanguage", { language: t(`language_${regional.language}`) })}
            </button>
          </div>
        )}
        <div className="actions">
          {planTrack && hasVideo && (
            <button
              className="secondary small"
              data-action="original"
              disabled={busy !== null}
              onClick={() => {
                void act("original");
              }}
            >
              <Icon name="download" size={18} />
              {busy === "original"
                ? t("pending")
                : `${t("downloadOriginal")} (${formatSize(recording.bytes, regional.formatLocale)})`}
            </button>
          )}
          {textExports.map(({ action, label, icon }) => (
            <button
              className="secondary small"
              key={action}
              data-action={action}
              disabled={busy !== null}
              onClick={() => {
                void act(action);
              }}
            >
              <Icon name={icon} size={18} />
              {busy === action ? t("pending") : t(label)}
            </button>
          ))}
        </div>
      </div>
    </details>
  );

  const feedback = (
    <>
      {evidenceFailed && (
        <div className="feedback error" role="alert">
          <p>{t("actionsLoadFailed")}</p>
          <div className="actions">
            <button
              className="secondary"
              onClick={() => {
                setEvidenceFailed(false);
                setEvidenceVersion((value) => value + 1);
              }}
            >
              <Icon name="refreshCw" size={18} />
              {t("retry")}
            </button>
          </div>
        </div>
      )}
      {noCaptionTime && hasVideo && !running && <p className="hint">{t("noCaptionTime")}</p>}
      {error && (
        <p role="alert" className="feedback error">
          {t(error)}
        </p>
      )}
      {notice && (
        <p role="status" className="hint">
          {notice}
        </p>
      )}
      {/* "Ready to download" means nothing where there is no download button. */}
      {exportStatus?.recordingId === recording.id &&
        !(mode === "review" && exportStatus.state === "complete") &&
        // The editor shows its own copy's progress next to Export.
        !(editing && !exportStatus.plan) &&
        // A finished captioned copy is already named by the download button.
        !(exportStatus.plan && exportStatus.state === "complete") && (
          <NarrationExportNotice status={exportStatus} />
        )}
    </>
  );

  const why = (
    <>
      {recording.status === "partial" && (
        <p className="hint">{t(hasVideo ? partialKey(recording.error) : "noSavedVideo")}</p>
      )}
      {!running && !hasVideo && <p className="hint">{t("zeroVideoHelp")}</p>}
    </>
  );

  const conversation = showConversation && evidence?.run && (
    <details className="disclosure saved-chat">
      <summary>
        <Icon name="messageCircle" size={18} />
        {t("recordingChat")}
        <Icon name="chevronRight" size={16} />
      </summary>
      <div className="stack">
        <Conversation run={evidence.run} />
      </div>
    </details>
  );

  if (mode === "review")
    return (
      <article className="recording-card" data-recording-id={recording.id}>
        {media}
        {why}
        {feedback}
      </article>
    );

  if (!detail)
    return (
      <article
        className={`recording-row recording-card recording-${mode}`}
        data-recording-id={recording.id}
      >
        {media}
        <div className="recording-text">
          <h2 className="recording-name" id={titleId}>
            <a
              href={href}
              target={mode === "result" ? "_blank" : undefined}
              rel="noreferrer"
              title={recording.title}
            >
              {recording.title}
            </a>
          </h2>
          <p className="recording-meta">
            <time dateTime={new Date(recording.startedAt).toISOString()} title={regional.timeZone}>
              {formatTimestamp(recording.startedAt, regional.formatLocale, regional.timeZone)}
            </time>
            {videoBytes ? <span>{formatSize(videoBytes, regional.formatLocale)}</span> : null}
          </p>
        </div>
        {why}
        {actions}
        {feedback}
        {conversation}
        {!running && (
          <div className="recording-footer">
            {exports}
            {deleteControl}
          </div>
        )}
      </article>
    );

  if (editing)
    return (
      <article
        className="recording-card recording-detail recording-editor"
        data-recording-id={recording.id}
      >
        {!running && hasVideo && evidence ? (
          <NarrationPanel
            recordingId={recording.id}
            title={recording.title}
            backHref={recordingFragment(recording)}
            language={language}
            source={source}
            player={
              <div className="recording-stage">
                {media}
                {copyPreview && (
                  <div className="player-note">
                    <p className="hint">
                      {narrationT("copyPlayer", { revision: copyPreview.revision })}
                    </p>
                    <button className="secondary small" onClick={() => setCopyPreview(null)}>
                      {narrationT("showOriginal")}
                    </button>
                  </div>
                )}
                {feedback}
              </div>
            }
            playerElement={playerElement}
            copyRevision={copyPreview?.revision ?? null}
            evidence={evidence}
            exportStatus={exportStatus}
            onCaptions={setEditorTrack}
            onPreviewCopy={showCopy}
          />
        ) : (
          <div className="recording-stage">
            <a className="back-link" href={recordingFragment(recording)}>
              <Icon name="arrowLeft" size={18} />
              {narrationT("backToVideo")}
            </a>
            {evidence || evidenceFailed ? null : <p role="status">{t("loadingActions")}</p>}
            {why}
            {feedback}
          </div>
        )}
      </article>
    );

  return (
    <article
      className="recording-row recording-card recording-detail"
      data-recording-id={recording.id}
    >
      <header className="recording-head">
        <h1 tabIndex={-1} id={titleId}>
          {recording.title}
        </h1>
        <p className="recording-meta">
          {badge}
          <time dateTime={new Date(recording.startedAt).toISOString()} title={regional.timeZone}>
            {formatTimestamp(recording.startedAt, regional.formatLocale, regional.timeZone)}
          </time>
          {!running && hasVideo && <span>{durationText}</span>}
          {videoBytes ? <span>{formatSize(videoBytes, regional.formatLocale)}</span> : null}
          <span>{t(recording.source === "tab" ? "sourceTab" : "sourceScreen")}</span>
          {visibleLanguage && (
            <span>{t("recordingLanguage", { language: t(`language_${visibleLanguage}`) })}</span>
          )}
        </p>
      </header>
      <div className="recording-stage">
        {media}
        {copyPreview && (
          <div className="player-note">
            <p className="hint">{narrationT("copyPlayer", { revision: copyPreview.revision })}</p>
            <button className="secondary small" onClick={() => setCopyPreview(null)}>
              {narrationT("showOriginal")}
            </button>
          </div>
        )}
        {why}
        {(running || hasVideo) && actions}
        {feedback}
      </div>
      {conversation}
      {exports}
      <section className="recording-evidence" aria-labelledby={`${titleId}-steps`}>
        <h2 id={`${titleId}-steps`}>{t("loggedActions")}</h2>
        {!evidence && !evidenceFailed && <p role="status">{t("loadingActions")}</p>}
        {evidence && (
          <>
            {loggedSteps.length ? (
              <TrailParts rows={loggedSteps} detail />
            ) : (
              <p className="hint">{t("noLoggedActions")}</p>
            )}
            {evidence.run?.status === "complete" && evidence.run.message && (
              <div className="agent-report">
                <h3>{t("exportModelReport")}</h3>
                <p className="agent-message" lang={evidence.run.draft.language}>
                  {evidence.run.message}
                </p>
                <p className="hint">{t("agentReportHelp")}</p>
              </div>
            )}
          </>
        )}
      </section>
      {deleteControl}
    </article>
  );
}
