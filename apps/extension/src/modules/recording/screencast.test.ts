import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectScreencast, serveScreencast, showTab } from "../browser/screencast.ts";
import { openScreencast, SCREENCAST_FPS } from "./screencast.ts";

type Listener = (...args: never[]) => void;

/** Two ends of chrome.runtime.connect: a message or a disconnect reaches only the other end. */
function portPair(name: string) {
  const make = () => {
    const message = new Set<(value: unknown) => void>();
    const disconnect = new Set<() => void>();
    return { message, disconnect, open: true };
  };
  const a = make();
  const b = make();
  const end = (self: typeof a, other: typeof a) => ({
    name,
    sender: { id: "enarro", url: "chrome-extension://enarro/offscreen.html" },
    postMessage: (value: unknown) => {
      if (!self.open || !other.open) throw new Error("Attempting to use a disconnected port");
      queueMicrotask(() => {
        for (const listener of other.message) listener(structuredClone(value));
      });
    },
    disconnect: () => {
      if (!self.open) return;
      self.open = false;
      other.open = false;
      queueMicrotask(() => {
        for (const listener of other.disconnect) listener();
      });
    },
    onMessage: { addListener: (listener: (value: unknown) => void) => self.message.add(listener) },
    onDisconnect: { addListener: (listener: () => void) => self.disconnect.add(listener) },
  });
  return { offscreen: end(a, b), background: end(b, a) };
}

function events<T extends Listener>() {
  const listeners = new Set<T>();
  return {
    listeners,
    addListener: (listener: T) => listeners.add(listener),
    removeListener: (listener: T) => listeners.delete(listener),
  };
}

const TAB = 7;
const FRAME = btoa("jpeg bytes");
let commands: { tabId?: number; method: string; params?: unknown }[];
let onEvent: ReturnType<
  typeof events<(source: { tabId?: number }, method: string, params?: object) => void>
>;
let onDetach: ReturnType<typeof events<(source: { tabId?: number }) => void>>;
let drawn: unknown[];
let paint: ReturnType<typeof vi.fn>;
let bitmaps: { close: ReturnType<typeof vi.fn> }[];
let ports: ReturnType<typeof portPair>[];
/** What Page.captureScreenshot answers; Chrome's reply is empty unless a test sets it. */
let screenshot: object;

function frame(sessionId: number, tabId = TAB): void {
  for (const listener of onEvent.listeners)
    listener({ tabId }, "Page.screencastFrame", { data: FRAME, sessionId, metadata: {} });
}

