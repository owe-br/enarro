/** Read the source's presentation endpoint, including MP4 edits the demuxer may ignore. No playback. */
export async function nativeMediaDuration(source: Blob, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted();
  const video = document.createElement("video");
  const url = URL.createObjectURL(source);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => undefined;
  try {
    return await new Promise<number>((resolve, reject) => {
      const fail = (detail: string) =>
        reject(new Error("narration-video-changed", { cause: detail }));
      video.onloadedmetadata = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) resolve(video.duration);
        else fail("unknown native source endpoint");
      };
      video.onerror = () => fail("native source metadata failed");
      abort = () => reject(new DOMException("narration-export-cancelled", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => fail("native source metadata deadline"), 10_000);
      signal.throwIfAborted();
      video.preload = "metadata";
      video.src = url;
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    video.onloadedmetadata = null;
    video.onerror = null;
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}
