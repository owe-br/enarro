import type { Language } from "@enarro/shared";
import { RecordingSchema, type Recording, type VideoClock } from "../../shared/protocol";
import { appendChunk, createRecording, finishRecording, getRecording } from "./store";

interface StartOptions {
  id: string;
  title: string;
  source: "tab" | "display";
  owner: "offscreen" | "display";
  tabId: number | null;
  language: Language;
}

const NewRecordingSchema = RecordingSchema.extend({
  language: RecordingSchema.shape.language.unwrap(),
});

const safeCodes = new Set([
  "capture-failed",
  "capture-not-supported",
  "capture-invalid-options",
  "capture-format-unavailable",
  "capture-no-video",
  "capture-permission-denied",
  "capture-source-unavailable",
  "capture-cancelled",
  "capture-start-failed",
  "capture-stop-failed",
  "capture-stop-timeout",
  "capture-encoder-failed",
  "capture-track-ended",
  "recording-active",
  "recording-not-active",
  "recording-not-found",
  "recording-finalized",
  "recording-interrupted",
  "recording-empty",
  "recording-empty-chunk",
  "recording-data-mismatch",
  "storage-full",
  "storage-unavailable",
  "storage-request-failed",
  "storage-write-failed",
  "storage-aborted",
  "storage-too-slow",
]);

export function recordingErrorCode(error: unknown): string {
  if (error instanceof Error && safeCodes.has(error.message)) return error.message;
  if (error instanceof DOMException) {
    switch (error.name) {
      case "QuotaExceededError":
        return "storage-full";
      case "NotAllowedError":
      case "SecurityError":
        return "capture-permission-denied";
      case "NotFoundError":
        return "capture-no-video";
      case "NotReadableError":
        return "capture-source-unavailable";
      case "NotSupportedError":
        return "capture-format-unavailable";
      case "AbortError":
        return "capture-cancelled";
    }
  }
  return "capture-failed";
}

/**
 * Starts a tab recording, and once more if Chrome cancelled the start. Chrome gives a tab stream
 * 10 seconds to show its first frame, then aborts with "Timeout starting video source"
 * (`capture-cancelled`). A busy machine can miss that. Nobody cancels a tab stream by hand, and a
 * start that failed saved nothing, so `attempt` runs again with a fresh stream ID, unless
 * `mayRetry` says the start was called off meanwhile.
 * ponytail: one retry. A machine that cannot paint the tab in 20 seconds still gets the error.
 */
export async function startTabCapture<T>(
  attempt: () => Promise<T>,
  mayRetry: () => Promise<boolean>,
): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof Error && error.message === "capture-cancelled") || !(await mayRetry()))
      throw error;
    return attempt();
  }
}

function storageError(error: unknown): string {
  if (error instanceof Error && safeCodes.has(error.message)) return error.message;
  return error instanceof DOMException && error.name === "QuotaExceededError"
    ? "storage-full"
    : "storage-write-failed";
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Keep cleaning up the other tracks if a source has already gone away.
    }
  }
}

function mediaRecorder(stream: MediaStream): MediaRecorder {
  if (typeof MediaRecorder === "undefined") throw new Error("capture-not-supported");
  for (const mimeType of [
    "video/mp4;codecs=avc3",
    "video/mp4;codecs=avc1",
    "video/webm;codecs=vp8",
  ]) {
    if (!MediaRecorder.isTypeSupported(mimeType)) continue;
    try {
      return new MediaRecorder(stream, { mimeType });
    } catch {
      // A codec can be advertised but unavailable on this device.
    }
  }
  throw new Error("capture-format-unavailable");
}

