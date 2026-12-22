import { useEffect, useRef, useState } from "react";

interface PlacedLine {
  id: string;
  sourceStartMs: number;
  /** Where the next line starts, or the video's end. */
  sourceEndMs: number;
}

export interface VoicedLine extends PlacedLine {
  audioId: string;
  durationMs: number;
}

const POSITION_EVENTS = ["timeupdate", "seeked", "loadedmetadata"] as const;

/** The line on screen at the player's time, kept in state only when it changes. */
export function useActiveLine(player: HTMLVideoElement | null, lines: PlacedLine[]): string | null {
  const [active, setActive] = useState<string | null>(null);
  const latest = useRef(lines);
  useEffect(() => {
    latest.current = lines;
  });
  useEffect(() => {
    if (!player) return;
    const update = () => {
      const ms = player.currentTime * 1000;
      const line = latest.current.find(
        (entry) => entry.sourceStartMs <= ms && ms < entry.sourceEndMs,
      );
      setActive(line?.id ?? null);
    };
    update();
    for (const name of POSITION_EVENTS) player.addEventListener(name, update);
    return () => {
      for (const name of POSITION_EVENTS) player.removeEventListener(name, update);
    };
  }, [player]);
  return active;
}

/**
 * Plays each line's voice with the original video, the way the video copy will sound: a voice
 * starts at its line, and when it still speaks where the next line starts, the picture waits for
 * it. Nothing is saved, sent or billed. A person's own pause, play and seek always win.
 * ponytail: every clip of the script is read into memory when the editor opens (120 lines at most).
 */
export function useVoicePreview(
  player: HTMLVideoElement | null,
  lines: VoicedLine[],
  load: (audioId: string) => Promise<Blob>,
  enabled: boolean,
): void {
  const clips = useRef(new Map<string, HTMLAudioElement>());
  const latest = useRef({ lines, enabled });
  useEffect(() => {
    latest.current = { lines, enabled };
  });
  const ids = lines.map((line) => line.audioId).join();

  // Read the clips once per set of audio ids. A removed clip lets go of its memory.
  useEffect(() => {
    const wanted = new Set(ids ? ids.split(",") : []);
    for (const [id, audio] of clips.current) {
      if (wanted.has(id)) continue;
      audio.pause();
      URL.revokeObjectURL(audio.src);
      clips.current.delete(id);
    }
    let live = true;
    for (const id of wanted) {
      if (clips.current.has(id)) continue;
      void load(id).then(
        (blob) => {
          if (!live || clips.current.has(id)) return;
          const audio = new Audio(URL.createObjectURL(blob));
          audio.preload = "auto";
          clips.current.set(id, audio);
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
    // load reads storage by id; the joined ids are the dependency.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [ids]);

  useEffect(() => {
    const all = clips.current;
    return () => {
      for (const audio of all.values()) {
        audio.pause();
        URL.revokeObjectURL(audio.src);
      }
      all.clear();
    };
  }, []);

  useEffect(() => {
    if (!player) return;
    let current: { line: VoicedLine; audio: HTMLAudioElement } | null = null;
    let holding = false;
    let frame = 0;

    const stopVoice = () => {
      current?.audio.pause();
      current = null;
      holding = false;
    };
    const voiceEnded = () => {
      if (!holding) return;
      holding = false;
      void player.play().catch(() => undefined);
    };
    const sync = () => {
      if (!latest.current.enabled || player.paused || holding) return;
      const ms = player.currentTime * 1000;
      if (current && !current.audio.paused && ms >= current.line.sourceEndMs - 20) {
        // The voice still speaks where the next line starts: the picture waits, as in the copy.
        holding = true;
        player.pause();
        return;
      }
      const line = latest.current.lines.find(
        (entry) => entry.sourceStartMs <= ms && ms < entry.sourceStartMs + entry.durationMs,
      );
      if (!line || current?.line.id === line.id) return;
      const audio = clips.current.get(line.audioId);
      if (!audio) return;
      current?.audio.pause();
      current = { line, audio };
      audio.onended = voiceEnded;
      audio.playbackRate = player.playbackRate;
      audio.currentTime = Math.max(0, ms - line.sourceStartMs) / 1000;
      void audio.play().catch(() => undefined);
    };
    const loop = () => {
      sync();
      frame = requestAnimationFrame(loop);
    };
    const played = () => {
      // Play while the picture waits skips the rest of that voice.
      if (holding) stopVoice();
      else if (current?.audio.paused && !current.audio.ended)
        void current.audio.play().catch(() => undefined);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(loop);
    };
    const paused = () => {
      cancelAnimationFrame(frame);
      if (!holding) current?.audio.pause();
    };
    const sought = () => stopVoice();
    const rate = () => {
      if (current) current.audio.playbackRate = player.playbackRate;
    };
    player.addEventListener("play", played);
    player.addEventListener("pause", paused);
    player.addEventListener("seeking", sought);
    player.addEventListener("ratechange", rate);
    if (!player.paused) played();
    return () => {
      cancelAnimationFrame(frame);
      stopVoice();
      player.removeEventListener("play", played);
      player.removeEventListener("pause", paused);
      player.removeEventListener("seeking", sought);
      player.removeEventListener("ratechange", rate);
    };
  }, [player]);
}
