import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeMediaDuration } from "./native-presentation.ts";

let video: {
  duration: number;
  preload: string;
  src: string;
  onloadedmetadata: (() => void) | null;
  onerror: (() => void) | null;
  removeAttribute: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
};
let controller: AbortController;
let removeListener: ReturnType<typeof vi.spyOn>;
let createElement: ReturnType<typeof vi.fn>;
let createUrl: ReturnType<typeof vi.spyOn>;
let revokeUrl: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  controller = new AbortController();
  removeListener = vi.spyOn(controller.signal, "removeEventListener");
  video = {
    duration: 2.9709,
    preload: "",
    src: "",
    onloadedmetadata: null,
    onerror: null,
    removeAttribute: vi.fn(),
    load: vi.fn(),
  };
  createElement = vi.fn(() => video);
  vi.stubGlobal("document", { createElement });
  createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:source");
  revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function read() {
  return nativeMediaDuration(new Blob(["synthetic source"]), controller.signal);
}
function cleaned() {
  expect(video.onloadedmetadata).toBeNull();
  expect(video.onerror).toBeNull();
  expect(video.removeAttribute).toHaveBeenCalledExactlyOnceWith("src");
  expect(video.load).toHaveBeenCalledOnce();
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith("blob:source");
  expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
}

it("reads metadata without playback, attaching an element or needing a gesture", async () => {
  const pending = read();
  expect(video.preload).toBe("metadata");
  expect(video.src).toBe("blob:source");
  video.onloadedmetadata?.();
  await expect(pending).resolves.toBe(2.9709);
  cleaned();
});
it.each([NaN, Infinity, 0, -1])("rejects an unknown native endpoint %s", async (duration) => {
  video.duration = duration;
  const pending = read();
  video.onloadedmetadata?.();
  await expect(pending).rejects.toMatchObject({
    message: "narration-video-changed",
    cause: "unknown native source endpoint",
  });
  cleaned();
});
it("cleans up after a native media error", async () => {
  const pending = read();
  video.onerror?.();
  await expect(pending).rejects.toMatchObject({ cause: "native source metadata failed" });
  cleaned();
});
it("does not allocate resources when already aborted", async () => {
  controller.abort();
  await expect(read()).rejects.toMatchObject({ name: "AbortError" });
  expect(createElement).not.toHaveBeenCalled();
  expect(createUrl).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("cleans up when cancelled during the metadata read", async () => {
  const pending = read();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  cleaned();
});
it("fails closed and releases the source at its bounded deadline", async () => {
  const pending = read();
  const rejected = expect(pending).rejects.toMatchObject({
    message: "narration-video-changed",
    cause: "native source metadata deadline",
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await rejected;
  cleaned();
});
it("cleans up if assigning the source throws", async () => {
  Object.defineProperty(video, "src", {
    set: () => {
      throw new Error("synthetic load failure");
    },
  });
  await expect(read()).rejects.toThrow("synthetic load failure");
  cleaned();
});
