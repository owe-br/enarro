import type { EncodedPacket } from "mediabunny";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldVideoPackets, verifyVideoCopy } from "./fidelity.ts";
import type { Timeline } from "./project.ts";

type Packet = {
  -readonly [
    Key in "timestamp" | "duration" | "data" | "type" | "sequenceNumber" | "byteLength" | "sideData"
  ]: EncodedPacket[Key];
};

const fixture = vi.hoisted(() => {
  const listeners = new Set<(messages: unknown[]) => unknown>();
  class Track {
    format = "mp4";
    resolution = 30_000;
    config: VideoDecoderConfig | null = {
      codec: "avc1.42c015",
      codedWidth: 320,
      codedHeight: 240,
      description: new Uint8Array([1, 2, 3]),
    };
    matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    width = 320;
    height = 240;
    aspect = { num: 1, den: 1 };
    color: VideoColorSpaceInit = { primaries: "bt709", fullRange: false };
    packets: Packet[] = [];
    first: number | null = null;
    endpoint: number | null = null;
    nativeEndpoint: number | null = null;
    reads = 0;
    closed = false;
    onRead = () => undefined;
    warning: string | null = null;
    getDecoderConfig() {
      if (this.warning) listeners.forEach((listener) => listener([this.warning]));
      return Promise.resolve(this.config);
    }
    getTransformationMatrix() {
      return Promise.resolve(this.matrix);
    }
    getDisplayWidth() {
      return Promise.resolve(this.width);
    }
    getDisplayHeight() {
      return Promise.resolve(this.height);
    }
    getPixelAspectRatio() {
      return Promise.resolve(this.aspect);
    }
    getColorSpace() {
      return Promise.resolve(this.color);
    }
    getTimeResolution() {
      return Promise.resolve(this.resolution);
    }
    getFirstTimestamp() {
      return Promise.resolve(this.first ?? Math.min(...this.packets.map((p) => p.timestamp)));
    }
    computeDuration() {
      return Promise.resolve(
        this.endpoint ?? Math.max(...this.packets.map((p) => p.timestamp + p.duration)),
      );
    }
  }
  return {
    Track,
    tracks: new Map<Blob, Track | null>(),
    nativeSources: [] as Blob[],
    disposed: 0,
    listeners,
  };
});
vi.mock("mediabunny", () => ({
  MP4: "mp4",
  WEBM: "webm",
  Logging: {
    on: (_event: string, listener: (messages: unknown[]) => unknown) => {
      fixture.listeners.add(listener);
      return () => fixture.listeners.delete(listener);
    },
  },
  BlobSource: class {
    constructor(readonly blob: Blob) {}
  },
  Input: class {
    track: InstanceType<typeof fixture.Track> | null;
    constructor(options: { source: { blob: Blob } }) {
      this.track = fixture.tracks.get(options.source.blob) ?? null;
    }
    getPrimaryVideoTrack() {
      return Promise.resolve(this.track);
    }
    getFormat() {
      return Promise.resolve(this.track?.format);
    }
    dispose() {
      fixture.disposed += 1;
    }
  },
  EncodedPacketSink: class {
    constructor(readonly track: InstanceType<typeof fixture.Track>) {}
    async *packets() {
      try {
        for (const packet of this.track.packets) {
          this.track.reads += 1;
          this.track.onRead();
          yield await Promise.resolve(packet);
        }
      } finally {
        this.track.closed = true;
      }
    }
  },
}));

function packet(timestamp: number, duration: number, index: number): Packet {
  return {
    timestamp: timestamp / 30_000,
    duration: duration / 30_000,
    data: new Uint8Array([index + 1]),
    byteLength: 1,
    type: index === 0 ? "key" : "delta",
    sequenceNumber: index,
    sideData: {},
  };
}
function setup(times = [0, 1_000, 2_000], durations = [1_000, 1_000, 1_000]) {
  const before = new fixture.Track();
  const after = new fixture.Track();
  before.packets = times.map((time, i) => packet(time, durations[i] ?? 1_000, i));
  after.packets = before.packets.map((p) => ({ ...p, data: p.data.slice(), sideData: {} }));
  const source = new Blob(["source"]);
  const copy = new Blob(["copy"]);
  fixture.tracks.set(source, before);
  fixture.tracks.set(copy, after);
  return {
    before,
    after,
    source,
    verify: (signal = new AbortController().signal) => verifyVideoCopy(source, copy, signal),
    verifyPlan: (plan: Pick<Timeline, "holds" | "durationMs">) =>
      verifyVideoCopy(source, copy, new AbortController().signal, plan),
  };
}
function change(track: InstanceType<typeof fixture.Track>, index: number, fields: Partial<Packet>) {
  const current = track.packets[index];
  if (!current) throw new Error("missing test packet");
  track.packets[index] = { ...current, ...fields };
}

