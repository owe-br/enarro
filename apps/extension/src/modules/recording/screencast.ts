import { z } from "zod";

/** The video's steady frame rate. Chrome sends a screencast frame only when the page changes. */
export const SCREENCAST_FPS = 30;
const FIRST_FRAME_MS = 5_000;
export const SCREENCAST_PORT = "screencast";

/** Background to offscreen, over the screencast port. */
export const ScreencastFrameSchema = z
  .object({
    type: z.literal("frame"),
    sessionId: z.number().int().nonnegative(),
    // A JPEG of the page, as Chrome's DevTools protocol sends it.
    data: z
      .string()
      .min(1)
      .max(16 * 1024 * 1024),
  })
  .strict();

/** Offscreen to background: the first message names the recording and the frame size. */
export const ScreencastPortMessageSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("start"),
      recordingId: z.uuid(),
      width: z.number().int().positive().max(4096),
      height: z.number().int().positive().max(4096),
    })
    .strict(),
  // Drawn: Chrome may send the next frame. This keeps at most one frame in flight.
  z.object({ type: z.literal("ack"), sessionId: z.number().int().nonnegative() }).strict(),
]);
type ScreencastPortMessage = z.infer<typeof ScreencastPortMessageSchema>;

export interface ScreencastSource {
  stream: MediaStream;
  pause: () => void;
  resume: () => Promise<void>;
  /** Paints the last picture again for a moment, so the video lasts until now. Call before stop. */
  flush: () => Promise<void>;
  /** Stops painting and lets the background stop the screencast. */
  close: () => void;
}

/**
 * How long the picture is painted again before stop. Chrome's encoder drops the first frames after
 * a still stretch, so one repaint never reaches the video.
 */
const FLUSH_MS = 300;

/** The next task, without a timer: Chrome may hold a hidden page's timers back by seconds. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/**
 * A page's frames from Chrome's screencast, painted onto a canvas at a steady rate. An idle page
 * sends no frames, so the last one is painted again on every tick and the video keeps its time.
 * `ended` runs when the frames stop for good before close: the tab closed, the person cancelled
 * debugging or the worker that sends them went away.
 */
export function openScreencast(
  recordingId: string,
  size: { width: number; height: number },
  ended: () => void,
): Promise<ScreencastSource> {
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) return Promise.reject(new Error("capture-not-supported"));
  context.fillStyle = "#000";
  context.fillRect(0, 0, canvas.width, canvas.height);
  let connection: chrome.runtime.Port | null = null;
  let paused = false;
  let last: ImageBitmap | null = null;
  let drawn = 0;
  let received = 0;
  let closed = false;
  let ticker: ReturnType<typeof setInterval> | undefined;

  function paint(bitmap: ImageBitmap): void {
    // Letterbox a frame whose shape changed, such as a window resized mid-take.
    const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    const x = Math.round((canvas.width - width) / 2);
    const y = Math.round((canvas.height - height) / 2);
    if (width !== canvas.width || height !== canvas.height)
      context?.fillRect(0, 0, canvas.width, canvas.height);
    context?.drawImage(bitmap, x, y, width, height);
  }

  function close(): void {
    if (closed) return;
    closed = true;
    clearInterval(ticker);
    last?.close();
    last = null;
    connection?.disconnect();
    connection = null;
  }

  // Keep the original stream and canvas during a help pause, even if the worker goes away.
  // Only the background that owns this recording can supply a new port and its first frame.
  function attach(): Promise<void> {
    const port = chrome.runtime.connect({ name: SCREENCAST_PORT });
    connection = port;
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      const firstFrame = setTimeout(() => {
        close();
        reject(new Error("capture-no-video"));
      }, FIRST_FRAME_MS);
      port.onDisconnect.addListener(() => {
        clearTimeout(firstFrame);
        if (closed) return;
        connection = null;
        if (ready && paused) {
          // Wake the new worker so it can check the saved handoff and enforce the wall deadline.
          void chrome.runtime
            .sendMessage({ target: "ui", type: "recording-changed", id: recordingId })
            .catch(() => undefined);
          return;
        }
        close();
        if (ready) ended();
        else reject(new Error("capture-source-unavailable"));
      });
      port.onMessage.addListener((raw: unknown) => {
        // Explicit debugger cancellation and a closed tab are final even during a pause.
        if (raw === "ended") {
          clearTimeout(firstFrame);
          close();
          if (ready) ended();
          else reject(new Error("capture-source-unavailable"));
          return;
        }
        const frame = ScreencastFrameSchema.safeParse(raw);
        if (!frame.success || closed) return;
        const order = ++received;
        void fetch(`data:image/jpeg;base64,${frame.data.data}`)
          .then((response) => response.blob())
          .then((blob) => createImageBitmap(blob))
          .then(
            (bitmap) => {
              // Decoding can finish out of order. An older frame never covers a newer one.
              if (closed || connection !== port || order < drawn) {
                bitmap.close();
                return;
              }
              drawn = order;
              last?.close();
              last = bitmap;
              paint(bitmap);
              if (!ready) {
                clearTimeout(firstFrame);
                ready = true;
                // ponytail: a page timer drives the repaint. Brave held it to one tick every 5 to 11 s
                // in a 3.5-minute take. The video still keeps its time: the MP4 keeps a still
                // stretch as one long frame, and flush() covers the end. A worker's timer would not
                // be slowed, if a still stretch ever needs fresh frames.
                ticker ??= setInterval(() => {
                  if (last) paint(last);
                }, 1000 / SCREENCAST_FPS);
                resolve();
              }
            },
            () => undefined,
          )
          .finally(() => {
            try {
              if (!closed)
                port.postMessage({
                  type: "ack",
                  sessionId: frame.data.sessionId,
                } satisfies ScreencastPortMessage);
            } catch {
              // The other end went away first; its disconnect ends this screencast.
            }
          });
      });
      port.postMessage({
        type: "start",
        recordingId,
        width: canvas.width,
        height: canvas.height,
      } satisfies ScreencastPortMessage);
    });
  }
  return attach().then(() => ({
    stream: canvas.captureStream(SCREENCAST_FPS),
    close,
    pause() {
      paused = true;
    },
    // A page that stood still at the end sends no frames, and the video ends at its last frame.
    // One repaint is not enough after a still stretch, so repaint at the frame rate for a moment.
    async flush() {
      const until = performance.now() + FLUSH_MS;
      let painted = -Infinity;
      while (!closed && last && performance.now() < until) {
        if (performance.now() - painted >= 1000 / SCREENCAST_FPS) {
          paint(last);
          painted = performance.now();
        }
        await nextTask();
      }
    },
    async resume() {
      if (closed) throw new Error("capture-source-unavailable");
      if (!connection) await attach();
      if (!connection) throw new Error("capture-source-unavailable");
      paused = false;
    },
  }));
}
