import type { CanvasSink, CanvasSource } from "mediabunny";
import type { Timeline } from "./project.ts";

export const CAPTION_VIDEO_FPS = 30;

/** Samples the source picture on the copy's clock, holding the last frame before each inserted wait. */
function* pictureTimes(timeline: Timeline, first: number, sourceMs: number): Generator<number> {
  let offset = 0;
  let index = 0;
  const frames = Math.ceil((timeline.durationMs * CAPTION_VIDEO_FPS) / 1000);
  for (let frame = 0; frame < frames; frame++) {
    const time = (frame * 1000) / CAPTION_VIDEO_FPS;
    let hold = timeline.holds[index];
    while (hold && time >= hold.atMs + offset + hold.durationMs) {
      offset += hold.durationMs;
      hold = timeline.holds[++index];
    }
    // At EOF, keep the last picture even when a WebM packet starts exactly at that time.
    const holdPicture = hold && hold.atMs !== sourceMs ? hold.atMs - 0.001 : sourceMs;
    const ms = Math.min(time - offset, holdPicture);
    yield Math.max(first, ms / 1000);
  }
}

function wrap(ctx: OffscreenCanvasRenderingContext2D, text: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of text.split(/\s+/u)) {
    const next = row ? `${row} ${word}` : word;
    if (ctx.measureText(next).width <= width) {
      row = next;
      continue;
    }
    if (row) rows.push(row);
    row = "";
    // A pasted URL or a language without spaces can exceed the width on its own.
    for (const char of word) {
      if (row && ctx.measureText(row + char).width > width) {
        rows.push(row);
        row = "";
      }
      row += char;
    }
  }
  if (row) rows.push(row);
  return rows;
}

/** Draws captions in stable, two-line blocks. Long cues page by reading length, not guessed speech timestamps. */
export async function writeCaptionedPictures({
  canvas,
  sink,
  source,
  timeline,
  first,
  sourceMs,
  signal,
  written,
}: {
  canvas: OffscreenCanvas;
  sink: CanvasSink;
  source: CanvasSource;
  timeline: Timeline;
  first: number;
  sourceMs: number;
  signal: AbortSignal;
  written: (seconds: number) => Promise<void>;
}): Promise<void> {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("narration-export-failed");
  const { width, height } = canvas;
  const size = Math.max(12, Math.round(Math.min(width, height) * 0.055));
  const leading = Math.ceil(size * 1.2);
  ctx.font = `700 ${size}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lines = timeline.lines.filter(({ text, startMs, endMs }) => text && endMs > startMs);
  let cue = 0;
  let rows: string[] = [];
  let displayed = -1;
  let frame = 0;
  const end = timeline.durationMs / 1000;
  for await (const picture of sink.canvasesAtTimestamps(pictureTimes(timeline, first, sourceMs))) {
    signal.throwIfAborted();
    if (!picture) throw new Error("narration-source-unreadable");
    ctx.drawImage(picture.canvas, 0, 0, width, height);
    const seconds = frame / CAPTION_VIDEO_FPS;
    const time = seconds * 1000;
    while (cue < lines.length && (lines[cue]?.endMs ?? 0) <= time) cue++;
    const line = lines[cue];
    if (line && time >= line.startMs) {
      if (displayed !== cue) {
        rows = wrap(ctx, line.text, width * 0.79);
        displayed = cue;
      }
      const pages = Math.ceil(rows.length / 2);
      const index = Math.min(
        pages - 1,
        Math.floor(((time - line.startMs) / (line.endMs - line.startMs)) * pages),
      );
      const page = rows.slice(index * 2, index * 2 + 2);
      const padding = Math.ceil(size * 0.42);
      const panelWidth =
        Math.max(...page.map((words) => ctx.measureText(words).width)) + 2 * padding;
      const panelHeight = page.length * leading + padding;
      const y = height * 0.86 - panelHeight;
      ctx.beginPath();
      ctx.roundRect((width - panelWidth) / 2, y, panelWidth, panelHeight, padding);
      ctx.fillStyle = "rgba(15, 15, 17, 0.94)";
      ctx.fill();
      ctx.fillStyle = "#fff";
      for (const [row, words] of page.entries()) {
        ctx.fillText(words, width / 2, y + padding / 2 + (row + 0.5) * leading);
      }
    }
    await source.add(seconds, Math.min(1 / CAPTION_VIDEO_FPS, end - seconds));
    await written(seconds);
    frame++;
  }
  if (!frame) throw new Error("narration-source-unreadable");
  source.close();
}
