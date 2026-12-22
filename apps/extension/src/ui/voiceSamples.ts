import type { Language } from "@enarro/shared";

// The last three connection tests in this library tab. No audio, address, key or recording
// is written to storage. A new save (even the same endpoint with another key) gets a new scope.
const clips = new Map<string, { url: string; durationMs: number }>();
const listeners = new Set<() => void>();
let activeScope: string | null = null;

function drop(key: string): void {
  const clip = clips.get(key);
  if (clip) URL.revokeObjectURL(clip.url);
  clips.delete(key);
}

function publish(): void {
  for (const listener of listeners) listener();
}

export function subscribeVoiceSamples(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function selectSampleScope(scope: string | null): void {
  if (scope === activeScope) return;
  for (const key of clips.keys()) drop(key);
  activeScope = scope;
  publish();
}

export function testedVoiceSample(scope: string, voice: string, language: Language) {
  return scope === activeScope ? clips.get(JSON.stringify([voice, language])) : undefined;
}

export function keepTestedVoiceSample(
  scope: string,
  voice: string,
  language: Language,
  blob: Blob,
  durationMs: number,
) {
  if (scope !== activeScope) return;
  const key = JSON.stringify([voice, language]);
  drop(key);
  if (clips.size === 3) {
    const oldest = clips.keys().next();
    if (!oldest.done) drop(oldest.value);
  }
  const clip = { url: URL.createObjectURL(blob), durationMs };
  clips.set(key, clip);
  publish();
  return clip;
}
