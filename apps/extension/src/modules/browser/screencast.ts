import { z } from "zod";
import {
  ScreencastPortMessageSchema,
  type ScreencastFrameSchema,
} from "../recording/screencast.ts";

const FrameEventSchema = z.looseObject({
  data: z.string().min(1),
  sessionId: z.number().int().nonnegative(),
});
const ScreenshotSchema = z.looseObject({ data: z.string().min(1) });

/**
 * How long the screencast may send nothing before a screenshot stands in, and how often one does
 * while it stays quiet. Chrome sends no frames for a page it does not draw, and runs have stopped
 * getting frames from a page it did draw, while the agent kept working there.
 */
const STILL_MS = 500;

/** The one recording whose offscreen recorder may ask for a tab's frames, and that tab. */
let expected: { recordingId: string; tabId: number } | null = null;
/** The tab the run behind a recording works in now. One run at a time. */
let shown: { recordingId: string; tabId: number } | null = null;
/** The screencast that serves a recording now, and how it moves to another tab. */
let serving: { recordingId: string; show: (tabId: number) => void } | null = null;

/** Names the recording and tab before the offscreen page asks. The returned function forgets it. */
export function expectScreencast(recordingId: string, tabId: number): () => void {
  const mine = { recordingId, tabId };
  expected = mine;
  return () => {
    if (expected === mine) expected = null;
  };
}

/**
 * The run works in this tab now. Its screencast, when it records with one, moves there; one that
 * starts later starts there. The run's driver calls this each time its current tab changes.
 */
export function showTab(recordingId: string, tabId: number): void {
  shown = { recordingId, tabId };
  if (serving?.recordingId === recordingId) serving.show(tabId);
}

/**
 * Sends the screencast of the tab the run works in to the offscreen recorder over its port, and
 * moves it when the run moves to another of its tabs, so the video is one take. It uses the
 * debugger sessions the run already holds, so Chrome's "started debugging" bar is up, and it never
 * attaches one itself. If a secondary tab closes, the last frame stays until the driver picks
 * the next tab. Losing the first tab or cancelling debugging ends the recording as partial.
 */
