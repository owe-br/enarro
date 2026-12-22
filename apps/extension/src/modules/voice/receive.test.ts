import { describe, expect, it, vi } from "vitest";
import type { NarrationLine } from "../../shared/narration.ts";
import { VoiceAudioSchema, type VoiceLocalJob } from "../../shared/voice.ts";
import { sha256Hex } from "../../lib/sha256.ts";
import { inspectVoiceReply } from "./receive.ts";

const TEXT = "Click Settings, then the plan.";
const audio = VoiceAudioSchema.parse({
  name: `${crypto.randomUUID()}.wav`,
  format: "wav",
  bytes: 4,
});

async function job(patch: Partial<VoiceLocalJob> = {}): Promise<VoiceLocalJob> {
  return {
    requestId: crypto.randomUUID(),
    recordingId: crypto.randomUUID(),
    lineId: crypto.randomUUID(),
    textHash: await sha256Hex(TEXT),
    provider: "custom",
    providerName: "127.0.0.1:8880",
    model: "kokoro",
    voice: "af_bella",
    connectionId: crypto.randomUUID(),
    status: "ready",
    error: null,
    stopRequested: false,
    audio,
    lengthMs: null,
    clipId: null,
    previousAudioId: null,
    createdAt: 0,
    ...patch,
  };
}
const line = (patch: Partial<NarrationLine> = {}): NarrationLine => ({
  id: crypto.randomUUID(),
  text: TEXT,
  startMs: null,
  captionMs: null,
  audio: null,
  journalId: null,
  ...patch,
});
function io(overrides: Partial<Parameters<typeof inspectVoiceReply>[2]> = {}) {
  return {
    read: vi.fn(() => Promise.resolve(new Blob(["abcd"], { type: "audio/wav" }))),
    measure: vi.fn(() => Promise.resolve(1_400)),
    length: vi.fn(() => Promise.resolve(1_400)),
    ...overrides,
  };
}

describe("the reply waiting for a page", () => {
  it("is kept, with the length the decoder measured", async () => {
    const reads = io();
    const receipt = await inspectVoiceReply(await job(), line(), reads);
    expect(receipt).toMatchObject({ kind: "keep", durationMs: 1_400 });
    expect(reads.read).toHaveBeenCalledWith(audio);
  });

  it("ignores spaces around the words, as the request did", async () => {
    expect((await inspectVoiceReply(await job(), line({ text: `  ${TEXT}\n` }), io())).kind).toBe(
      "keep",
    );
  });

  it("is dropped as out of date when the words changed, before the file is even read", async () => {
    const reads = io();
    expect(await inspectVoiceReply(await job(), line({ text: `${TEXT} More.` }), reads)).toEqual({
      kind: "drop",
      reason: "voice-stale",
    });
    expect(reads.read).not.toHaveBeenCalled();
  });

  it("is dropped as out of date when other audio took the line meanwhile", async () => {
    const taken = line({
      audio: {
        id: crypto.randomUUID(),
        origin: "imported",
        durationMs: 1_000,
        bytes: 3,
        spokenText: null,
      },
    });
    expect(await inspectVoiceReply(await job(), taken, io())).toMatchObject({
      reason: "voice-stale",
    });
    // The clip the request replaces is the one it saw.
    const before = taken.audio?.id ?? null;
    expect(
      (await inspectVoiceReply(await job({ previousAudioId: before }), taken, io())).kind,
    ).toBe("keep");
  });

  it("is a lost reply when the file is gone", async () => {
    const gone = io({ read: vi.fn(() => Promise.reject(new DOMException("x", "NotFoundError"))) });
    expect(await inspectVoiceReply(await job(), line(), gone)).toEqual({
      kind: "drop",
      reason: "voice-lost",
    });
  });

  it("is audio Enarro can't use when the decoder cannot read it", async () => {
    const bad = io({
      measure: vi.fn(() => Promise.reject(new Error("narration-audio-unreadable"))),
    });
    expect(await inspectVoiceReply(await job(), line(), bad)).toEqual({
      kind: "drop",
      reason: "voice-bad-audio",
    });
  });

  it("is too long when it is past 180 s, and says how long", async () => {
    const long = io({
      measure: vi.fn(() => Promise.reject(new Error("narration-audio-size"))),
      length: vi.fn(() => Promise.resolve(200_500)),
    });
    expect(await inspectVoiceReply(await job(), line(), long)).toEqual({
      kind: "drop",
      reason: "voice-too-long",
      lengthMs: 200_500,
    });
  });

  it("is not called too long when the size problem is not about length", async () => {
    // A high sample rate can fill the decoded budget well inside 180 s.
    const dense = io({
      measure: vi.fn(() => Promise.reject(new Error("narration-audio-size"))),
      length: vi.fn(() => Promise.resolve(120_000)),
    });
    expect(await inspectVoiceReply(await job(), line(), dense)).toMatchObject({
      reason: "voice-bad-audio",
    });
    const unknown = io({
      measure: vi.fn(() => Promise.reject(new Error("narration-audio-size"))),
      length: vi.fn(() => Promise.reject(new Error("narration-audio-unreadable"))),
    });
    expect(await inspectVoiceReply(await job(), line(), unknown)).toMatchObject({
      reason: "voice-bad-audio",
    });
  });
});
