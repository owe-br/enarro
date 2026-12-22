import { z } from "zod";
import { OffscreenRequestSchema, type Recording, type VideoClock } from "../../shared/protocol";
import { createRecorder, recordingErrorCode } from "../../modules/recording/recorder";
import { openScreencast, type ScreencastSource } from "../../modules/recording/screencast.ts";
import { createNarrationExporter, narrationError } from "../../modules/narration/offscreen.ts";
import { createVoiceOwner } from "../../modules/voice/offscreen.ts";
import {
  OffscreenVoiceRequestSchema,
  VoiceConnectionSchema,
  voiceError,
  type OffscreenVoiceRequest,
} from "../../shared/voice.ts";
import {
  OffscreenNarrationRequestSchema,
  NarrationExportStatusSchema,
} from "../../shared/narration.ts";
import { request as runtimeRequest } from "../../shared/request.ts";

// The screencast that feeds the recorder, when Chrome would not let Enarro capture the tab.
let screencast: { id: string; source: ScreencastSource } | null = null;
const recorder = createRecorder((recording) => {
  // A finished recording has all its frames: the screencast stops with it.
  if (recording.status !== "recording" && screencast?.id === recording.id) {
    screencast.source.close();
    screencast = null;
  }
  void chrome.runtime
    .sendMessage({ target: "ui", type: "recording-changed", id: recording.id })
    .catch(() => undefined);
});
let captureStarting = false;
// Chrome exposes only messaging here. The trusted background supplies the live context binding.
let ownerContextId: string | null = null;
const exporter = createNarrationExporter({
  isCapturing: () => captureStarting || recorder.current() !== null,
  readStatus: () =>
    runtimeRequest(
      { target: "narration-owner", type: "load", contextId: z.uuid().parse(ownerContextId) },
      NarrationExportStatusSchema.nullable(),
    ),
  writeStatus: async (status) => {
    await runtimeRequest(
      {
        target: "narration-owner",
        type: "save",
        contextId: z.uuid().parse(ownerContextId),
        status,
      },
      z.null(),
    );
  },
  notify: () => {
    void chrome.runtime.sendMessage({ target: "ui", type: "refresh" }).catch(() => undefined);
  },
});
// The command names the request. The key comes from the background in a reply only this page gets.
const voiceOwner = createVoiceOwner({
  connection: (requestId) =>
    runtimeRequest(
      {
        target: "voice-owner",
        type: "connection",
        contextId: z.uuid().parse(ownerContextId),
        requestId,
      },
      VoiceConnectionSchema,
    ),
});
const backgroundUrl = new URL(chrome.runtime.getURL("background.js"));

type TabVideoConstraints = MediaTrackConstraints & {
  mandatory: {
    chromeMediaSource: "tab";
    chromeMediaSourceId: string;
    minWidth: number;
    maxWidth: number;
    minHeight: number;
    maxHeight: number;
  };
};

const LONGEST_EDGE = 1920;

/**
 * Without a size, Chrome records a tab into a fixed 800×600 frame and letterboxes it. This asks
 * for the tab's own shape, sharp on a high-density screen and at most 1920 px on the long edge,
 * in even numbers for H.264.
 * ponytail: the frame is fixed when Start is pressed, so a window resized mid-take is letterboxed
 * inside it. Following the new size would need an encoder and muxer that accept a size change.
 */
function frameSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(devicePixelRatio || 1, LONGEST_EDGE / Math.max(width, height));
  const even = (value: number) => Math.max(2, Math.round((value * scale) / 2) * 2);
  return { width: even(width), height: even(height) };
}

