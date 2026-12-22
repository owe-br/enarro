// Native checks on bounded, synthetic fixtures only. Never drive a real account or replay actions.
import * as media from "mediabunny";
import { nativeMediaDuration } from "../apps/extension/src/modules/narration/native-presentation.ts";

interface Manifest {
  timeResolution: number;
  videoEnd: number;
  packets: { timestamp: number; duration: number }[];
}
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Native fidelity failed: ${label}`);
}
function timeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 10_000);
    }),
  ]).finally(() => clearTimeout(timer));
}
async function digest(bytes: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice().buffer))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
async function decoded(blob: Blob) {
  const input = new media.Input({ source: new media.BlobSource(blob), formats: [media.MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    check(track, "decoded track exists");
    const frames = [];
    for await (const sample of new media.VideoSampleSink(track).samples()) {
      try {
        const bytes = new Uint8Array(sample.allocationSize());
        const layout = await sample.copyTo(bytes);
        frames.push({
          timestamp: sample.timestamp,
          format: sample.format,
          width: sample.codedWidth,
          height: sample.codedHeight,
          layout,
          hash: await digest(bytes),
        });
      } finally {
        sample.close();
      }
    }
    return frames;
  } finally {
    input.dispose();
  }
}

export async function seeks(blob: Blob, times: number[], samplePixel = false) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const pixel = samplePixel ? canvas.getContext("2d", { willReadFrequently: true }) : null;
  if (samplePixel) check(pixel, "native seek canvas available");
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.width = 320;
  video.height = 240;
  document.body.append(video);
  const url = URL.createObjectURL(blob);
  let callback = 0;
  try {
    const loaded = new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("native video load failed"));
    });
    video.src = url;
    await timeout(loaded, "native load timed out");
    const rows = [];
    for (const at of times) {
      // Approach each point from the opposite end, not just a forward decoding path.
      const jumped = new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
      });
      video.currentTime = at < video.duration / 2 ? video.duration - 0.005 : 0.00001;
      await timeout(jumped, "random access jump timed out");
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const seeked = new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
      });
      const presented = new Promise<VideoFrameCallbackMetadata>((resolve) => {
        callback = video.requestVideoFrameCallback((_now, metadata) => resolve(metadata));
      });
      video.currentTime = at;
      const [, metadata] = await timeout(Promise.all([seeked, presented]), `seek ${at} timed out`);
      pixel?.drawImage(video, 0, 0, 1, 1);
      rows.push({
        requested: at,
        mediaTime: metadata.mediaTime,
        currentTime: video.currentTime,
        rgb: pixel ? Array.from(pixel.getImageData(0, 0, 1, 1).data.slice(0, 3)) : undefined,
      });
    }
    return { duration: video.duration, rows };
  } finally {
    video.cancelVideoFrameCallback(callback);
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  }
}

export async function probeNativeFidelity(
  source: Blob,
  copy: Blob,
  before: Manifest,
  after: Manifest,
) {
  const beforeFrames = await decoded(source);
  const afterFrames = await decoded(copy);
  check(beforeFrames.length === before.packets.length, "every source packet decoded");
  check(
    JSON.stringify(beforeFrames) === JSON.stringify(afterFrames),
    "decoded bytes, PTS and layout unchanged",
  );
  const midpoints = before.packets.map(
    (packet, index) =>
      (packet.timestamp + (before.packets[index + 1]?.timestamp ?? before.videoEnd)) / 2,
  );
  const dense = new Set<number>();
  before.packets.forEach((packet, index) => {
    const other = after.packets[index];
    const next = before.packets[index + 1];
    check(other, "copied packet exists");
    if (!next || packet.duration === other.duration) return;
    const end = Math.round((packet.timestamp + packet.duration) * before.timeResolution);
    const start = Math.round(next.timestamp * before.timeResolution);
    check(Math.abs(end - start) < 10_000, "bounded native fixture seek count");
    for (let tick = Math.min(end, start) - 3; tick <= Math.max(end, start) + 3; tick++)
      dense.add(tick / before.timeResolution);
    dense.add((end + start) / (2 * before.timeResolution));
  });
  const times = [...midpoints, ...[...dense].sort((a, b) => a - b), before.videoEnd - 0.00001];
  const beforeSeeks = await seeks(source, times);
  const afterSeeks = await seeks(copy, times);
  beforeSeeks.rows.forEach((row, index) => {
    check(row.mediaTime === afterSeeks.rows[index]?.mediaTime, `seek ${index} frame PTS`);
    const expected = before.packets.findLast((packet) => packet.timestamp <= row.requested);
    // Native callbacks expose microseconds, not the source's 30 kHz rational clock.
    check(
      expected && Math.abs(row.mediaTime - expected.timestamp) < 0.000001,
      `seek ${index} expected frame`,
    );
  });
  return {
    decodedFrames: beforeFrames.length,
    beforeFrames,
    afterFrames,
    seekPoints: times.length,
    beforeSeeks,
    afterSeeks,
  };
}

/** Own synthetic fixture: 89 repeated native key frames, with three exact fragment gaps/overlaps.
 * The 36/28/46 tick boundaries exercise the same 221 random seeks as the saved recorder fixture.
 */
export async function fragmentBoundaryFixture(source: Blob): Promise<Blob> {
  const input = new media.Input({ source: new media.BlobSource(source), formats: [media.MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    const decoderConfig = await track?.getDecoderConfig();
    check(track && codec && decoderConfig, "boundary fixture source");
    const key = await new media.EncodedPacketSink(track).getFirstKeyPacket();
    check(key, "boundary fixture key frame");
    const target = new media.BufferTarget();
    const output = new media.Output({
      format: new media.Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: 0 }),
      target,
    });
    const packets = new media.EncodedVideoPacketSource(codec);
    output.addVideoTrack(packets, { decoderConfig, frameRate: 30_000 });
    await output.start();
    for (let index = 0; index < 89; index++) {
      const duration = index === 19 ? 1_036 : index === 39 ? 972 : index === 78 ? 1_046 : 1_000;
      await packets.add(
        key.clone({ timestamp: (index * 1_000) / 30_000, duration: duration / 30_000 }),
        { decoderConfig },
      );
    }
    packets.close();
    await output.finalize();
    check(target.buffer, "boundary fixture bytes");
    return new Blob([target.buffer], { type: "video/mp4" });
  } finally {
    input.dispose();
  }
}

/** Test-only rate-1 tail edit in the SDK's known trailing-moov/version-0 layout.
 * Keep encoded bytes, chunk offsets and an existing AAC priming media_time unchanged.
 * This is not a production box parser.
 */
function tailEdit(buffer: ArrayBuffer, movieOffset: number, resolution: number, endpoint: number) {
  const end = Math.round(endpoint * resolution);
  check(end > 0 && end < 2 ** 32 && end / resolution === endpoint, "exact edit fixture clock");
  const data = new Uint8Array(buffer.slice(0));
  const view = new DataView(data.buffer);
  const movieEnd = movieOffset + view.getUint32(movieOffset);
  check(movieEnd === data.length, "movie follows all media bytes");
  function child(start: number, stop: number, type: string): number | null {
    for (let at = start; at < stop;) {
      const size = view.getUint32(at);
      check(size >= 8 && at + size <= stop, "known 32-bit fixture box");
      if (new TextDecoder().decode(data.subarray(at + 4, at + 8)) === type) return at;
      at += size;
    }
    return null;
  }
  const movieHeader = child(movieOffset + 8, movieEnd, "mvhd");
  const trackBox = child(movieOffset + 8, movieEnd, "trak");
  check(movieHeader !== null && trackBox !== null, "fixture movie and track headers");
  const trackEnd = trackBox + view.getUint32(trackBox);
  const trackHeader = child(trackBox + 8, trackEnd, "tkhd");
  check(trackHeader !== null, "fixture track header");
  check(data[movieHeader + 8] === 0 && data[trackHeader + 8] === 0, "version-0 fixture headers");
  view.setUint32(movieHeader + 20, resolution);
  view.setUint32(movieHeader + 24, end);
  view.setUint32(trackHeader + 28, end);
  const existing = child(trackBox + 8, trackEnd, "edts");
  if (existing !== null) {
    const list = child(existing + 8, existing + view.getUint32(existing), "elst");
    check(
      list !== null &&
        view.getUint32(list) === 28 &&
        view.getUint32(list + 8) === 0 &&
        view.getUint32(list + 12) === 1 &&
        view.getUint32(list + 24) === 65_536,
      "one existing version-0 rate-1 edit",
    );
    const mediaTime = view.getInt32(list + 20);
    check(mediaTime >= 0, "nonnegative fixture priming");
    view.setUint32(list + 16, end);
    return { blob: new Blob([data]), mediaTime };
  }
  const edit = new Uint8Array(36);
  const editView = new DataView(edit.buffer);
  editView.setUint32(0, 36);
  edit.set(new TextEncoder().encode("edts"), 4);
  editView.setUint32(8, 28);
  edit.set(new TextEncoder().encode("elst"), 12);
  editView.setUint32(20, 1); // One edit, version 0, flags 0.
  editView.setUint32(24, end); // Segment duration in the movie clock.
  editView.setUint32(32, 65_536); // Media time 0, rate 1.
  view.setUint32(movieOffset, view.getUint32(movieOffset) + edit.length);
  view.setUint32(trackBox, view.getUint32(trackBox) + edit.length);
  return { blob: new Blob([data.slice(0, trackEnd), edit, data.slice(trackEnd)]), mediaTime: 0 };
}

/** Flatten fresh native video first, leaving its media offsets fixed. */
export async function tailTrimFixture(source: Blob, endpoint = 1.5): Promise<Blob> {
  const input = new media.Input({ source: new media.BlobSource(source), formats: [media.MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    const decoderConfig = await track?.getDecoderConfig();
    check(track && codec && decoderConfig, "edit fixture source");
    const resolution = await track.getTimeResolution();
    const target = new media.BufferTarget();
    let movieOffset = -1;
    const output = new media.Output({
      format: new media.Mp4OutputFormat({
        fastStart: false,
        onMoov: (_bytes, position) => {
          movieOffset = position;
        },
      }),
      target,
    });
    const packets = new media.EncodedVideoPacketSource(codec);
    output.addVideoTrack(packets, { decoderConfig, frameRate: resolution });
    await output.start();
    for await (const packet of new media.EncodedPacketSink(track).packets())
      await packets.add(packet, { decoderConfig });
    packets.close();
    await output.finalize();
    check(target.buffer && movieOffset >= 0, "edit fixture trailing movie");
    const { blob } = tailEdit(target.buffer, movieOffset, resolution, endpoint);
    return blob.slice(0, blob.size, "video/mp4");
  } finally {
    input.dispose();
  }
}

/** One second of native AAC, with a distinct 880 Hz tone only after the half-second edit. */
export async function audioTailTrimFixture(rate = 48_000) {
  const target = new media.BufferTarget();
  let movieOffset = -1;
  const output = new media.Output({
    format: new media.Mp4OutputFormat({
      fastStart: false,
      onMoov: (_bytes, position) => {
        movieOffset = position;
      },
    }),
    target,
  });
  const audio = new media.AudioSampleSource({ codec: "aac", quality: new media.Quality("high") });
  output.addAudioTrack(audio);
  await output.start();
  const sample = new media.AudioSample({
    data: Float32Array.from(
      { length: rate },
      (_, frame) => Math.sin((2 * Math.PI * (frame < rate / 2 ? 440 : 880) * frame) / rate) * 0.4,
    ),
    format: "f32",
    numberOfChannels: 1,
    sampleRate: rate,
    timestamp: 0,
  });
  try {
    await audio.add(sample);
  } finally {
    sample.close();
  }
  audio.close();
  await output.finalize();
  check(target.buffer && movieOffset >= 0, "AAC fixture trailing movie");
  const { blob, mediaTime } = tailEdit(target.buffer, movieOffset, rate, 0.5);
  return {
    source: new Blob([target.buffer], { type: "audio/mp4" }),
    trimmed: blob.slice(0, blob.size, "audio/mp4"),
    mediaTime,
  };
}

/** Measure actual Chrome metadata precision, including both rounding directions and 1 us steps. */
export async function probeNativeDurationPrecision(source: Blob) {
  const input = new media.Input({ source: new media.BlobSource(source), formats: [media.MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    const decoderConfig = await track?.getDecoderConfig();
    check(track && codec && decoderConfig, "precision fixture source");
    const key = await new media.EncodedPacketSink(track).getFirstKeyPacket();
    check(key, "precision fixture key frame");
    const rows = [];
    for (const resolution of [30_000, 90_000, 1_000_000]) {
      for (const extra of [1, 2, 1_001]) {
        const target = new media.BufferTarget();
        const output = new media.Output({ format: new media.Mp4OutputFormat(), target });
        const packets = new media.EncodedVideoPacketSource(codec);
        output.addVideoTrack(packets, { decoderConfig, frameRate: resolution });
        await output.start();
        const endpoint = (resolution + extra) / resolution;
        await packets.add(key.clone({ timestamp: 0, duration: endpoint }), { decoderConfig });
        packets.close();
        await output.finalize();
        check(target.buffer, "precision fixture bytes");
        const native = await nativeMediaDuration(
          new Blob([target.buffer]),
          AbortSignal.timeout(10_000),
        );
        check(
          native === Math.round(endpoint * 1_000_000) / 1_000_000,
          "nearest-microsecond duration",
        );
        rows.push({ resolution, ticks: resolution + extra, endpoint, native });
      }
    }
    return rows;
  } finally {
    input.dispose();
  }
}
