import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunSchema } from "../../shared/agent.ts";
import {
  NARRATION_MAX_IMPORT_BYTES,
  NarrationClipRefSchema,
  NarrationClipSchema,
  NarrationProjectSchema,
  type NarrationLine,
  type NarrationProject,
} from "../../shared/narration.ts";
import type { JournalEntry, Recording } from "../../shared/protocol.ts";
import {
  captionDurationMs,
  draftLines,
  narrationCaptions,
  planTimeline,
  presentationTimeline,
  voiceWindows,
} from "./project.ts";
import {
  completeExportFile,
  createExportFile,
  exportName,
  latestExportFile,
  readReadyExportFile,
  removeExportFiles,
} from "./files.ts";
import { planCopy } from "./plan-copy.ts";

function line(overrides: Partial<NarrationLine> = {}): NarrationLine {
  return {
    id: crypto.randomUUID(),
    text: "Open the consent screen.",
    startMs: 0,
    captionMs: null,
    audio: null,
    journalId: null,
    ...overrides,
  };
}

function project(
  lines: NarrationLine[],
  recordingId: string = crypto.randomUUID(),
): NarrationProject {
  return {
    recordingId,
    revision: 0,
    language: "pt-BR",
    voice: "Kore",
    captions: true,
    lines,
    updatedAt: 0,
  };
}

function voiced(startMs: number, durationMs: number, text = "Clique em Permitir."): NarrationLine {
  return line({
    text,
    startMs,
    audio: {
      id: crypto.randomUUID(),
      origin: "generated",
      durationMs,
      bytes: 3,
      spokenText: text,
    },
  });
}