function isBackground(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || sender.tab !== undefined || !sender.url) return false;
  try {
    const url = new URL(sender.url);
    return (
      url.protocol === backgroundUrl.protocol &&
      url.host === backgroundUrl.host &&
      url.pathname === backgroundUrl.pathname &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

function voiceCommand(command: OffscreenVoiceRequest["command"]): unknown {
  switch (command.type) {
    case "synthesize":
      return voiceOwner.synthesize(command).then((audio) => {
        // The reply goes to the worker that asked. A worker that was ended meanwhile never hears
        // it, so the one running now is told too, by request and file name, with no key or words.
        void chrome.runtime
          .sendMessage({
            target: "voice-owner",
            type: "finished",
            contextId: ownerContextId,
            requestId: command.requestId,
            audio,
          })
          .catch(() => undefined);
        return audio;
      });
    case "stop":
      return voiceOwner.stop(command.requestId);
    case "busy":
      return voiceOwner.busy();
  }
}

async function handle(
  request: z.infer<typeof OffscreenRequestSchema>,
): Promise<Recording | VideoClock | string | null> {
  switch (request.type) {
    case "current":
      return recorder.current();
    case "pause": {
      const clock = recorder.setPaused(request.recordingId, true);
      if (screencast?.id === request.recordingId) screencast.source.pause();
      return clock;
    }
    case "resume":
      if (screencast?.id === request.recordingId) await screencast.source.resume();
      return recorder.setPaused(request.recordingId, false);
    case "stop":
      if (recorder.current() !== request.recordingId) throw new Error("recording-not-active");
      if (screencast?.id === request.recordingId) await screencast.source.flush();
      return recorder.stop();
    case "capture": {
      const frame = frameSize(request.width, request.height);
      const video: TabVideoConstraints = {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: request.streamId,
          minWidth: frame.width,
          maxWidth: frame.width,
          minHeight: frame.height,
          maxHeight: frame.height,
        },
      };
      if (exporter.busy()) throw new Error("narration-export-busy");
      captureStarting = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
        return await recorder.start(stream, {
          id: request.id,
          title: request.title,
          source: "tab",
          owner: "offscreen",
          tabId: request.tabId,
          language: request.language,
        });
      } finally {
        captureStarting = false;
      }
    }
    case "screencast": {
      if (exporter.busy()) throw new Error("narration-export-busy");
      if (captureStarting || recorder.current()) throw new Error("recording-active");
      captureStarting = true;
      let source: ScreencastSource | undefined;
      try {
        // The frames stop for good when the tab closes or the person cancels debugging.
        source = await openScreencast(request.id, frameSize(request.width, request.height), () => {
          if (recorder.current() === request.id)
            void recorder.stop("capture-track-ended").catch(() => undefined);
        });
        screencast = { id: request.id, source };
        return await recorder.start(source.stream, {
          id: request.id,
          title: request.title,
          source: "tab",
          owner: "offscreen",
          tabId: request.tabId,
          language: request.language,
        });
      } catch (error) {
        source?.close();
        if (screencast?.source === source) screencast = null;
        throw error;
      } finally {
        captureStarting = false;
      }
    }
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (
    typeof message !== "object" ||
    message === null ||
    !("target" in message) ||
    (message.target !== "offscreen" &&
      message.target !== "offscreen-narration" &&
      message.target !== "offscreen-voice")
  ) {
    return false;
  }
  if (!isBackground(sender)) {
    sendResponse({ ok: false, error: "request-not-allowed" });
    return false;
  }
  if (message.target === "offscreen-voice") {
    const parsed = OffscreenVoiceRequestSchema.safeParse(message);
    if (!parsed.success) {
      sendResponse({ ok: false, error: "voice-unavailable" });
      return false;
    }
    if (ownerContextId !== null && ownerContextId !== parsed.data.contextId) {
      sendResponse({ ok: false, error: "voice-unavailable" });
      return false;
    }
    ownerContextId = parsed.data.contextId;
    void Promise.resolve(voiceCommand(parsed.data.command)).then(
      (data) => sendResponse({ ok: true, data }),
      (error: unknown) => sendResponse({ ok: false, error: voiceError(error) }),
    );
    return true;
  }
  if (message.target === "offscreen-narration") {
    const parsed = OffscreenNarrationRequestSchema.safeParse(message);
    if (!parsed.success) {
      sendResponse({ ok: false, error: "request-invalid" });
      return false;
    }
    if (ownerContextId !== null && ownerContextId !== parsed.data.contextId) {
      sendResponse({ ok: false, error: "narration-owner-changed" });
      return false;
    }
    ownerContextId = parsed.data.contextId;
    void exporter.handle(parsed.data.command).then(
      (data) => sendResponse({ ok: true, data }),
      (error: unknown) => sendResponse({ ok: false, error: narrationError(error) }),
    );
    return true;
  }
  const parsed = OffscreenRequestSchema.safeParse(message);
  if (!parsed.success) {
    sendResponse({ ok: false, error: "request-invalid" });
    return false;
  }
  void handle(parsed.data).then(
    (data) => sendResponse({ ok: true, data }),
    (error: unknown) => sendResponse({ ok: false, error: recordingErrorCode(error) }),
  );
  return true;
});