function captureSession(
  stream: MediaStream,
  options: StartOptions,
  onChange: ((recording: Recording) => void) | undefined,
) {
  let recording: Recording | undefined;
  let media: MediaRecorder | undefined;
  let started = false;
  let finished = false;
  let stopRequested = false;
  let storageFailed = false;
  let failure: string | null = null;
  let clockStart: number | null = null;
  let clockStop: number | null = null;
  let pausedAt: number | null = null;
  let pausedMs = 0;
  let pendingChunks = 0;
  let pendingBytes = 0;
  let writes = Promise.resolve();
  let finalization: Promise<Recording> | undefined;
  let resolveReady: () => void = () => undefined;
  let resolveStopped: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });

  function notify(value: Recording): void {
    try {
      onChange?.(value);
    } catch {
      // A failed UI notification must not interrupt media storage.
    }
  }

  function elapsed(): number {
    return clockStart === null
      ? 0
      : Math.max(0, (pausedAt ?? clockStop ?? performance.now()) - clockStart - pausedMs);
  }

  function setPaused(paused: boolean): VideoClock {
    if (!media || !started || stopRequested || media.state === "inactive")
      throw new Error("recording-not-active");
    if (paused && pausedAt === null) {
      media.pause();
      pausedAt = performance.now();
    } else if (!paused && pausedAt !== null) {
      media.resume();
      pausedMs += performance.now() - pausedAt;
      pausedAt = null;
    }
    return { paused, at: Date.now(), elapsedMs: elapsed() };
  }

  function fail(code: string): void {
    failure ??= code;
    void stop().catch(() => undefined);
  }

  function onData(event: BlobEvent): void {
    const blob = event.data;
    if (blob.size === 0 || storageFailed) return;
    const durationMs = elapsed();
    pendingChunks += 1;
    pendingBytes += blob.size;
    writes = writes
      .then(async () => {
        if (storageFailed) return;
        await appendChunk(options.id, blob, durationMs);
        const saved = await getRecording(options.id);
        if (!saved) throw new Error("recording-not-found");
        recording = saved;
        notify(saved);
      })
      .catch((error: unknown) => {
        storageFailed = true;
        failure = storageError(error);
        fail(failure);
      })
      .finally(() => {
        pendingChunks -= 1;
        pendingBytes -= blob.size;
      });
    // ponytail: stop at 8 queued writes or 32 MiB, plus the browser's final blob.
    // A single browser blob can exceed 32 MiB. Use streamed file storage for longer captures.
    if (pendingChunks >= 8 || pendingBytes >= 32 * 1024 * 1024) fail("storage-too-slow");
  }

  function onError(): void {
    clockStop ??= performance.now();
    fail("capture-encoder-failed");
  }

  function onEnded(): void {
    clockStop ??= performance.now();
    fail("capture-track-ended");
  }

  function onStopped(): void {
    clockStop ??= performance.now();
    resolveStopped();
    if (!stopRequested) fail("recording-interrupted");
  }

  async function finalize(): Promise<Recording> {
    await ready;
    try {
      if (media && started) {
        if (media.state !== "inactive") {
          clockStop ??= performance.now();
          try {
            media.stop();
          } catch {
            failure ??= "capture-stop-failed";
            stopTracks(stream);
          }
        }
        const stopDeadline = setTimeout(() => {
          failure ??= "capture-stop-timeout";
          stopTracks(stream);
          resolveStopped();
        }, 5_000);
        try {
          await stopped;
        } finally {
          clearTimeout(stopDeadline);
        }
      }
      await writes;
      if (!recording) throw new Error(failure ?? "capture-start-failed");
      const result = await finishRecording(options.id, {
        status: failure === null ? "complete" : "partial",
        durationMs: elapsed(),
        error: failure,
      });
      recording = result;
      notify(result);
      return result;
    } catch (error) {
      throw new Error(storageError(error));
    } finally {
      media?.removeEventListener("dataavailable", onData);
      media?.removeEventListener("error", onError);
      media?.removeEventListener("stop", onStopped);
      for (const track of stream.getVideoTracks()) track.removeEventListener("ended", onEnded);
      stopTracks(stream);
      finished = true;
    }
  }

  function stop(reason?: string): Promise<Recording> {
    if (reason && !finished) {
      failure ??= safeCodes.has(reason) ? reason : "recording-interrupted";
    }
    stopRequested = true;
    finalization ??= finalize();
    return finalization;
  }

  async function start(): Promise<Recording> {
    let startupError: string | null = null;
    try {
      for (const track of stream.getAudioTracks()) {
        track.stop();
        stream.removeTrack(track);
      }
      const track = stream.getVideoTracks().find((video) => video.readyState === "live");
      if (!track) throw new Error("capture-no-video");
      const settings = track.getSettings();
      media = mediaRecorder(stream);
      media.addEventListener("dataavailable", onData);
      media.addEventListener("error", onError);
      media.addEventListener("stop", onStopped);
      for (const video of stream.getVideoTracks()) video.addEventListener("ended", onEnded);
      const now = Date.now();
      const parsed = NewRecordingSchema.safeParse({
        ...options,
        status: "recording",
        startedAt: now,
        updatedAt: now,
        endedAt: null,
        durationMs: 0,
        bytes: 0,
        chunks: 0,
        mimeType: media.mimeType,
        width: Math.max(0, Math.round(settings.width ?? 0)),
        height: Math.max(0, Math.round(settings.height ?? 0)),
        error: null,
      });
      if (!parsed.success) throw new Error("capture-invalid-options");
      try {
        await createRecording(parsed.data);
      } catch (error) {
        throw new Error(storageError(error));
      }
      recording = parsed.data;
      clockStart = performance.now();
      media.start(1000);
      started = true;
      notify(recording);
    } catch (error) {
      const code = recordingErrorCode(error);
      startupError = code === "capture-failed" ? "capture-start-failed" : code;
      failure ??= startupError;
    }
    resolveReady();
    if (startupError) {
      await stop().catch(() => undefined);
      throw new Error(startupError);
    }
    if (stopRequested) return stop();
    if (!recording) throw new Error("capture-start-failed");
    return recording;
  }

  return { start, stop, setPaused, current: () => (finished ? null : options.id) };
}

export function createRecorder(onChange?: (recording: Recording) => void) {
  let session: ReturnType<typeof captureSession> | undefined;
  return {
    start(stream: MediaStream, options: StartOptions): Promise<Recording> {
      if (session?.current()) {
        stopTracks(stream);
        return Promise.reject(new Error("recording-active"));
      }
      session = captureSession(stream, options, onChange);
      return session.start();
    },
    setPaused(id: string, paused: boolean): VideoClock {
      if (!session || session.current() !== id) throw new Error("recording-not-active");
      return session.setPaused(paused);
    },
    stop(reason?: string): Promise<Recording> {
      return session ? session.stop(reason) : Promise.reject(new Error("recording-not-active"));
    },
    current(): string | null {
      return session?.current() ?? null;
    },
  };
}