describe("narration timeline", () => {
  it("shows room to speak before export, in video order, without clipping the estimate to caption length", () => {
    const draft = line({ text: "a".repeat(150), startMs: 1000 });
    const second = voiced(4000, 700);
    const blank = line({ text: "", startMs: 2000 });
    const unplaced = line({ startMs: null });
    const lines = [second, blank, unplaced, draft];
    const windows = voiceWindows(lines, 6000, null, "Kore");
    expect([...windows.values()]).toEqual([
      { availableMs: 3000, speechMs: 10000, estimated: true, endsAtNextLine: true },
      { availableMs: 2000, speechMs: 700, estimated: false, endsAtNextLine: false },
    ]);
    const tied = voiceWindows([draft, { ...second, startMs: 1000 }], 6000, null, "Kore");
    expect([...tied.values()].map((value) => value.availableMs)).toEqual([0, 5000]);
  });

  it("estimates edited words from this voice's recorded pace, not a stale clip's length", () => {
    const edited = voiced(0, 2000, "1234567890");
    if (!edited.audio) throw new Error("test line needs audio");
    edited.audio.voiceName = "Kore";
    edited.text = "12345";
    const fit = (voice: string) => voiceWindows([edited], 5000, "google", voice).get(edited.id);
    expect(fit("Kore")).toMatchObject({ speechMs: 1000, estimated: true });
    expect(fit("Puck")?.speechMs).toBeCloseTo(5000 / 15);
  });

  it("burns only observed plan captions on the media clock, including the opening page", () => {
    const read = (atMs: number, planStep?: number): JournalEntry => ({
      id: crypto.randomUUID(),
      recordingId: crypto.randomUUID(),
      atMs,
      durationMs: 20,
      kind: "inspect",
      label: "private label",
      outcome: "ok",
      url: "https://example.com/",
      error: null,
      planStep,
    });
    const captions = ["First", "", "Third", "Not shown"];
    const entries: JournalEntry[] = [
      read(122),
      read(15_996, 1),
      { ...read(16_000, 4), kind: "handoff", paused: true },
      { ...read(20_000, 4), kind: "click", outcome: "declined" },
      read(80_000, 2),
      read(83_000, 3),
      read(89_000, 1),
      read(92_000, 4),
    ];
    const copy = planTimeline(entries, captions, 90_000.25);
    expect(copy.durationMs).toBe(90_000.25);
    expect(copy.holds).toEqual([]);
    expect(copy.lines.map(({ startMs, endMs, text }) => [startMs, endMs, text])).toEqual([
      [0, 80_000, "First"],
      [83_000, 89_000, "Third"],
      [89_000, 90_000.25, "First"],
    ]);
    expect(planTimeline(entries, captions, 15_000).lines).toEqual([]);
    expect(planTimeline([read(122), read(500, 3)], captions, 2000).lines[0]?.startMs).toBe(500);
  });

  it("places lines on the measured video time without moving them", () => {
    const first = voiced(1_000, 2_000);
    const second = line({ text: "Pronto.", startMs: 3_000, captionMs: 1_500 });
    const timeline = presentationTimeline(project([second, first]), 5_000);
    expect(timeline.issues).toEqual([]);
    expect(timeline.lines.map((value) => [value.startMs, value.endMs])).toEqual([
      [1_000, 3_000],
      [3_000, 4_500],
    ]);
  });

  it("holds the picture between two steps and at the end, but rejects missing anchors and stale words", () => {
    const early = voiced(0, 3_000);
    const overlapping = voiced(2_000, 1_000);
    const late = voiced(4_500, 1_000);
    const unplaced = line({ startMs: null });
    const edited = voiced(6_000, 500);
    edited.text = "Texto mudou depois da voz.";
    const timeline = presentationTimeline(
      project([early, overlapping, late, unplaced, edited]),
      5_000,
    );
    expect(timeline.issues).toEqual([
      { lineId: unplaced.id, issue: "unplaced" },
      { lineId: edited.id, issue: "stale-audio" },
      { lineId: edited.id, issue: "outside" },
    ]);
    expect(timeline.holds).toEqual([
      { atMs: 2000, durationMs: 1000 },
      { atMs: 5000, durationMs: 500 },
    ]);
    expect(timeline.durationMs).toBe(6500);
    expect(timeline.lines.map(({ startMs, endMs }) => [startMs, endMs])).toEqual([
      [0, 3000],
      [3000, 4000],
      [5500, 6500],
    ]);
    expect(narrationCaptions(timeline)).toContain("00:00:05.500 --> 00:00:06.500");
    expect(narrationCaptions(timeline, "original")).toContain("00:00:04.500 --> 00:00:05.000");
  });

  it("ignores text-only drafts when captions are off, then validates them when enabled", () => {
    const audio = voiced(0, 1_000);
    const drafts = [
      line({ startMs: null }),
      line({ startMs: 500, captionMs: 2_000 }),
      line({ startMs: 1_500, captionMs: 2_000 }),
    ];
    const next = { ...project([audio, ...drafts]), captions: false };
    expect(presentationTimeline(next, 3_000)).toMatchObject({
      holds: [{ atMs: 500, durationMs: 500 }],
      durationMs: 3500,
      lines: [
        { id: audio.id, text: audio.text, startMs: 0, endMs: 1_000, audioId: audio.audio?.id },
      ],
      issues: [],
    });
    const captioned = presentationTimeline({ ...next, captions: true }, 3_000);
    expect(captioned.issues).toEqual([{ lineId: drafts[0]?.id, issue: "unplaced" }]);
    expect(captioned.durationMs).toBe(5000);
  });

  it("uses the same nearest-sample grid for placement, overlap and the video endpoint", () => {
    const first = voiced(9_000.015, 1_000);
    const timeline = presentationTimeline(project([first]), 10_000.015);
    expect(timeline.issues).toEqual([]);
    expect(timeline.lines[0]?.startMs).toBeCloseTo(9_000.020833333334, 8);
    expect(timeline.lines[0]?.endMs).toBeCloseTo(10_000.020833333334, 8);
    const sampleMs = 1000 / 48000;
    expect(timeline.holds).toEqual([]);
    expect(presentationTimeline(project([voiced(9_000.035, 1_000)]), 10_000.015).holds).toEqual([
      { atMs: 10_000.015, durationMs: sampleMs },
    ]);
    const before = voiced(0.015, 1_000);
    const touching = voiced(1_000.014, 1_000);
    expect(presentationTimeline(project([before, touching]), 3_000).issues).toEqual([]);
    expect(
      presentationTimeline(project([before, { ...touching, startMs: 1_000.001 }]), 3_000).holds,
    ).toEqual([{ atMs: 1000, durationMs: sampleMs }]);
  });

  it("keeps imported audio when its caption text changes", () => {
    const imported = voiced(0, 1_000);
    if (!imported.audio) throw new Error("test line needs audio");
    imported.audio = { ...imported.audio, origin: "imported", spokenText: null };
    imported.text = "Legenda nova";
    expect(presentationTimeline(project([imported]), 2_000).issues).toEqual([]);
  });

  it("skips blank lines and writes one caption cue per spoken or captioned line", () => {
    const timeline = presentationTimeline(
      project([
        line({ text: "  ", startMs: null }),
        line({ text: "Linha\nquebrada <b>", startMs: 500 }),
      ]),
      10_000,
    );
    expect(timeline.issues).toEqual([]);
    const end = 500 + captionDurationMs("Linha\nquebrada <b>");
    const expectedEnd = `00:00:0${Math.floor(end / 1000)}.${String(end % 1000).padStart(3, "0")}`;
    expect(narrationCaptions(timeline)).toBe(
      `WEBVTT\n\n00:00:00.500 --> ${expectedEnd}\nLinha quebrada &lt;b&gt;\n`,
    );
  });

  it("applies one hold once even when several following lines used to overlap it", () => {
    const outer = voiced(0, 5_000);
    const inner = voiced(1_000, 500);
    const later = voiced(2_000, 500);
    const timeline = presentationTimeline(project([outer, inner, later]), 6_000);
    expect(timeline.holds).toEqual([{ atMs: 1000, durationMs: 4000 }]);
    expect(timeline.lines.map((item) => item.startMs)).toEqual([0, 5000, 6000]);
  });

  it("speaks tied anchors in editor order and combines their holds", () => {
    const lines = [voiced(0, 500, "First"), voiced(0, 250, "Second"), voiced(0, 1000, "Third")];
    const timeline = presentationTimeline(project(lines), 1000);
    expect(timeline.holds).toEqual([{ atMs: 0, durationMs: 750 }]);
    expect(timeline.lines.map(({ text, startMs, endMs }) => [text, startMs, endMs])).toEqual([
      ["First", 0, 500],
      ["Second", 500, 750],
      ["Third", 750, 1750],
    ]);
  });

  it("rejects invalid duration, duplicate lines and invalid clip metadata", () => {
    const first = line();
    for (const duration of [0, -1, NaN, Infinity])
      expect(() => presentationTimeline(project([first]), duration)).toThrow(
        "narration-source-unreadable",
      );
    expect(NarrationProjectSchema.safeParse(project([first, first])).success).toBe(false);
    const audio = voiced(0, 1_000).audio;
    expect(
      NarrationClipRefSchema.safeParse({ ...audio, bytes: NARRATION_MAX_IMPORT_BYTES + 1 }).success,
    ).toBe(false);
    expect(NarrationClipRefSchema.safeParse({ ...audio, durationMs: Infinity }).success).toBe(
      false,
    );
    expect(NarrationClipRefSchema.safeParse({ ...audio, origin: "imported" }).success).toBe(false);
    expect(
      NarrationClipSchema.safeParse({
        id: crypto.randomUUID(),
        recordingId: crypto.randomUUID(),
        createdAt: 0,
        blob: new Blob(),
      }).success,
    ).toBe(false);
  });

  it("drafts from the approved plan first, then from recorded actions", () => {
    const entry = (kind: JournalEntry["kind"]): JournalEntry => ({
      id: crypto.randomUUID(),
      recordingId: crypto.randomUUID(),
      atMs: 10,
      durationMs: 5,
      kind,
      label: "Sign in",
      outcome: "ok",
      url: "https://example.com/",
      error: null,
    });
    const entries = [entry("inspect"), entry("click")];
    expect(draftLines(null, entries, () => "Clique em Entrar").map((value) => value.text)).toEqual([
      "Clique em Entrar",
    ]);
    expect(draftLines(null, [], () => "").map((value) => value.text)).toEqual([""]);
    expect(draftLines(null, entries, () => "x").every((value) => value.startMs === null)).toBe(
      true,
    );
  });

  it("starts plan lines where the agent said each step began, fitted to the next line", () => {
    const step = (
      atMs: number,
      planStep: number,
      extra: Partial<JournalEntry> = {},
    ): JournalEntry => ({
      id: crypto.randomUUID(),
      recordingId: crypto.randomUUID(),
      atMs,
      durationMs: 100,
      kind: "click",
      label: "Equipe",
      outcome: "ok",
      url: "https://example.com/",
      error: null,
      planStep,
      ...extra,
    });
    const run = RunSchema.parse({
      id: crypto.randomUUID(),
      recordingId: null,
      tabId: 1,
      draft: {
        goal: "Mostre como convidar alguém",
        instructions: "",
        allowedOrigins: ["https://example.com"],
        language: "pt-BR",
      },
      plan: [
        "Abra as configurações da conta",
        "Abra a página da equipe",
        "Convide uma pessoa",
        "Confira o convite",
      ],
      status: "complete",
      source: "tab",
      startedAt: 1,
      updatedAt: 2,
      turns: 1,
      inputTokens: 0,
      outputTokens: 0,
      usageUnknown: false,
      pending: null,
      message: "",
      error: null,
    });
    const first = step(400, 1);
    const third = step(1_000, 3);
    const second = step(5_000, 2);
    const lines = draftLines(
      run,
      [
        step(100, 1, { kind: "inspect" }),
        first,
        step(600, 3, { outcome: "declined" }),
        // The agent went back a step, and its later entries come first in this list.
        step(6_000, 2),
        second,
        third,
      ],
      () => "unused",
    );
    // Plan order stays; step 4 was never reached, so its line waits for a start time.
    expect(lines.map((value) => [value.text, value.startMs, value.journalId])).toEqual([
      ["Abra as configurações da conta", 400, first.id],
      ["Abra a página da equipe", 5_000, second.id],
      ["Convide uma pessoa", 1_000, third.id],
      ["Confira o convite", null, null],
    ]);
    // Step 1's caption would run past step 3 at 1 s, so it ends there. The others fit as they are.
    expect(lines.map((value) => value.captionMs)).toEqual([600, null, null, null]);
    const unreached = lines[3]?.id;
    expect(presentationTimeline(project(lines), 10_000).issues).toEqual([
      { lineId: unreached, issue: "unplaced" },
    ]);
  });

  it("seeds plan lines with the plan's captions, and a step without one with an empty line", () => {
    const run = RunSchema.parse({
      id: crypto.randomUUID(),
      recordingId: null,
      tabId: 1,
      draft: {
        goal: "Record the App Review video",
        instructions: "",
        allowedOrigins: ["https://example.com"],
        language: "pt-BR",
      },
      plan: ["Click Conectar", "Wait for the redirect", "Open the profile"],
      captions: ["instagram_business_basic: reads the username.", "", "Shows the profile picture."],
      status: "complete",
      source: "tab",
      startedAt: 1,
      updatedAt: 2,
      turns: 1,
      inputTokens: 0,
      outputTokens: 0,
      usageUnknown: false,
      pending: null,
      message: "",
      error: null,
    });
    const entry = (atMs: number, planStep: number): JournalEntry => ({
      id: crypto.randomUUID(),
      recordingId: crypto.randomUUID(),
      atMs,
      durationMs: 100,
      kind: "click",
      label: "Conectar",
      outcome: "ok",
      url: "https://example.com/",
      error: null,
      planStep,
    });
    const lines = draftLines(run, [entry(500, 1), entry(9_000, 2)], () => "unused");
    expect(lines.map((value) => [value.text, value.startMs])).toEqual([
      ["instagram_business_basic: reads the username.", 500],
      ["", 9_000],
      ["Shows the profile picture.", null],
    ]);
  });
});

