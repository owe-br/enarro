import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decodeClip, clipDurationMs } from "./export.ts";
import { nativeMediaDuration } from "./native-presentation.ts";
import { NARRATION_MAX_IMPORT_BYTES } from "../../shared/narration.ts";

interface Sample {
  sampleRate: number;
  numberOfChannels: number;
  numberOfFrames: number;
  timestamp: number;
  copyTo: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}
const fixture = vi.hoisted(() => {
  const samples: Sample[] = [];
  const warnings = new Set<(messages: unknown[]) => void>();
  return {
    duration: 1,
    rate: 48_000,
    channels: 1,
    audioTracks: 1,
    videoTracks: 0,
    format: "mp4",
    warning: "",
    onTracks: (): void => undefined,
    onSample: (): void => undefined,
    samples,
    warnings,
    dispose: vi.fn(),
    allocate: vi.fn(),
    sink: vi.fn(),
    removeWarning: vi.fn(() => warnings.clear()),
  };
});
vi.mock("./native-presentation.ts", () => ({ nativeMediaDuration: vi.fn() }));
vi.mock("mediabunny", () => ({
  MP4: "mp4",
  ALL_FORMATS: ["mp4", "wave", "webm"],
  BlobSource: class {
    constructor(readonly blob: Blob) {}
  },
  Input: class {
    getAudioTracks() {
      fixture.onTracks();
      if (fixture.warning) fixture.warnings.forEach((warn) => warn([fixture.warning]));
      return Promise.resolve(
        Array.from({ length: fixture.audioTracks }, () => ({
          computeDuration: () => Promise.resolve(fixture.duration),
          getNumberOfChannels: () => Promise.resolve(fixture.channels),
          getSampleRate: () => Promise.resolve(fixture.rate),
        })),
      );
    }
    getVideoTracks() {
      return Promise.resolve(Array.from({ length: fixture.videoTracks }, () => ({})));
    }
    getFormat() {
      return Promise.resolve(fixture.format);
    }
    dispose = fixture.dispose;
  },
  AudioSampleSink: class {
    constructor() {
      fixture.sink();
    }
    *samples() {
      for (const sample of fixture.samples) {
        fixture.onSample();
        yield sample;
      }
    }
  },
  Logging: {
    on: (_level: string, callback: (messages: unknown[]) => void) => {
      fixture.warnings.add(callback);
      return fixture.removeWarning;
    },
  },
}));

function sample(frames = Math.ceil(fixture.duration * fixture.rate) + 100) {
  return {
    sampleRate: fixture.rate,
    numberOfChannels: fixture.channels,
    numberOfFrames: frames,
    timestamp: 0,
    copyTo: vi.fn((plane: Float32Array) => plane.fill(0.25)),
    close: vi.fn(),
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(fixture, {
    duration: 1,
    rate: 48_000,
    channels: 1,
    audioTracks: 1,
    videoTracks: 0,
    format: "mp4",
    warning: "",
    onTracks: () => undefined,
    onSample: () => undefined,
  });
  fixture.warnings.clear();
  fixture.samples.splice(0, fixture.samples.length, sample());
  vi.mocked(nativeMediaDuration).mockResolvedValue(1);
  vi.stubGlobal(
    "AudioBuffer",
    class {
      pcm: Float32Array;
      constructor(options: { length: number }) {
        fixture.allocate(options);
        this.pcm = new Float32Array(options.length);
      }
      getChannelData() {
        return this.pcm;
      }
    },
  );
});
afterEach(() => {
  expect(fixture.warnings.size).toBe(0);
  vi.unstubAllGlobals();
});
const clip = new Blob(["synthetic audio"]);
function noDecode() {
  expect(fixture.allocate).not.toHaveBeenCalled();
  expect(fixture.sink).not.toHaveBeenCalled();
  expect(fixture.dispose).toHaveBeenCalled();
  expect(fixture.removeWarning).toHaveBeenCalledOnce();
}

