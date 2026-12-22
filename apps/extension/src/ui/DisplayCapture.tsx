import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import type en from "../i18n/locales/en.json";
import { createRecorder, recordingErrorCode } from "../modules/recording/recorder.ts";
import {
  DisplayContextSchema,
  DisplayRequestSchema,
  videoPosition,
  type VideoClock,
  type Recording,
} from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import { captureErrorKey, formatSize, timecode } from "./format.ts";
import { usePreferences } from "./usePreferences.ts";
import { Brand } from "./Brand.tsx";
import { Icon } from "./Icon.tsx";
import { RecordingItem } from "./RecordingItem.tsx";

const params = new URL(location.href).searchParams;
const sessionId = z.uuid().safeParse(params.get("recording"));
// The plan opens another tab (window) or a popup window (monitor), so the picker starts there.
const surface = z.enum(["window", "monitor"]).safeParse(params.get("surface"));
// The site of the new window Enarro opened for an AI run: the window to pick.
const runSite = z.string().min(1).max(253).safeParse(params.get("site"));
type CaptureError = ReturnType<typeof captureErrorKey> | "stopFailed";

/** The screen-sharing page. It owns the recorder, so it must stay open until the video is saved. */
export function DisplayCapture() {
  const { t, i18n } = useTranslation();
  const regional = usePreferences();
  const [recording, setRecording] = useState<Recording | null>(null);
  const [clock, setClock] = useState<VideoClock>();
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<CaptureError | null>(null);
  const [runStopped, setRunStopped] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const cancelled = useRef(false);
  const liveStream = useRef<MediaStream | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const live = recording?.status === "recording";
  let headingKey: keyof typeof en = "displayHeading";
  if (!sessionId.success) headingKey = "captureInvalidHeading";
  else if (live)
    headingKey = busy ? "savingRecording" : clock?.paused ? "videoPaused" : "screenRecording";
  else if (recording?.bytes === 0) headingKey = "noVideoHeading";
  else if (recording?.status === "partial") headingKey = "recordingInterrupted";
  else if (recording) headingKey = "recordingSaved";
  else if (runStopped) headingKey = "captureStoppedHeading";
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      // Keep an existing control's focus. A replaced control leaves focus on the body.
      if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [headingKey]);
  // The tab title names the state, so this tab is easy to find and leave open.
  useEffect(() => {
    document.title = `${t(headingKey)} · Enarro`;
  }, [headingKey, t]);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const stopStream = useCallback(() => {
    for (const track of liveStream.current?.getTracks() ?? []) track.stop();
    liveStream.current = null;
  }, []);
  const [recorder] = useState(() =>
    createRecorder((next) => {
      setRecording(next);
      void chrome.runtime
        .sendMessage({ target: "ui", type: "recording-changed", id: next.id })
        .catch(() => undefined);
    }),
  );

  useEffect(() => {
    const listener = (
      message: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: unknown) => void,
    ) => {
      const parsed = DisplayRequestSchema.safeParse(message);
      if (!parsed.success || !sessionId.success || parsed.data.recordingId !== sessionId.data)
        return false;
      if (
        sender.id !== chrome.runtime.id ||
        sender.tab ||
        sender.url !== chrome.runtime.getURL("background.js")
      )
        return false;
      if (parsed.data.type === "current") {
        sendResponse({ ok: true, data: recorder.current() });
        return false;
      }
      if (parsed.data.type === "pause" || parsed.data.type === "resume") {
        try {
          const timing = recorder.setPaused(parsed.data.recordingId, parsed.data.type === "pause");
          setClock(timing);
          sendResponse({ ok: true, data: timing });
        } catch (cause) {
          sendResponse({ ok: false, error: recordingErrorCode(cause) });
        }
        return false;
      }
      if (parsed.data.type === "cancel") {
        cancelled.current = true;
        setRunStopped(true);
        setError(null);
        if (!recorder.current()) {
          stopStream();
          sendResponse({ ok: true, data: null });
          return false;
        }
      }
      setBusy(true);
      const saving = recorder.stop();
      if (parsed.data.type === "cancel") stopStream();
      void saving.then(
        (saved) => {
          setBusy(false);
          sendResponse({ ok: true, data: parsed.data.type === "cancel" ? null : saved });
        },
        (cause: unknown) => {
          setBusy(false);
          sendResponse({ ok: false, error: recordingErrorCode(cause) });
        },
      );
      return true;
    };
    const onPageHide = () => {
      cancelled.current = true;
      if (recorder.current()) void recorder.stop("recording-interrupted").catch(() => undefined);
      stopStream();
    };
    chrome.runtime.onMessage.addListener(listener);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [recorder, stopStream]);

  function isCancelled(): boolean {
    return cancelled.current;
  }

  async function start(): Promise<void> {
    if (!sessionId.success || busy || isCancelled() || recorder.current()) return;
    setBusy(true);
    setError(null);
    try {
      // Ask within this click, before asynchronous work, so Chrome and Brave can show the picker.
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30, ...(surface.success ? { displaySurface: surface.data } : {}) },
        audio: false,
      });
      liveStream.current = stream;
      const context = isCancelled()
        ? null
        : await request(
            { target: "background", type: "validate-display", recordingId: sessionId.data },
            DisplayContextSchema.nullable(),
          );
      if (!context) cancelled.current = true;
      if (isCancelled() || !context) {
        stopStream();
        setRunStopped(true);
        return;
      }
      setRecording(
        await recorder.start(stream, {
          id: sessionId.data,
          title: i18n.getFixedT(context.language)("screenTitle"),
          source: "display",
          owner: "display",
          tabId: null,
          language: context.language,
        }),
      );
    } catch (cause) {
      stopStream();
      if (isCancelled()) {
        setRunStopped(true);
        setError(null);
      } else setError(captureErrorKey(recordingErrorCode(cause)));
    } finally {
      setBusy(false);
    }
  }

  async function stop(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setRecording(await recorder.stop());
    } catch {
      setError("stopFailed");
    } finally {
      setBusy(false);
    }
  }

  async function openPanel(): Promise<void> {
    if (opening) return;
    setOpening(true);
    setError(null);
    try {
      await request({ target: "background", type: "open-panel" }, z.null());
    } catch {
      setError(captureErrorKey("capture-panel-failed"));
    } finally {
      setOpening(false);
    }
  }

  function panelButton(className?: string) {
    return (
      <button
        className={className}
        data-action="panel"
        disabled={opening}
        onClick={() => void openPanel()}
      >
        <Icon name="panelRight" size={18} />
        {opening ? t("pending") : t("backToPanel")}
      </button>
    );
  }

  let body = null;
  let actions = panelButton();
  if (!sessionId.success || (runStopped && !recording)) {
    body = <p>{t(sessionId.success ? "displayRunStopped" : "invalidCapture")}</p>;
  } else if (recording && !live) {
    body = <RecordingItem recording={recording} mode="result" />;
    actions = panelButton("secondary");
  } else if (recording) {
    body = <p role="status">{t("displayKeepOpen")}</p>;
    actions = (
      <>
        <button className="stop" data-action="stop" disabled={busy} onClick={() => void stop()}>
          <Icon name="square" size={16} />
          {busy ? t("stopping") : t("stop")}
        </button>
        {panelButton("quiet")}
      </>
    );
  } else {
    body = (
      <>
        <p>{t("displayHelp")}</p>
        {surface.success && surface.data === "monitor" ? (
          <p>{t("surfaceMonitor")}</p>
        ) : runSite.success ? (
          // The run's window holds every tab of the video, so it is the one to pick.
          <p>{t("surfaceRunWindow", { site: runSite.data })}</p>
        ) : (
          surface.success && <p>{t("surfaceWindow")}</p>
        )}
        <ul className="capture-facts">
          <li>
            <Icon name="eye" size={18} />
            <span>{t("screenPrivacy")}</span>
          </li>
          <li>
            <Icon name="appWindow" size={18} />
            <span>{t("displayKeepOpen")}</span>
          </li>
          <li>
            <Icon name="video" size={18} />
            <span>{t("noAudio")}</span>
          </li>
          <li>
            <Icon name="laptop" size={18} />
            <span>{t("localCaptureDisclosure")}</span>
          </li>
        </ul>
      </>
    );
    actions = (
      <>
        <button className="record" data-action="start" disabled={busy} onClick={start}>
          <span className="state-mark" aria-hidden="true" />
          {busy ? t("pending") : t("startSharing")}
        </button>
        {panelButton("quiet")}
      </>
    );
  }

  return (
    <main className="capture-page">
      <section className="capture-card" aria-labelledby="capture-heading">
        <Brand />
        {regional.unavailable && (
          <p role="alert" className="feedback error">
            {t("settingsUnavailable")}
          </p>
        )}
        <p className="sr-only" role="status" aria-atomic="true">
          {recording || runStopped ? t(headingKey) : ""}
        </p>
        <div className="display-status">
          {(live || (sessionId.success && !recording && !runStopped)) && (
            <div
              className="viewfinder"
              data-live={live && !busy && !clock?.paused ? "" : undefined}
            >
              {recording ? (
                <>
                  <span className={busy || clock?.paused ? "state" : "state recording"}>
                    <span className="state-mark" aria-hidden="true" />
                    {busy ? t("saving") : t(clock?.paused ? "videoPaused" : "recording")}
                    {!busy && (
                      // The clock is visual; the status line announces changes, not seconds.
                      <span className="timer" aria-hidden="true">
                        {timecode(videoPosition(recording.startedAt, clock, now)).padStart(5, "0")}
                      </span>
                    )}
                  </span>
                  <span className="hint">
                    {t("savedBytes", { size: formatSize(recording.bytes, regional.formatLocale) })}
                  </span>
                </>
              ) : (
                <span className="dot-icon blue">
                  <Icon name="monitor" size={28} />
                </span>
              )}
            </div>
          )}
          <h1 id="capture-heading" ref={heading} tabIndex={-1}>
            {t(headingKey)}
          </h1>
          {body}
          {/* The control that failed stays right below its error, so it is the retry. */}
          {error && (
            <p role="alert" className="feedback error">
              {t(error)}
            </p>
          )}
          <div className="actions">{actions}</div>
        </div>
      </section>
    </main>
  );
}