/** A clip made by the person's own provider: a voice name of any spelling and who made it. */
function ownVoiced(text: string, startMs = 0): NarrationLine {
  return line({
    text,
    startMs,
    audio: {
      id: crypto.randomUUID(),
      origin: "generated",
      durationMs: 1_000,
      bytes: 3,
      spokenText: text,
      voiceName: "af_bella",
      provider: "custom",
      requestId: crypto.randomUUID(),
    },
  });
}

describe("a voice from the person's own provider", () => {
  it("lets the project hold any trimmed voice name up to 80 characters", () => {
    const saved = { ...project([line()]), voice: "  af_bella " };
    expect(NarrationProjectSchema.parse(saved).voice).toBe("af_bella");
    // A project saved before this change still reads.
    expect(NarrationProjectSchema.parse({ ...saved, voice: "Kore" }).voice).toBe("Kore");
    for (const voice of ["", "   ", "v".repeat(81)])
      expect(NarrationProjectSchema.safeParse({ ...saved, voice }).success).toBe(false);
  });

  it("lets a generated clip name its voice as a string and the provider that made it", () => {
    const clip = ownVoiced("Open the page.").audio;
    expect(NarrationClipRefSchema.parse(clip)).toMatchObject({
      voiceName: "af_bella",
      provider: "custom",
    });
    // An account clip has neither, and still reads.
    expect(NarrationClipRefSchema.safeParse(voiced(0, 1_000).audio).success).toBe(true);
    expect(NarrationClipRefSchema.safeParse({ ...clip, provider: "elevenlabs" }).success).toBe(
      true,
    );
    expect(NarrationClipRefSchema.safeParse({ ...clip, provider: "unknown" }).success).toBe(false);
    expect(NarrationClipRefSchema.safeParse({ ...clip, voiceName: "v".repeat(81) }).success).toBe(
      false,
    );
    // Imported audio was made by nobody's voice service.
    expect(
      NarrationClipRefSchema.safeParse({ ...clip, origin: "imported", spokenText: null }).success,
    ).toBe(false);
  });

  it("flags its clip as out of date when the words change, and blocks export like any generated clip", () => {
    const same = ownVoiced("Open the page.");
    expect(presentationTimeline(project([same]), 5_000).issues).toEqual([]);

    const edited = { ...same, text: "Open the settings page." };
    expect(presentationTimeline(project([edited]), 5_000).issues).toEqual([
      { lineId: edited.id, issue: "stale-audio" },
    ]);
  });
});

