import { useEffect, useRef } from "react";

/** Where a time sits along the video, as a CSS percentage kept inside the track. */
function percentOf(ms: number, durationMs: number): string {
  return `${Math.min(100, Math.max(0, (ms / durationMs) * 100))}%`;
}

export interface TimelineBlock {
  id: string;
  number: number;
  startMs: number;
  endMs: number;
  voiced: boolean;
}

/** A drag that moved less than this is a click. */
const DRAG_SLOP_PX = 4;

/**
 * The lines as blocks along the original video, with its playhead. A click on a block or on the
 * track moves the player there; dragging a block moves its line's start in tenths of a second,
 * with the video following. Pointer only: the script list does the same from the keyboard.
 */
export function ScriptTimeline({
  durationMs,
  blocks,
  activeId,
  player,
  onSeek,
  onMove,
  onPick,
}: {
  durationMs: number;
  blocks: TimelineBlock[];
  activeId: string | null;
  player: HTMLVideoElement | null;
  onSeek: (ms: number) => void;
  onMove: (id: string, startMs: number) => void;
  onPick: (id: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLSpanElement>(null);
  const drag = useRef<{
    pointerId: number;
    x: number;
    startMs: number;
    atMs: number | null;
  } | null>(null);
  // The click that ends a drag is not a pick.
  const dragged = useRef(false);
  const blockPlace = (block: TimelineBlock) => ({
    insetInlineStart: percentOf(block.startMs, durationMs),
    inlineSize: `max(0.375rem, ${percentOf(block.endMs - block.startMs, durationMs)})`,
  });
  // A drag that ends where it began puts the block back, since React saw no change to redraw.
  const placeBlock = (element: HTMLElement, block: TimelineBlock) =>
    Object.assign(element.style, blockPlace(block));

  // The playhead follows the player every frame while it plays, without a React render.
  useEffect(() => {
    if (!player) return;
    let frame = 0;
    const paint = () => {
      head.current?.style.setProperty(
        "inset-inline-start",
        percentOf(player.currentTime * 1000, durationMs),
      );
    };
    const loop = () => {
      paint();
      frame = requestAnimationFrame(loop);
    };
    const start = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(loop);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      paint();
    };
    paint();
    player.addEventListener("play", start);
    player.addEventListener("pause", stop);
    player.addEventListener("seeked", paint);
    player.addEventListener("loadedmetadata", paint);
    if (!player.paused) start();
    return () => {
      cancelAnimationFrame(frame);
      player.removeEventListener("play", start);
      player.removeEventListener("pause", stop);
      player.removeEventListener("seeked", paint);
      player.removeEventListener("loadedmetadata", paint);
    };
  }, [player, durationMs]);

  return (
    <div
      ref={track}
      className="script-timeline"
      aria-hidden="true"
      onPointerDown={(event) => {
        if (event.target !== track.current) return;
        const box = track.current.getBoundingClientRect();
        onSeek(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * durationMs);
      }}
    >
      {blocks.map((block) => (
        <button
          key={block.id}
          type="button"
          tabIndex={-1}
          className="timeline-block"
          data-active={block.id === activeId}
          data-voiced={block.voiced}
          style={blockPlace(block)}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              pointerId: event.pointerId,
              x: event.clientX,
              startMs: block.startMs,
              atMs: null,
            };
          }}
          onPointerMove={(event) => {
            const active = drag.current;
            const width = track.current?.getBoundingClientRect().width ?? 0;
            if (active?.pointerId !== event.pointerId || !width) return;
            const dx = event.clientX - active.x;
            if (active.atMs === null && Math.abs(dx) < DRAG_SLOP_PX) return;
            const raw = active.startMs + (dx / width) * durationMs;
            const atMs = Math.round(Math.min(durationMs - 100, Math.max(0, raw)) / 100) * 100;
            active.atMs = atMs;
            // Until the drop, only this block moves: its end stays where it was.
            event.currentTarget.style.insetInlineStart = percentOf(atMs, durationMs);
            event.currentTarget.style.inlineSize = `max(0.375rem, ${percentOf(block.endMs - atMs, durationMs)})`;
            onSeek(atMs);
          }}
          onPointerUp={(event) => {
            const active = drag.current;
            drag.current = null;
            if (active?.pointerId !== event.pointerId || active.atMs === null) return;
            dragged.current = true;
            if (active.atMs !== block.startMs) onMove(block.id, active.atMs);
            else placeBlock(event.currentTarget, block);
          }}
          onPointerCancel={(event) => {
            drag.current = null;
            placeBlock(event.currentTarget, block);
            onSeek(block.startMs);
          }}
          onClick={() => {
            if (dragged.current) {
              dragged.current = false;
              return;
            }
            onSeek(block.startMs);
            onPick(block.id);
          }}
        >
          {block.number}
        </button>
      ))}
      <span ref={head} className="timeline-head" />
    </div>
  );
}