beforeEach(() => {
  commands = [];
  drawn = [];
  paint = vi.fn((bitmap: unknown) => drawn.push(bitmap));
  bitmaps = [];
  ports = [];
  screenshot = {};
  onEvent = events();
  onDetach = events();
  const stream = { id: "canvas-stream" };
  vi.stubGlobal("document", {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        fillStyle: "",
        fillRect: vi.fn(),
        drawImage: paint,
      }),
      captureStream: (fps: number) => ({ ...stream, fps }),
    }),
  });
  vi.stubGlobal("createImageBitmap", () => {
    const bitmap =
      bitmaps.length === 1
        ? { width: 800, height: 800, close: vi.fn() }
        : { width: 1280, height: 800, close: vi.fn() };
    bitmaps.push(bitmap);
    return Promise.resolve(bitmap);
  });
  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage: vi.fn(() => Promise.resolve()),
      connect: ({ name }: { name: string }) => {
        const pair = portPair(name);
        ports.push(pair);
        // The background's onConnect hands its end to the screencast server.
        serveScreencast(pair.background as unknown as chrome.runtime.Port);
        return pair.offscreen;
      },
    },
    debugger: {
      onEvent,
      onDetach,
      sendCommand: (target: { tabId?: number }, method: string, params?: unknown) => {
        commands.push({ tabId: target.tabId, method, params });
        return Promise.resolve(method === "Page.captureScreenshot" ? screenshot : {});
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("screencast recording", () => {
  it("records the run's tab at a steady rate and paints the last frame again while it is still", async () => {
    const id = crypto.randomUUID();
    const forget = expectScreencast(id, TAB);
    const opening = openScreencast(id, { width: 1280, height: 800 }, vi.fn());
    await vi.waitFor(() =>
      expect(commands).toContainEqual({
        tabId: TAB,
        method: "Page.startScreencast",
        params: { format: "jpeg", quality: 85, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 },
      }),
    );
    forget();
    // A frame from another tab is never painted.
    frame(1, TAB + 1);
    frame(1);
    const source = await opening;
    expect(source.stream).toMatchObject({ id: "canvas-stream", fps: SCREENCAST_FPS });
    // Each frame is acknowledged once drawn, so Chrome sends the next one.
    await vi.waitFor(() =>
      expect(commands).toContainEqual({
        tabId: TAB,
        method: "Page.screencastFrameAck",
        params: { sessionId: 1 },
      }),
    );
    const painted = drawn.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Nothing new arrived, yet the canvas kept painting the same frame.
    expect(drawn.length).toBeGreaterThanOrEqual(painted + 3);
    expect(new Set(drawn).size).toBe(1);

    frame(2);
    await vi.waitFor(() => expect(bitmaps).toHaveLength(2));
    await vi.waitFor(() => expect(bitmaps[0]?.close).toHaveBeenCalled());

    // Before stop, the last picture is painted at the frame rate for a moment, with no timer:
    // the timers are held here, as Chrome may hold a hidden page's.
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
    const beforeFlush = drawn.length;
    await source.flush();
    vi.useRealTimers();
    expect(drawn.length - beforeFlush).toBeGreaterThanOrEqual(8);
    expect(drawn.at(-1)).toBe(bitmaps[1]);

    // The recording finished: the screencast stops in the tab and nothing paints any more.
    source.close();
    await vi.waitFor(() =>
      expect(commands.at(-1)).toEqual({ tabId: TAB, method: "Page.stopScreencast" }),
    );
    expect(onEvent.listeners.size).toBe(0);
    const final = drawn.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(drawn.length).toBe(final);
  });

  it("keeps painting one stream on switch, close and switch back, without stretching a new shape", async () => {
    const id = crypto.randomUUID();
    const forget = expectScreencast(id, TAB);
    const ended = vi.fn();
    const opening = openScreencast(id, { width: 1280, height: 800 }, ended);
    await vi.waitFor(() => expect(onEvent.listeners.size).toBe(1));
    forget();
    frame(1);
    const source = await opening;
    const other = TAB + 1;
    showTab(id, other);
    frame(2); // A frame arriving from the tab we just left.
    frame(1, other); // Chrome starts numbering again in this tab.
    await vi.waitFor(() => {
      expect(paint).toHaveBeenCalledWith(bitmaps[1], 240, 0, 800, 800);
      expect(bitmaps).toHaveLength(2);
      expect(commands).toContainEqual({
        tabId: other,
        method: "Page.screencastFrameAck",
        params: { sessionId: 1 },
      });
    });
    showTab(id, other + 1);
    showTab(id, other);
    for (const listener of onDetach.listeners) listener({ tabId: other });
    // The previous tab was C, but the driver goes back to A. The screencast must not switch to C.
    frame(1, other + 1);
    showTab(id, TAB);
    frame(1);
    await vi.waitFor(() => expect(bitmaps).toHaveLength(3));
    expect(
      commands.filter(({ method }) => method === "Page.startScreencast").map(({ tabId }) => tabId),
    ).toEqual([TAB, other, other + 1, other, TAB]);
    expect(ports).toHaveLength(1);
    expect(ended).not.toHaveBeenCalled();
    source.close();
  });

  it("keeps a paused stream through a lost worker and waits for the rebound tab's first frame", async () => {
    const id = crypto.randomUUID();
    const forget = expectScreencast(id, TAB);
    const ended = vi.fn();
    const opening = openScreencast(id, { width: 640, height: 400 }, ended);
    await vi.waitFor(() => expect(onEvent.listeners.size).toBe(1));
    frame(1);
    const source = await opening;
    forget();
    source.pause();
    ports[0]?.background.disconnect();
    await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledOnce());
    expect(ended).not.toHaveBeenCalled();
    const release = expectScreencast(id, TAB);
    const resumed = vi.fn();
    const next = source.resume().then(resumed);
    await vi.waitFor(() => expect(ports).toHaveLength(2));
    expect(resumed).not.toHaveBeenCalled();
    frame(2);
    await next;
    expect(ended).not.toHaveBeenCalled();
    source.close();
    release();
  });

  it("ends the recording when the tab closes or the person cancels debugging", async () => {
    const id = crypto.randomUUID();
    expectScreencast(id, TAB);
    const ended = vi.fn();
    const opening = openScreencast(id, { width: 640, height: 400 }, ended);
    await vi.waitFor(() => expect(onEvent.listeners.size).toBe(1));
    frame(1);
    (await opening).pause();
    for (const listener of onDetach.listeners) listener({ tabId: TAB });
    await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
    expect(bitmaps[0]?.close).toHaveBeenCalled();
    expect(onDetach.listeners.size).toBe(0);
  });

  it("pictures a page the screencast left still with a screenshot, so actions stay in the video", async () => {
    const id = crypto.randomUUID();
    expectScreencast(id, TAB);
    const opening = openScreencast(id, { width: 1280, height: 800 }, vi.fn());
    await vi.waitFor(() => expect(onEvent.listeners.size).toBe(1));
    frame(1);
    const source = await opening;
    screenshot = { data: btoa("screenshot bytes") };
    // Chrome sends nothing more, as when it stops drawing the page while the agent works.
    await vi.waitFor(() => expect(bitmaps).toHaveLength(2), { timeout: 2_000 });
    expect(commands).toContainEqual({
      tabId: TAB,
      method: "Page.captureScreenshot",
      params: { format: "jpeg", quality: 85, optimizeForSpeed: true },
    });
    // The offscreen page acknowledges it, and Chrome is never asked to acknowledge a screenshot.
    expect(commands.filter(({ method }) => method === "Page.screencastFrameAck")).toHaveLength(1);
    source.close();
  });

  it("refuses a recording nobody asked for, and a page that never sends a frame", async () => {
    const stray = openScreencast(crypto.randomUUID(), { width: 640, height: 400 }, vi.fn());
    await expect(stray).rejects.toThrow("capture-source-unavailable");
    expect(commands).toEqual([]);

    vi.useFakeTimers();
    const id = crypto.randomUUID();
    expectScreencast(id, TAB);
    const silent = openScreencast(id, { width: 640, height: 400 }, vi.fn());
    const refused = expect(silent).rejects.toThrow("capture-no-video");
    await vi.advanceTimersByTimeAsync(5_000);
    await refused;
    await vi.advanceTimersByTimeAsync(0);
    expect(commands.at(-1)).toEqual({ tabId: TAB, method: "Page.stopScreencast" });
  });
});