it.each(["wave", "webm"])(
  "keeps %s decoding independent of native MP4 metadata",
  async (format) => {
    fixture.format = format;
    const pcm = await decodeClip(clip);
    expect(pcm).toHaveLength(48_000);
    expect(pcm.every((value) => value === 0.25)).toBe(true);
    expect(nativeMediaDuration).not.toHaveBeenCalled();
    expect(fixture.samples[0]?.close).toHaveBeenCalledOnce();
  },
);
it.each([1.0226666666666666, 1.0023333333333333])(
  "keeps AAC frame padding trimmed at %s s",
  async (duration) => {
    fixture.duration = duration;
    fixture.samples.splice(0, 1, sample());
    vi.mocked(nativeMediaDuration).mockResolvedValue(Math.round(duration * 1_000_000) / 1_000_000);
    const pcm = await decodeClip(clip);
    expect(pcm).toHaveLength(Math.ceil(duration * 48_000));
    expect(pcm.at(-1)).toBe(0.25);
  },
);
it("allows Chrome to round a genuine AAC tail up by one source sample, not a codec frame", async () => {
  fixture.duration = 1.0023333333333333;
  fixture.samples.splice(0, 1, sample());
  vi.mocked(nativeMediaDuration).mockResolvedValue(1.002354);
  await expect(clipDurationMs(clip)).resolves.toBe((48_112 / 48_000) * 1000);
});
it.each([0.5, 0.999999, 1.000022, 1.021333])(
  "rejects native endpoint %s before PCM allocation",
  async (endpoint) => {
    vi.mocked(nativeMediaDuration).mockResolvedValue(endpoint);
    await expect(clipDurationMs(clip)).rejects.toMatchObject({
      message: "narration-audio-unreadable",
      cause: "native audio endpoint differs from packets",
    });
    noDecode();
  },
);
it("maps native metadata failures to an audio import error", async () => {
  vi.mocked(nativeMediaDuration).mockRejectedValue(new Error("narration-video-changed"));
  await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
  noDecode();
});
it.each([
  "Unsupported edit list: multiple edits are not currently supported. Only using first edit.",
  "Unsupported edit list entry: media rate must be 1.",
])("rejects unsupported edit semantics: %s", async (warning) => {
  fixture.warning = warning;
  await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
  expect(nativeMediaDuration).not.toHaveBeenCalled();
  noDecode();
});
it("also rejects an unsupported edit warning emitted during decoding", async () => {
  fixture.onSample = () =>
    fixture.warnings.forEach((warn) =>
      warn(["Unsupported edit list entry: media rate must be 1."]),
    );
  await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
  expect(fixture.samples[0]?.close).toHaveBeenCalledOnce();
  expect(fixture.dispose).toHaveBeenCalled();
});
it.each([{ audioTracks: 0 }, { audioTracks: 2 }, { videoTracks: 1 }])(
  "rejects missing or ambiguous tracks %j",
  async (tracks) => {
    Object.assign(fixture, tracks);
    await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
    expect(nativeMediaDuration).not.toHaveBeenCalled();
    noDecode();
  },
);
it.each([0, NARRATION_MAX_IMPORT_BYTES + 1])(
  "keeps the compressed import size bound %s",
  async (size) => {
    // A Blob size double avoids allocating 32 MiB just to exercise the preflight.
    const oversized = new Blob(["size double"]);
    Object.defineProperty(oversized, "size", { value: size });
    await expect(decodeClip(oversized)).rejects.toThrow("narration-audio-size");
    expect(fixture.allocate).not.toHaveBeenCalled();
    expect(fixture.dispose).not.toHaveBeenCalled();
  },
);
it.each([{ duration: 180.001 }, { duration: 180, channels: 2 }, { duration: 180, rate: 96_000 }])(
  "keeps duration and 64 MiB decoded allocation bounds %j",
  async (metadata) => {
    Object.assign(fixture, metadata);
    await expect(decodeClip(clip)).rejects.toThrow("narration-audio-size");
    expect(nativeMediaDuration).not.toHaveBeenCalled();
    noDecode();
  },
);
it("allocates nothing when cancelled before import", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(decodeClip(clip, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(fixture.dispose).not.toHaveBeenCalled();
  expect(fixture.allocate).not.toHaveBeenCalled();
});
it.each(["metadata", "native metadata", "decode"])(
  "cancels during %s and releases the decoder and listener",
  async (stage) => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    if (stage === "metadata") fixture.onTracks = () => controller.abort();
    if (stage === "decode") fixture.onSample = () => controller.abort();
    if (stage === "native metadata")
      vi.mocked(nativeMediaDuration).mockImplementation(
        (_blob, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new DOMException("cancelled", "AbortError")),
              { once: true },
            );
            controller.abort();
          }),
      );
    await expect(decodeClip(clip, controller.signal)).rejects.toThrow("narration-export-cancelled");
    expect(fixture.dispose).toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    if (stage === "decode") expect(fixture.samples[0]?.close).toHaveBeenCalledOnce();
    else expect(fixture.allocate).not.toHaveBeenCalled();
  },
);
it.each([Number.NaN, Infinity, -Infinity])(
  "rejects nonfinite decoded samples: %s",
  async (value) => {
    fixture.format = "wave";
    fixture.samples[0]?.copyTo.mockImplementation((plane: Float32Array) => {
      plane.fill(value);
    });
    await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
    expect(fixture.samples[0]?.close).toHaveBeenCalledOnce();
    expect(fixture.dispose).toHaveBeenCalled();
  },
);

it("rejects nonfinite native resampler output", async () => {
  fixture.format = "wave";
  fixture.rate = 24_000;
  fixture.samples.splice(0, 1, sample());
  vi.stubGlobal(
    "OfflineAudioContext",
    class {
      destination = null;
      createBufferSource() {
        return { buffer: null, connect: vi.fn(), start: vi.fn() };
      }
      startRendering() {
        return Promise.resolve({ getChannelData: () => new Float32Array([Number.NaN]) });
      }
    },
  );
  await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
  expect(fixture.dispose).toHaveBeenCalled();
});

it("closes a decoded sample and the input on a decoder error", async () => {
  fixture.samples[0]?.copyTo.mockImplementation(() => {
    throw new Error("synthetic decode error");
  });
  await expect(decodeClip(clip)).rejects.toThrow("narration-audio-unreadable");
  expect(fixture.samples[0]?.close).toHaveBeenCalledOnce();
  expect(fixture.dispose).toHaveBeenCalled();
});