describe("narration storage", () => {
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  function recording(overrides: Partial<Recording> = {}): Recording {
    return {
      id: crypto.randomUUID(),
      title: "Consent review",
      source: "tab",
      status: "complete",
      owner: "offscreen",
      tabId: 1,
      startedAt: 1,
      updatedAt: 2,
      endedAt: 2,
      durationMs: 5_000,
      bytes: 4,
      chunks: 1,
      mimeType: "video/webm",
      width: 800,
      height: 600,
      error: null,
      ...overrides,
    };
  }

  it("saves with a revision check, keeps only referenced clips and deletes with the recording", async () => {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const saved = recording();
    await recordings.createRecording(saved);

    const first = await narration.saveProject(project([line()], saved.id), null);
    expect(first.revision).toBe(0);
    await expect(narration.saveProject(project([], saved.id), null)).rejects.toThrow(
      "narration-changed",
    );

    const withAudio = voiced(0, 1_000);
    if (!withAudio.audio) throw new Error("test line needs audio");
    const clipId = withAudio.audio.id;
    const second = await narration.saveProject({ ...first, lines: [withAudio] }, 0, {
      id: clipId,
      blob: new Blob(["wav"]),
    });
    expect(second.revision).toBe(1);
    expect(await (await narration.readClip(clipId)).text()).toBe("wav");

    await narration.saveProject({ ...second, lines: [line()] }, 1);
    await expect(narration.readClip(clipId)).rejects.toThrow("narration-clip-missing");

    await recordings.deleteRecording(saved.id);
    expect(await narration.readProject(saved.id)).toBeNull();
  });

  it("keeps saved speech in the known recording language at creation, save and export", async () => {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const { exportNarratedVideo } = await import("./export.ts");
    const source = recording();
    await recordings.createRecording(source);
    const run = RunSchema.parse({
      id: crypto.randomUUID(),
      recordingId: source.id,
      tabId: 1,
      draft: {
        goal: "Mostre as configurações",
        instructions: "",
        allowedOrigins: ["https://example.com"],
        language: "pt-BR",
      },
      plan: ["Abra as configurações"],
      status: "complete",
      source: "tab",
      startedAt: 1,
      updatedAt: 2,
      turns: 1,
      inputTokens: 0,
      outputTokens: 0,
      usageUnknown: false,
      pending: null,
      message: "",
      error: null,
    });
    await recordings.saveAgentRun(run);
    const audio = voiced(0, 1_000);
    if (!audio.audio) throw new Error("test needs audio");
    const draft = project([audio], source.id);
    await expect(
      narration.saveProject({ ...draft, language: "en" }, null, {
        id: audio.audio.id,
        blob: new Blob(["wav"]),
      }),
    ).rejects.toThrow("narration-language-mismatch");
    await expect(narration.readClip(audio.audio.id)).rejects.toThrow("narration-clip-missing");
    const saved = await narration.saveProject(draft, null, {
      id: audio.audio.id,
      blob: new Blob(["wav"]),
    });
    await expect(narration.saveProject({ ...saved, language: "en" }, 0)).rejects.toThrow(
      "narration-language-mismatch",
    );
    await expect(
      exportNarratedVideo({
        video: new Blob(["not decoded: language must fail first"]),
        project: { ...saved, language: "en" },
        clips: new Map(),
        signal: new AbortController().signal,
        onProgress: () => undefined,
      }),
    ).rejects.toThrow("narration-language-mismatch");
    expect(await narration.readProject(source.id)).toEqual(saved);
    expect(await (await narration.readClip(audio.audio.id)).text()).toBe("wav");
  });

  it("requires a saved language choice before an export can write media", async () => {
    const recordings = await import("../recording/store.ts");
    const { exportNarratedVideo } = await import("./export.ts");
    const source = recording();
    await recordings.createRecording(source);
    await expect(
      exportNarratedVideo({
        video: new Blob(["must not be decoded"]),
        project: project([line()], source.id),
        clips: new Map(),
        signal: new AbortController().signal,
        onProgress: () => undefined,
      }),
    ).rejects.toThrow("narration-project-missing");
  });

  it("checks the recording field even without a linked run, before saving or exporting audio", async () => {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const { exportNarratedVideo } = await import("./export.ts");
    const source = recording({ language: "es" });
    await recordings.createRecording(source);
    const audio = voiced(0, 1_000);
    if (!audio.audio) throw new Error("test needs audio");
    const draft = project([audio], source.id);
    await expect(
      narration.saveProject(draft, null, { id: audio.audio.id, blob: new Blob(["wav"]) }),
    ).rejects.toThrow("narration-language-mismatch");
    expect(await narration.readProject(source.id)).toBeNull();
    await expect(narration.readClip(audio.audio.id)).rejects.toThrow("narration-clip-missing");
    const saved = await narration.saveProject({ ...draft, language: "es" }, null, {
      id: audio.audio.id,
      blob: new Blob(["wav"]),
    });
    // A corrupted/imported field must block export, never relabel the saved speech.
    await recordings.transaction(["recordings"], "readwrite", async (tx) => {
      await recordings.result(tx.objectStore("recordings").put({ ...source, language: "en" }));
    });
    await expect(narration.assertProjectLanguage(saved)).rejects.toThrow(
      "narration-language-mismatch",
    );
    await expect(
      exportNarratedVideo({
        video: new Blob(["must fail before media decoding"]),
        project: saved,
        clips: new Map(),
        signal: new AbortController().signal,
        onProgress: () => undefined,
      }),
    ).rejects.toThrow("narration-language-mismatch");
    expect(await narration.readProject(source.id)).toEqual(saved);
    expect(await (await narration.readClip(audio.audio.id)).text()).toBe("wav");
  });

  it("keeps the first saved language when an older recording has no known run", async () => {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const source = recording();
    await recordings.createRecording(source);
    const saved = await narration.saveProject(project([line()], source.id), null);
    expect((await recordings.getRecording(source.id))?.language).toBe("pt-BR");
    await expect(recordings.recordingLanguage(source.id, "es")).rejects.toThrow(
      "recording-language-mismatch",
    );
    await expect(narration.saveProject({ ...saved, language: "es" }, 0)).rejects.toThrow(
      "narration-language-mismatch",
    );
    await expect(narration.assertProjectLanguage({ ...saved, language: "es" })).rejects.toThrow(
      "narration-language-mismatch",
    );
    expect(await narration.readProject(source.id)).toEqual(saved);
  });

  it("upgrades database 2 to 3 without changing recorded media", async () => {
    const source = recording();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("enarro-recordings", 2);
      request.onupgradeneeded = () => {
        request.result
          .createObjectStore("recordings", { keyPath: "id" })
          .createIndex("status", "status");
        request.result.createObjectStore("chunks", { keyPath: ["recordingId", "sequence"] });
        request.result
          .createObjectStore("journal", { keyPath: "id" })
          .createIndex("recordingId", "recordingId");
        request.result
          .createObjectStore("runs", { keyPath: "id" })
          .createIndex("recordingId", "recordingId");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error("fixture open failed", { cause: request.error }));
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["recordings", "chunks"], "readwrite");
      tx.objectStore("recordings").put(source);
      tx.objectStore("chunks").put({
        recordingId: source.id,
        sequence: 0,
        blob: new Blob(["data"]),
      });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(new Error("fixture write failed", { cause: tx.error }));
    });
    db.close();
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    expect(await recordings.getRecording(source.id)).toEqual(source);
    expect(await (await recordings.recordingBlob(source.id)).text()).toBe("data");
    expect((await narration.saveProject(project([line()], source.id), null)).revision).toBe(0);
    expect(
      await recordings.transaction(["narration", "narrationClips"], "readonly", (tx) =>
        Promise.resolve(tx.db.version),
      ),
    ).toBe(3);
    expect(await (await recordings.recordingBlob(source.id)).text()).toBe("data");
  });

  it("serializes concurrent saves and rolls back missing, changed or foreign clips", async () => {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const source = recording();
    const other = recording();
    await recordings.createRecording(source);
    await recordings.createRecording(other);
    const first = await narration.saveProject(project([line()], source.id), null);
    const results = await Promise.allSettled([
      narration.saveProject({ ...first, lines: [line({ text: "one" })] }, 0),
      narration.saveProject({ ...first, lines: [line({ text: "two" })] }, 0),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const current = await narration.readProject(source.id);
    if (!current) throw new Error("test needs project");
    const audio = voiced(0, 1000);
    if (!audio.audio) throw new Error("test needs audio");
    await expect(narration.saveProject({ ...current, lines: [audio] }, 1)).rejects.toThrow(
      "narration-clip-missing",
    );
    await expect(
      narration.saveProject({ ...current, lines: [audio] }, 1, {
        id: audio.audio.id,
        blob: new Blob(["wrong size"]),
      }),
    ).rejects.toThrow("narration-clip-mismatch");
    expect((await narration.readProject(source.id))?.revision).toBe(1);
    await expect(narration.readClip(audio.audio.id)).rejects.toThrow("narration-clip-missing");
    const saved = await narration.saveProject({ ...current, lines: [audio] }, 1, {
      id: audio.audio.id,
      blob: new Blob(["wav"]),
    });
    await expect(narration.saveProject(project([audio], other.id), null)).rejects.toThrow(
      "narration-clip-mismatch",
    );
    await expect(
      narration.saveProject(project([audio], other.id), null, {
        id: audio.audio.id,
        blob: new Blob(["wav"]),
      }),
    ).rejects.toThrow("narration-clip-exists");
    expect(await narration.readProject(other.id)).toBeNull();
    expect(saved.revision).toBe(2);
    await recordings.deleteRecording(source.id);
    await expect(narration.readClip(audio.audio.id)).rejects.toThrow("narration-clip-missing");
  });

  it("deletes a recording without creating a generated-copy directory", async () => {
    const recordings = await import("../recording/store.ts");
    const source = recording();
    await recordings.createRecording(source);
    const getDirectoryHandle = vi.fn((_name: string, options: { create?: boolean }) =>
      Promise.reject(
        new DOMException(
          "No generated copies",
          options.create ? "QuotaExceededError" : "NotFoundError",
        ),
      ),
    );
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, _options: object, operation: () => Promise<unknown>) =>
          operation(),
      },
      storage: { getDirectory: () => Promise.resolve({ getDirectoryHandle }) },
    });
    await recordings.deleteRecording(source.id);
    expect(getDirectoryHandle).toHaveBeenCalledWith("narrated", { create: false });
    expect(await recordings.getRecording(source.id)).toBeUndefined();
  });

  it("keeps the recording available when generated-copy cleanup fails", async () => {
    const recordings = await import("../recording/store.ts");
    const source = recording();
    await recordings.createRecording(source);
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, _options: object, operation: () => Promise<unknown>) =>
          operation(),
      },
      storage: { getDirectory: () => Promise.reject(new Error("cleanup failed")) },
    });
    await expect(recordings.deleteRecording(source.id)).rejects.toThrow("cleanup failed");
    expect(await recordings.getRecording(source.id)).toEqual(source);
  });

  it("refuses narration on a recording still in progress", async () => {
    const recordings = await import("../recording/store.ts");
    const narration = await import("./store.ts");
    const active = recording({ status: "recording", endedAt: null });
    await recordings.createRecording(active);
    await expect(narration.saveProject(project([], active.id), null)).rejects.toThrow(
      "recording-active",
    );
  });
});