beforeEach(() => {
  fixture.tracks.clear();
  fixture.listeners.clear();
  fixture.nativeSources.length = 0;
  fixture.disposed = 0;
  let source: Blob;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    if (!(blob instanceof Blob)) throw new Error("The native metadata fixture expects a Blob.");
    source = blob;
    fixture.nativeSources.push(blob);
    return "blob:synthetic-source";
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  // Only the platform boundary is fake. Run the real metadata helper and endpoint comparison.
  vi.stubGlobal("document", {
    createElement: () => ({
      duration: NaN,
      onloadedmetadata: null as (() => void) | null,
      set src(_url: string) {
        queueMicrotask(() => {
          const track = fixture.tracks.get(source);
          const end = Math.max(...(track?.packets.map((p) => p.timestamp + p.duration) ?? []));
          this.duration = track?.nativeEndpoint ?? Math.round(end * 1_000_000) / 1_000_000;
          this.onloadedmetadata?.();
        });
      },
      removeAttribute: () => undefined,
      load: () => undefined,
    }),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("encoded video presentation fidelity", () => {
  it("keeps exact payloads and accepts arbitrary increasing decode sequence numbers", async () => {
    const f = setup();
    f.before.packets.forEach((p, i) => {
      p.sequenceNumber = 751 + i * 40;
    });
    await f.verify();
    expect(f.before.closed && f.after.closed).toBe(true);
    expect(fixture.disposed).toBe(2);
  });

  it.each([900, 1_100, 1, 3_000_000])(
    "normalizes an MP4 interior gap/overlap (%i ticks), not its PTS",
    async (duration) => {
      const f = setup([0, 1_000, 3_001_000], [1_000, duration, 1_000]);
      change(f.after, 1, { duration: 100 });
      await f.verify();
    },
  );

  it("normalizes both a fragment overlap and a gap to unchanged presentation boundaries", async () => {
    const f = setup([0, 1_000, 2_000], [1_100, 900, 1_000]);
    change(f.after, 0, { duration: 1_000 / 30_000 });
    change(f.after, 1, { duration: 1_000 / 30_000 });
    await f.verify();
  });

  it("retains an existing long hold and final presentation duration", async () => {
    const f = setup([0, 3_600_000, 3_601_000], [3_600_000, 1_000, 2_000]);
    await f.verify();
    change(f.after, 0, { duration: 119 });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it("handles cancellation in duration subtraction at long timestamps without accepting one tick", async () => {
    const f = setup([0, 216_000_000, 216_001_001], [216_000_000, 1_001, 1_000]);
    const a = f.after.packets[1];
    const b = f.after.packets[2];
    if (!a || !b) throw new Error("test packets missing");
    a.duration = b.timestamp - a.timestamp;
    expect(a.duration).not.toBe(1_001 / 30_000);
    await f.verify();
    a.timestamp += 1 / 30_000;
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each([0, 1, 2])("rejects a one-tick PTS shift at packet %i", async (index) => {
    const f = setup();
    const current = f.after.packets[index];
    if (!current) throw new Error("test packet missing");
    change(f.after, index, { timestamp: current.timestamp + 1 / 30_000 });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each([
    { data: new Uint8Array([99]) },
    { type: "key" },
    { sequenceNumber: 0 },
    { duration: 999 / 30_000 },
    { timestamp: 1_000.1 / 30_000 },
    { sideData: { alpha: new Uint8Array([9]), alphaByteLength: 1 } },
  ] satisfies Partial<Packet>[])("rejects packet changes %j", async (fields) => {
    const f = setup();
    change(f.after, 1, fields);
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it("rejects reordered payloads even if packet timestamps are left alone", async () => {
    const f = setup();
    change(f.after, 1, { data: new Uint8Array([3]) });
    change(f.after, 2, { data: new Uint8Array([2]) });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each(["final duration", "maximum endpoint", "reported endpoint", "first PTS"])(
    "checks %s separately",
    async (kind) => {
      const f =
        kind === "maximum endpoint" ? setup([0, 1_000, 2_000], [5_000, 1_000, 1_000]) : setup();
      if (kind === "final duration") change(f.after, 2, { duration: 1_001 / 30_000 });
      if (kind === "maximum endpoint") change(f.after, 0, { duration: 1_000 / 30_000 });
      if (kind === "reported endpoint") f.after.endpoint = 3_001 / 30_000;
      if (kind === "first PTS") f.after.first = 1 / 30_000;
      await expect(f.verify()).rejects.toThrow("narration-video-changed");
    },
  );

  it.each([
    "description",
    "codec",
    "dimensions",
    "matrix",
    "width",
    "height",
    "aspect",
    "color",
    "missing config",
    "grid",
    "container",
  ])("rejects changed %s", async (field) => {
    const f = setup();
    const config = f.after.config;
    if (!config) throw new Error("test config missing");
    if (field === "description") config.description = new Uint8Array([1, 2, 4]);
    if (field === "codec") config.codec = "avc1.42001e";
    if (field === "dimensions") config.codedWidth = 640;
    if (field === "matrix") f.after.matrix[0] = -1;
    if (field === "width") f.after.width = 640;
    if (field === "height") f.after.height = 480;
    if (field === "aspect") f.after.aspect = { num: 2, den: 1 };
    if (field === "color") f.after.color.fullRange = true;
    if (field === "missing config") f.after.config = null;
    if (field === "grid") f.after.resolution = 1_000_000;
    if (field === "container") f.after.format = "webm";
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
    expect(fixture.disposed).toBe(2);
  });

  it.each([NaN, Infinity])(
    "rejects nonfinite metadata instead of comparing JSON nulls (%s)",
    async (value) => {
      const f = setup();
      f.before.matrix[0] = f.after.matrix[0] = value;
      await expect(f.verify()).rejects.toThrow("narration-video-changed");
    },
  );

  it.each([
    [0, 1_000, 1_000],
    [0, 2_000, 1_000],
    [1, 1_001, 2_001],
  ])("fails closed on unsupported MP4 PTS %j", async (...times) => {
    const f = setup(times);
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each(["duplicate", "reordered", "nonzero"])(
    "does not allow MP4 normalization with a later %s PTS",
    async (kind) => {
      const f = setup(
        kind === "nonzero" ? [1, 1_001, 2_001] : [0, 1_000, kind === "duplicate" ? 1_000 : 500],
        [900, 1_000, 1_000],
      );
      change(f.after, 0, { duration: 1_000 / 30_000 });
      await expect(f.verify()).rejects.toThrow("narration-video-changed");
    },
  );

  it.each([
    "Unsupported edit list: multiple edits are not currently supported. Only using first edit.",
    "Unsupported edit list entry: media rate must be 1.",
  ])("fails closed when the demuxer reports %s", async (warning) => {
    const f = setup([0, 1_000, 2_000], [900, 1_000, 1_000]);
    f.before.warning = warning;
    change(f.after, 0, { duration: 1_000 / 30_000 });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
    expect(fixture.listeners.size).toBe(0);
  });

  it("rejects a silent rate-1 tail edit even when both SDK endpoints and all packets agree", async () => {
    const f = setup([0, 30_000, 60_000], [30_000, 30_000, 29_127]);
    f.before.nativeEndpoint = 1.5;
    expect(await f.before.computeDuration()).toBe(2.9709);
    expect(await f.after.computeDuration()).toBe(2.9709);
    await expect(f.verify()).rejects.toMatchObject({
      message: "narration-video-changed",
      cause: "native source presentation endpoint differs from packets",
    });
    expect(fixture.nativeSources).toEqual([f.source]);
    expect(f.before.closed && f.after.closed).toBe(true);
    expect(fixture.disposed).toBe(2);
  });

  it.each([-1, 1])("rejects a %i source-clock-tick native endpoint shift", async (delta) => {
    const f = setup();
    f.before.nativeEndpoint = Math.round((0.1 + delta / 30_000) * 1_000_000) / 1_000_000;
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each(["mp4", "webm"])("writes and verifies only the planned holds in %s", async (format) => {
    const f = setup([0, 15_000, 30_000, 45_000], [15_000, 15_000, 15_000, 15_000]);
    f.before.format = f.after.format = format;
    const plan = {
      holds: [
        { atMs: 0, durationMs: 125 },
        { atMs: 750, durationMs: 100 }, // No packet here. The picture from 500 ms is still on screen.
        { atMs: 1000, durationMs: 250 },
        { atMs: 2000, durationMs: 375 },
      ],
      durationMs: 2850,
    };
    async function* originals() {
      const media = await vi.importActual<{ EncodedPacket: typeof EncodedPacket }>("mediabunny");
      for (const p of f.before.packets)
        yield new media.EncodedPacket(p.data, p.type, p.timestamp, p.duration, p.sequenceNumber);
    }
    const presented = heldVideoPackets(
      originals(),
      plan,
      2000,
      30_000,
      format === "mp4",
      new AbortController().signal,
    );
    f.after.packets = [];
    for await (const p of presented) f.after.packets.push(p);
    expect(f.after.packets.map((p) => [p.timestamp, p.duration])).toEqual([
      [0, 0.625],
      [0.625, 0.85],
      [1.475, 0.5],
      [1.975, 0.875],
    ]);
    await f.verifyPlan(plan);
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
    await expect(f.verifyPlan({ ...plan, durationMs: 2851 })).rejects.toThrow(
      "narration-video-changed",
    );
    // Same length and pictures, but one hold before the wrong action.
    const wrong = plan.holds
      .map((h) => ({ ...h, atMs: h.atMs === 750 ? 1250 : h.atMs }))
      .sort((a, b) => a.atMs - b.atMs);
    await expect(f.verifyPlan({ ...plan, holds: wrong })).rejects.toThrow(
      "narration-video-changed",
    );
    change(f.after, 1, { duration: 0.85 - 1 / 30_000 });
    await expect(f.verifyPlan(plan)).rejects.toThrow("narration-video-changed");
  });

  it("holds the actual final WebM frame even when its source BlockDuration is missing", async () => {
    const f = setup([0, 15_000, 30_000], [15_000, 15_000, 0]);
    f.before.format = f.after.format = "webm";
    const plan = { holds: [{ atMs: 1000, durationMs: 750 }], durationMs: 1750 };
    change(f.after, 2, { duration: 0.75 });
    await f.verifyPlan(plan);
    // Extending its predecessor instead gives the same endpoint but hides the final state.
    change(f.after, 1, { duration: 1.25 });
    change(f.after, 2, { timestamp: 1.75, duration: 0 });
    await expect(f.verifyPlan(plan)).rejects.toThrow("narration-video-changed");
  });

  it("rounds cumulative samples to video ticks and never moves a frame before its hold", async () => {
    const f = setup([0, 15_000, 30_000, 45_000], [15_000, 15_000, 15_000, 15_000]);
    const sampleMs = 1000 / 48_000;
    const plan = {
      holds: [500 + sampleMs, 1000, 1500].map((atMs) => ({ atMs, durationMs: sampleMs })),
      durationMs: 2000 + 3 * sampleMs,
    };
    // 0.625 ticks per sample. First frame at 500 ms hasn't reached the first hold yet.
    change(f.after, 1, { duration: 15_001 / 30_000 });
    change(f.after, 2, { timestamp: 30_001 / 30_000, duration: 15_001 / 30_000 });
    change(f.after, 3, { timestamp: 45_002 / 30_000 });
    await f.verifyPlan(plan);
    change(f.after, 3, { timestamp: 45_003 / 30_000 });
    await expect(f.verifyPlan(plan)).rejects.toThrow("narration-video-changed");
  });

  it("reads an unspecified interior WebM cluster-tail duration up to the next picture, not EOF", async () => {
    const f = setup([0, 3_600_000, 3_603_000], [0, 3_000, 0]);
    f.before.format = f.after.format = "webm";
    const plan = { holds: [{ atMs: 90_000, durationMs: 500 }], durationMs: 120_600 };
    change(f.after, 0, { duration: 120.5 });
    change(f.after, 1, { timestamp: 120.5 });
    change(f.after, 2, { timestamp: 120.6 });
    await f.verifyPlan(plan);
    change(f.after, 2, { duration: 0.001 });
    await expect(f.verifyPlan(plan)).rejects.toThrow("narration-video-changed");
  });

  it("rejects a held WebM with an ambiguous presentation origin or order", async () => {
    for (const times of [
      [1, 1000, 2000],
      [0, 2000, 1000],
    ]) {
      const f = setup(times);
      f.before.format = f.after.format = "webm";
      change(f.after, 2, { duration: 1000 / 30_000 + 0.1 });
      await expect(
        f.verifyPlan({ holds: [{ atMs: 100, durationMs: 100 }], durationMs: 200 }),
      ).rejects.toThrow("narration-video-changed");
    }
  });

  it.each([1_001, 1_002])(
    "accepts measured microsecond rounding for %i final ticks",
    async (duration) => {
      const f = setup([0, 1_000, 2_000], [1_000, 1_000, duration]);
      const exact = (2_000 + duration) / 30_000;
      f.before.nativeEndpoint = Math.round(exact * 1_000_000) / 1_000_000;
      expect(f.before.nativeEndpoint).not.toBe(exact);
      await f.verify();
    },
  );

  it.each([NaN, Infinity, 0, -1, 0.1000004])(
    "fails closed for unknown or off-grid native endpoint %s",
    async (duration) => {
      const f = setup();
      f.before.nativeEndpoint = duration;
      await expect(f.verify()).rejects.toThrow("narration-video-changed");
    },
  );

  it("does not load native metadata for WebM or use the audio-padded copy endpoint", async () => {
    const f = setup();
    f.before.format = f.after.format = "webm";
    f.before.nativeEndpoint = NaN;
    await f.verify();
    expect(fixture.nativeSources).toEqual([]);
    f.before.format = f.after.format = "mp4";
    f.before.nativeEndpoint = 0.1;
    f.after.nativeEndpoint = 0.164;
    await f.verify();
    expect(fixture.nativeSources).toEqual([f.source]);
  });

  it("does not relax WebM durations to the next PTS", async () => {
    const f = setup([0, 1_000, 2_000], [1_001, 1_000, 1_000]);
    f.before.format = f.after.format = "webm";
    await f.verify();
    change(f.after, 0, { duration: 1_000 / 30_000 });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it("keeps an unspecified WebM final duration strictly zero", async () => {
    const f = setup([0, 1_000, 2_000], [1_000, 1_000, 0]);
    f.before.format = f.after.format = "webm";
    await f.verify();
    change(f.after, 2, { duration: 1 / 30_000 });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each(["empty", "missing", "extra", "no track"])("rejects %s packets", async (kind) => {
    const f = setup(kind === "empty" ? [] : undefined);
    if (kind === "missing") f.after.packets.pop();
    if (kind === "extra") f.after.packets.push(packet(3_000, 1_000, 3));
    if (kind === "no track")
      fixture.tracks.forEach((value, key) => {
        if (value === f.after) fixture.tracks.set(key, null);
      });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each([
    { timestamp: NaN },
    { timestamp: Infinity },
    { timestamp: -1 },
    { duration: NaN },
    { duration: Infinity },
    { duration: 0 },
    { duration: -1 },
    { timestamp: Number.MAX_SAFE_INTEGER },
    { duration: Number.MAX_SAFE_INTEGER },
    { sequenceNumber: -1 },
    { sequenceNumber: 0.5 },
    { data: new Uint8Array() },
    { byteLength: 2 },
  ] satisfies Partial<Packet>[])("rejects invalid samples %j", async (fields) => {
    const f = setup();
    change(f.before, 1, fields);
    change(f.after, 1, fields);
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it.each([0, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid resolution %s",
    async (resolution) => {
      const f = setup();
      f.before.resolution = f.after.resolution = resolution;
      await expect(f.verify()).rejects.toThrow("narration-video-changed");
    },
  );

  it("fails when floating point precision can no longer distinguish a tick", async () => {
    const f = setup([0, 2 ** 50, 2 ** 50 + 1_000], [2 ** 50, 1_000, 1_000]);
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
  });

  it("stops at the first mismatch without reading the whole video", async () => {
    const f = setup();
    change(f.after, 0, { data: new Uint8Array([99]) });
    await expect(f.verify()).rejects.toThrow("narration-video-changed");
    expect(f.before.reads).toBe(1);
    expect(f.before.closed && f.after.closed).toBe(true);
  });

  it("checks cancellation before work and after awaited packet reads", async () => {
    const f = setup();
    const controller = new AbortController();
    controller.abort();
    await expect(f.verify(controller.signal)).rejects.toThrow();
    expect(f.before.reads).toBe(0);
    const during = new AbortController();
    f.before.onRead = () => {
      during.abort();
    };
    await expect(f.verify(during.signal)).rejects.toThrow();
    expect(f.before.closed && f.after.closed).toBe(true);
    expect(f.before.reads).toBe(1);
  });
});