export function serveScreencast(port: chrome.runtime.Port): void {
  /** The tab whose frames the video shows now. */
  let target: number | null = null;
  /** The recording's own tab. */
  let home: number | null = null;
  /** Tabs shown by this recording, so cancelling debugging in any of them ends it. */
  const seen = new Set<number>();
  let size = { width: 0, height: 0 };
  /** Frames sent and not drawn yet, by the number the offscreen page acknowledges them with. */
  const unacked = new Map<number, { tabId: number; sessionId: number }>();
  let sent = 0;
  let generation = 0;
  let done = false;
  /** When the video last got a picture of the target, from the screencast or a screenshot. */
  let pictured = 0;
  let capturing = false;
  let still: ReturnType<typeof setInterval> | undefined;

  /** Sends a picture to the offscreen page, which acknowledges it by the number returned. */
  function post(data: string): number {
    const number = ++sent;
    try {
      port.postMessage({
        type: "frame",
        sessionId: number,
        data,
      } satisfies z.input<typeof ScreencastFrameSchema>);
    } catch {
      finish(false);
    }
    return number;
  }

  /**
   * `Page.captureScreenshot` makes Chrome draw the page, so it pictures a tab the screencast left
   * still, and every action shows in the video. The page standing still costs one screenshot
   * every STILL_MS.
   */
  function screenshot(): void {
    const tabId = target;
    if (done || capturing || tabId === null || Date.now() - pictured < STILL_MS) return;
    capturing = true;
    void chrome.debugger
      .sendCommand({ tabId }, "Page.captureScreenshot", {
        format: "jpeg",
        quality: 85,
        optimizeForSpeed: true,
      })
      .then((shot: unknown) => {
        const data = ScreenshotSchema.safeParse(shot).data?.data;
        // A frame that came meanwhile is newer, and a tab switch makes this one stale.
        if (!data || done || target !== tabId || Date.now() - pictured < STILL_MS) return;
        pictured = Date.now();
        // Not a screencast frame: Chrome waits for no acknowledgement of it.
        post(data);
      })
      // A page between documents refuses a capture; the next tick tries again.
      .catch(() => undefined)
      .finally(() => {
        capturing = false;
      });
  }

  function stopIn(tabId: number): void {
    void chrome.debugger.sendCommand({ tabId }, "Page.stopScreencast").catch(() => undefined);
  }

  /**
   * Shows this tab from now on. Commands to one tab run in order, so the old tab's stop is sent
   * before anything else can start it again.
   */
  function show(tabId: number): void {
    if (done || tabId === target) return;
    const from = target;
    const started = ++generation;
    unacked.clear();
    target = tabId;
    seen.add(tabId);
    if (from !== null) stopIn(from);
    // The canvas keeps its size; a tab of another shape is letterboxed there.
    void chrome.debugger
      .sendCommand({ tabId }, "Page.startScreencast", {
        format: "jpeg",
        quality: 85,
        maxWidth: size.width,
        maxHeight: size.height,
        everyNthFrame: 1,
      })
      .catch(() => {
        if (started === generation) finish(true);
      });
  }

  function onEvent(source: chrome.debugger.Debuggee, method: string, params?: object): void {
    if (target === null || source.tabId !== target || method !== "Page.screencastFrame") return;
    const frame = FrameEventSchema.safeParse(params);
    if (!frame.success) return;
    // Each tab numbers its own frames; the offscreen page acknowledges this run-wide number.
    pictured = Date.now();
    const tabId = target;
    unacked.set(post(frame.data.data), { tabId, sessionId: frame.data.sessionId });
  }

  function onDetach(source: chrome.debugger.Debuggee, reason: string): void {
    if (source.tabId === undefined) return;
    if (source.tabId === home || (seen.has(source.tabId) && reason === "canceled_by_user")) {
      finish(true);
    } else if (source.tabId === target) {
      // The driver knows which opener to return to. Do not choose from previously shown tabs.
      target = null;
      generation++;
      unacked.clear();
    }
  }

  function finish(disconnect: boolean): void {
    if (done) return;
    done = true;
    clearInterval(still);
    if (serving?.show === show) serving = null;
    chrome.debugger.onEvent.removeListener(onEvent);
    chrome.debugger.onDetach.removeListener(onDetach);
    if (disconnect) {
      try {
        port.postMessage("ended");
      } catch {
        // The recorder already closed its port.
      }
      port.disconnect();
    }
    if (target !== null) stopIn(target);
  }

  port.onDisconnect.addListener(() => finish(false));
  port.onMessage.addListener((raw: unknown) => {
    const message = ScreencastPortMessageSchema.safeParse(raw);
    if (!message.success || done) {
      finish(true);
      return;
    }
    if (message.data.type === "ack") {
      const frame = unacked.get(message.data.sessionId);
      unacked.delete(message.data.sessionId);
      if (frame)
        void chrome.debugger
          .sendCommand({ tabId: frame.tabId }, "Page.screencastFrameAck", {
            sessionId: frame.sessionId,
          })
          .catch(() => undefined);
      return;
    }
    const { recordingId } = message.data;
    if (home !== null || expected?.recordingId !== recordingId) {
      finish(true);
      return;
    }
    home = expected.tabId;
    size = { width: message.data.width, height: message.data.height };
    chrome.debugger.onEvent.addListener(onEvent);
    chrome.debugger.onDetach.addListener(onDetach);
    serving = { recordingId, show };
    // The run may already work in another of its tabs, after its setup steps.
    show(shown?.recordingId === recordingId ? shown.tabId : home);
    pictured = Date.now();
    still = setInterval(screenshot, STILL_MS);
  });
}