describe("completed export files", () => {
  function storage(onWrite: (name: string) => void = () => undefined) {
    const files = new Map<string, string>();
    const handle = (name: string) => ({
      kind: "file",
      getFile: () => Promise.resolve(new File([files.get(name) ?? ""], name)),
      createWritable: () => {
        let pending = "";
        return Promise.resolve({
          write: (text: string) => {
            pending = text;
            onWrite(name);
            return Promise.resolve();
          },
          close: () => {
            files.set(name, pending);
            return Promise.resolve();
          },
          abort: () => Promise.resolve(),
        });
      },
    });
    const directory = {
      getFileHandle: (name: string, options?: { create?: boolean }) => {
        if (!files.has(name) && !options?.create)
          return Promise.reject(new DOMException("Not found", "NotFoundError"));
        if (!files.has(name)) files.set(name, "");
        return Promise.resolve(handle(name));
      },
      entries: async function* () {
        for (const name of await Promise.resolve([...files.keys()])) yield [name, handle(name)];
      },
      keys: async function* () {
        yield* await Promise.resolve([...files.keys()]);
      },
      removeEntry: (name: string) => {
        files.delete(name);
        return Promise.resolve();
      },
    };
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: () =>
          Promise.resolve({ getDirectoryHandle: () => Promise.resolve(directory) }),
      },
    });
    return files;
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("publishes only nonempty finalized copies and preserves an earlier copy on a retry", async () => {
    const files = storage();
    const id = crypto.randomUUID();
    const original = exportName(id, 1, "mp4");
    const stream = await createExportFile(original);
    await stream.write("video");
    await stream.close();
    expect(await latestExportFile(id)).toBeNull();
    await expect(readReadyExportFile(original)).rejects.toThrow("narration-export-missing");
    await completeExportFile(original, 6500);
    expect((await latestExportFile(id))?.durationMs).toBe(6500);
    expect((await readReadyExportFile(original)).durationMs).toBe(6500);
    expect((await latestExportFile(id))?.name).toBe(original);
    expect((await readReadyExportFile(original)).file.size).toBe(5);
    const retry = exportName(id, 1, "mp4");
    expect(retry).not.toBe(original);
    await (await createExportFile(retry)).abort();
    const empty = exportName(id, 2, "mp4");
    await (await createExportFile(empty)).close();
    await expect(completeExportFile(empty, 500)).rejects.toThrow();
    expect((await latestExportFile(id))?.name).toBe(original);
    files.set(`${retry}.ready`, "{");
    expect((await latestExportFile(id))?.name).toBe(original);
    await expect(readReadyExportFile(retry)).rejects.toThrow("narration-export-missing");
    files.set(`${retry}.ready`, JSON.stringify({ bytes: 123, completedAt: Date.now() }));
    expect((await latestExportFile(id))?.name).toBe(original);
    await expect(readReadyExportFile(retry)).rejects.toThrow("narration-export-missing");
  });

  it.each(["mp4", "webm"] as const)(
    "keeps the verified plan %s separate from editor copies",
    async (container) => {
      const files = storage();
      const id = crypto.randomUUID();
      const edited = exportName(id, 42, container);
      const automatic = exportName(id, "plan", container);
      files.set(edited, "private narration");
      files.set(automatic, "plan");
      await completeExportFile(edited, 11_000);
      expect(await planCopy(id)).toBeNull();
      await completeExportFile(automatic, 10_000);
      expect((await latestExportFile(id))?.name).toBe(edited);
      await removeExportFiles(id, null, "editor");
      expect(await latestExportFile(id)).toBeNull();
      const copy = await planCopy(id);
      expect(copy?.file.type).toBe(`video/${container}`);
      expect(await copy?.file.text()).toBe("plan");
      expect(copy?.durationMs).toBe(10_000);
      files.set(automatic, "damaged");
      expect(await planCopy(id)).toBeNull();
      await removeExportFiles(id);
      expect(files.size).toBe(0);
    },
  );

  it("does not publish when Stop arrives while writing the completion marker", async () => {
    const controller = new AbortController();
    storage((name) => {
      if (name.endsWith(".ready")) controller.abort();
    });
    const id = crypto.randomUUID();
    const name = exportName(id, 0, "webm");
    const stream = await createExportFile(name);
    await stream.write("video");
    await stream.close();
    await expect(completeExportFile(name, 500, controller.signal)).rejects.toThrow();
    expect(await latestExportFile(id)).toBeNull();
  });

  it("deletes only the chosen recording's generated files, including unfinished entries", async () => {
    const files = storage();
    const id = crypto.randomUUID();
    const chosen = exportName(id, 0, "webm");
    const other = exportName(crypto.randomUUID(), 0, "mp4");
    files.set(chosen, "copy");
    files.set(`${chosen}.ready`, "marker");
    files.set(other, "other");
    await removeExportFiles(id);
    expect([...files.keys()]).toEqual([other]);
  });
});
