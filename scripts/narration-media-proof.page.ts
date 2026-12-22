// Controlled, synthetic Chrome media proof. No model, TTS, website session or live account.
import {
  audioTailTrimFixture,
  fragmentBoundaryFixture,
  probeNativeDurationPrecision,
  probeNativeFidelity,
  seeks,
  tailTrimFixture,
} from "./narration-fidelity-probe.ts";
import { nativeMediaDuration } from "../apps/extension/src/modules/narration/native-presentation.ts";
import * as media from "mediabunny";
import { z } from "zod";
import { readProject, saveProject } from "../apps/extension/src/modules/narration/store.ts";
import {
  NARRATION_MAX_IMPORT_BYTES,
  type NarrationLine,
  type NarrationProject,
} from "../apps/extension/src/shared/narration.ts";
import {
  clipDurationMs,
  decodeClip,
  exportNarratedVideo,
  MAX_AUDIO_PADDING_MS,
  measureVideo,
  writeNarratedVideo,
} from "../apps/extension/src/modules/narration/export.ts";
import {
  createExportFile,
  exportName,
  latestExportFile,
  readExportFile,
} from "../apps/extension/src/modules/narration/files.ts";
import {
  appendChunk,
  createRecording,
  deleteRecording,
  finishRecording,
  getRecording,
  recordingBlob,
} from "../apps/extension/src/modules/recording/store.ts";
import {
  narrationCaptions,
  presentationTimeline,
} from "../apps/extension/src/modules/narration/project.ts";
import { subtitles } from "./narration-subtitles.ts";

function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Proof failed: ${label}`);
}
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function record(mimeType: string, withAudio = false, ms = 3_000): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  const context = canvas.getContext("2d");
  check(context, "canvas available");
  let frame = 0;
  const draw = setInterval(() => {
    frame += 1;
    context.fillStyle = `hsl(${(frame * 9) % 360} 70% 50%)`;
    context.fillRect(0, 0, 320, 240);
    context.fillStyle = "#fff";
    context.font = "48px sans-serif";
    context.fillText(String(frame), 40, 140);
  }, 33);
  const stream = canvas.captureStream(30);
  let audio: AudioContext | null = null;
  try {
    if (withAudio) {
      audio = new AudioContext();
      const oscillator = audio.createOscillator();
      const destination = audio.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      for (const track of destination.stream.getAudioTracks()) stream.addTrack(track);
    }
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.start(250);
    await wait(ms);
    recorder.stop();
    await stopped;
    return new Blob(chunks, { type: recorder.mimeType });
  } finally {
    clearInterval(draw);
    stream.getTracks().forEach((track) => track.stop());
    await audio?.close();
  }
}

/** 24 kHz, 16-bit PCM. Two channels test mono mixing, not a service or a model. */
function toneWav(seconds: number, frequency: number, channels = 1, finalTone = frequency): Blob {
  const rate = 24_000;
  const frames = Math.round(seconds * rate);
  const view = new DataView(new ArrayBuffer(44 + frames * channels * 2));
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(at + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + frames * channels * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, frames * channels * 2, true);
  for (let frame = 0; frame < frames; frame += 1) {
    const hz = frame < frames - rate / 10 ? frequency : finalTone;
    for (let channel = 0; channel < channels; channel += 1)
      view.setInt16(
        44 + (frame * channels + channel) * 2,
        Math.round(Math.sin((2 * Math.PI * hz * frame) / rate) * 0.5 * 32_767),
        true,
      );
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

function byteView(value: AllowSharedBufferSource): Uint8Array {
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
}
async function hash(data: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice().buffer))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function videoManifest(blob: Blob) {
  const input = new media.Input({ source: new media.BlobSource(blob), formats: media.ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    check(track, "video track exists");
    const packets: { timestamp: number; duration: number; type: string; hash: string }[] = [];
    for await (const packet of new media.EncodedPacketSink(track).packets())
      packets.push({
        timestamp: packet.timestamp,
        duration: packet.duration,
        type: packet.type,
        hash: await hash(packet.data),
      });
    const config = await track.getDecoderConfig();
    return {
      mp4: (await input.getFormat()) === media.MP4,
      timeResolution: await track.getTimeResolution(),
      firstTimestamp: await track.getFirstTimestamp(),
      videoEnd: await track.computeDuration(),
      metadata: {
        codec: await track.getCodec(),
        config: config && {
          ...config,
          description: config.description ? Array.from(byteView(config.description)) : null,
        },
        matrix: await track.getTransformationMatrix(),
        rotation: await track.getRotation(),
        flip: await track.getFlip(),
        width: await track.getDisplayWidth(),
        height: await track.getDisplayHeight(),
        aspect: await track.getPixelAspectRatio(),
        color: await track.getColorSpace(),
      },
      packets,
    };
  } finally {
    input.dispose();
  }
}

async function unchanged(source: Blob, copy: Blob) {
  const before = await videoManifest(source);
  const after = await videoManifest(copy);
  check(
    JSON.stringify(before.metadata) === JSON.stringify(after.metadata),
    "decoder configuration, description, display geometry, transform and color unchanged",
  );
  check(
    before.packets.length > 0 && before.packets.length === after.packets.length,
    "video packet count unchanged",
  );
  check(before.timeResolution === after.timeResolution, "same source clock grid");
  const tick = (seconds: number) => Math.round(seconds * before.timeResolution);
  let maxTimestampDelta = 0;
  let maxDurationDelta = 0;
  const durationChanges: { index: number; before: number; after: number; deltaMs: number }[] = [];
  const mp4 = before.mp4;
  before.packets.forEach((packet, index) => {
    const result = after.packets[index];
    check(result, `packet ${index} exists`);
    check(
      packet.hash === result.hash && packet.type === result.type,
      `packet ${index} payload and decode order/key flag unchanged`,
    );
    check(tick(packet.timestamp) === tick(result.timestamp), `packet ${index} exact PTS ticks`);
    const next = before.packets[index + 1];
    const sameDuration = tick(packet.duration) === tick(result.duration);
    check(
      sameDuration ||
        (mp4 && next && tick(result.duration) === tick(next.timestamp) - tick(packet.timestamp)),
      `packet ${index} strict duration or next unchanged MP4 PTS`,
    );
    if (!sameDuration)
      durationChanges.push({
        index,
        before: packet.duration,
        after: result.duration,
        deltaMs: (result.duration - packet.duration) * 1000,
      });
    maxTimestampDelta = Math.max(maxTimestampDelta, Math.abs(packet.timestamp - result.timestamp));
    maxDurationDelta = Math.max(maxDurationDelta, Math.abs(packet.duration - result.duration));
  });
  const maxEnd = (packets: typeof before.packets) =>
    Math.max(...packets.map((packet) => tick(packet.timestamp) + tick(packet.duration)));
  check(
    tick(before.firstTimestamp) === tick(after.firstTimestamp) &&
      tick(before.videoEnd) === tick(after.videoEnd) &&
      maxEnd(before.packets) === maxEnd(after.packets),
    "first PTS, final presentation duration and maximum endpoint unchanged",
  );
  return {
    before,
    after,
    maxTimestampDelta,
    maxDurationDelta,
    durationChanges,
    packetsIdentical: JSON.stringify(before.packets) === JSON.stringify(after.packets),
  };
}

async function audioFacts(blob: Blob) {
  const input = new media.Input({ source: new media.BlobSource(blob), formats: media.ALL_FORMATS });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    return {
      codec: await track.getCodec(),
      language: await track.getLanguageCode(),
      channels: await track.getNumberOfChannels(),
      durationMs: (await track.computeDuration()) * 1000,
    };
  } finally {
    input.dispose();
  }
}

async function audioOnsets(blob: Blob, videoEndMs: number) {
  const context = new OfflineAudioContext(1, 1, 48_000);
  const buffer = await context.decodeAudioData(await blob.arrayBuffer());
  const data = buffer.getChannelData(0);
  const onsets: number[] = [];
  let loud = false;
  for (let start = 0; start + 480 <= data.length; start += 480) {
    let energy = 0;
    for (let i = start; i < start + 480; i += 1) energy += (data[i] ?? 0) ** 2;
    const next = Math.sqrt(energy / 480) > 0.05;
    if (next && !loud) onsets.push(start / buffer.sampleRate);
    loud = next;
  }
  let maxAfterVideoEnd = 0;
  for (let frame = Math.ceil((videoEndMs / 1000) * buffer.sampleRate); frame < data.length; frame++)
    maxAfterVideoEnd = Math.max(maxAfterVideoEnd, Math.abs(data[frame] ?? 0));
  check(maxAfterVideoEnd < 0.0001, "encoder tail after video is silent");
  return { onsets, maxAfterVideoEnd };
}

async function plays(blob: Blob, captions: string | null, language: string) {
  const video = document.createElement("video");
  video.muted = true;
  video.src = URL.createObjectURL(blob);
  document.body.append(video);
  let sidecarUrl: string | null = null;
  try {
    await video.play();
    const nativeTracks = [...video.textTracks].map((track) => ({
      kind: track.kind,
      language: track.language,
      label: track.label,
    }));
    const sidecar: { startMs: number; endMs: number; text: string }[] = [];
    if (captions !== null) {
      const track = document.createElement("track");
      track.kind = "subtitles";
      track.srclang = language;
      sidecarUrl = URL.createObjectURL(new Blob([captions], { type: "text/vtt" }));
      track.src = sidecarUrl;
      const loaded = new Promise<void>((resolve, reject) => {
        track.onload = () => resolve();
        track.onerror = () => reject(new Error("sidecar did not load"));
      });
      video.append(track);
      track.track.mode = "hidden";
      await Promise.race([
        loaded,
        wait(5_000).then(() => {
          throw new Error("sidecar timed out");
        }),
      ]);
      for (const cue of track.track.cues ?? []) {
        check(cue instanceof VTTCue, "native sidecar cue");
        sidecar.push({ startMs: cue.startTime * 1000, endMs: cue.endTime * 1000, text: cue.text });
      }
    }
    const ended = await Promise.race([
      new Promise<boolean>((resolve) => {
        video.onended = () => resolve(true);
      }),
      wait(15_000).then(() => false),
    ]);
    check(ended && !video.error, "native Chrome plays to the end");
    return { ended, endedAt: video.currentTime, nativeTracks, sidecar };
  } finally {
    video.pause();
    URL.revokeObjectURL(video.src);
    if (sidecarUrl) URL.revokeObjectURL(sidecarUrl);
    video.remove();
  }
}

function line(
  startMs: number | null,
  text: string,
  blob: Blob | null,
  durationMs = 0,
  captionMs: number | null = null,
): NarrationLine {
  return {
    id: crypto.randomUUID(),
    text,
    startMs,
    captionMs,
    audio: blob
      ? {
          id: crypto.randomUUID(),
          origin: "generated",
          durationMs,
          bytes: blob.size,
          spokenText: text,
        }
      : null,
    journalId: null,
  };
}
function project(lines: NarrationLine[]): NarrationProject {
  return {
    recordingId: crypto.randomUUID(),
    revision: 0,
    language: "pt-BR",
    voice: "Kore",
    captions: true,
    lines,
    updatedAt: 0,
  };
}
async function base64(blob: Blob): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      check(typeof reader.result === "string", "base64 file result");
      resolve(reader.result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(",") + 1);
}
async function rejection(operation: () => Promise<unknown>, expected: string) {
  let error = "none";
  try {
    await operation();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  check(error === expected, `expected ${expected}, got ${error}`);
  return error;
}

/** Changes only metadata in a synthetic source to exercise non-square pixels, rotation, flip and color. */
async function metadataFixture(source: Blob, mp4: boolean): Promise<File> {
  const input = new media.Input({
    source: new media.BlobSource(source),
    formats: media.ALL_FORMATS,
  });
  const name = exportName(crypto.randomUUID(), 0, mp4 ? "mp4" : "webm");
  const file = await createExportFile(name);
  try {
    const track = await input.getPrimaryVideoTrack();
    const config = await track?.getDecoderConfig();
    const codec = await track?.getCodec();
    check(track && config && codec, "metadata fixture source");
    const output = new media.Output({
      format: mp4 ? new media.Mp4OutputFormat() : new media.WebMOutputFormat(),
      target: new media.StreamTarget(
        new WritableStream<media.StreamTargetChunk>({
          write: (chunk) =>
            file.write({ type: "write", data: chunk.data, position: chunk.position }),
          close: () => file.close(),
        }),
      ),
    });
    const packets = new media.EncodedVideoPacketSource(codec);
    const decoderConfig = {
      ...config,
      displayAspectWidth: 640,
      displayAspectHeight: 240,
      colorSpace: {
        primaries: "bt709",
        transfer: "bt709",
        matrix: "bt709",
        fullRange: false,
      } satisfies VideoColorSpaceInit,
    };
    output.addVideoTrack(packets, {
      decoderConfig,
      rotation: 90,
      flip: true,
      ...(mp4 ? { frameRate: await track.getTimeResolution() } : {}),
    });
    await output.start();
    for await (const packet of new media.EncodedPacketSink(track).packets())
      await packets.add(packet, { decoderConfig });
    packets.close();
    await output.finalize();
    return (await readExportFile(name)).file;
  } finally {
    input.dispose();
  }
}

/** Native playback and the real import decoder, not only the SDK's container duration. */
async function audioEditRegression() {
  const fixture = await audioTailTrimFixture();
  const results = [];
  for (const [name, blob] of [
    ["ordinary", fixture.source],
    ["tail-edit", fixture.trimmed],
  ] as const) {
    const nativeVideoEndpoint = await nativeMediaDuration(blob, AbortSignal.timeout(10_000));
    const audio = document.createElement("audio");
    audio.muted = true;
    const url = URL.createObjectURL(blob);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nativeAudioEndpoint = 0;
    let endedAt = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        audio.onloadedmetadata = () => {
          nativeAudioEndpoint = audio.duration;
        };
        audio.onended = () => {
          endedAt = audio.currentTime;
          resolve();
        };
        audio.onerror = () => reject(new Error("synthetic native AAC playback failed"));
        timer = setTimeout(() => reject(new Error("synthetic AAC playback deadline")), 10_000);
        audio.src = url;
        void audio.play().catch(reject);
      });
    } finally {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
    }
    const input = new media.Input({ source: new media.BlobSource(blob), formats: [media.MP4] });
    try {
      const track = await input.getPrimaryAudioTrack();
      check(track, "audio edit fixture track");
      const packetEndpoint = await track.computeDuration();
      let decodedEndpoint = 0;
      let tailEnergy = 0;
      let tailFrames = 0;
      for await (const sample of new media.AudioSampleSink(track).samples()) {
        try {
          decodedEndpoint = Math.max(decodedEndpoint, sample.timestamp + sample.duration);
          const plane = new Float32Array(sample.numberOfFrames);
          sample.copyTo(plane, { planeIndex: 0, format: "f32-planar" });
          for (let frame = 0; frame < plane.length; frame++) {
            const at = sample.timestamp + frame / sample.sampleRate;
            if (at >= 0.6 && at < 0.9) {
              tailEnergy += (plane[frame] ?? 0) ** 2;
              tailFrames++;
            }
          }
        } finally {
          sample.close();
        }
      }
      const decodedTailRms = Math.sqrt(tailEnergy / tailFrames);
      let pcm: Float32Array | null = null;
      let error: string | null = null;
      if (name === "tail-edit") {
        check(
          nativeAudioEndpoint === 0.5 && endedAt === 0.5 && nativeVideoEndpoint === 0.5,
          "Chrome honors the half-second audio edit",
        );
        check(
          packetEndpoint > 1 && decodedTailRms > 0.1,
          "SDK still decodes audible content after the native endpoint",
        );
        error = await rejection(() => clipDurationMs(blob), "narration-audio-unreadable");
        await rejection(() => decodeClip(blob), "narration-audio-unreadable");
      } else {
        pcm = await decodeClip(blob);
        check(
          pcm.length === Math.ceil(packetEndpoint * 48_000) &&
            pcm.some((value) => Math.abs(value) > 0.1),
          "ordinary M4A remains importable",
        );
      }
      results.push({
        name,
        bytes: blob.size,
        nativeVideoEndpoint,
        nativeAudioEndpoint,
        endedAt,
        packetEndpoint,
        decodedEndpoint,
        decodedTailRms,
        error,
        importedFrames: pcm?.length ?? null,
        importedEndpoint: pcm ? pcm.length / 48_000 : null,
      });
    } finally {
      input.dispose();
    }
  }
  return {
    mediaTime: fixture.mediaTime,
    results,
    sourceBase64: await base64(fixture.source),
    editSourceBase64: await base64(fixture.trimmed),
  };
}

/** Native AAC/Opus decoders return complete frames even when a container trims the last one. */
async function trimmedClip(codec: "aac" | "opus") {
  const target = new media.BufferTarget();
  const output = new media.Output({
    format: codec === "aac" ? new media.Mp4OutputFormat() : new media.WebMOutputFormat(),
    target,
  });
  const audio = new media.AudioSampleSource({ codec, quality: new media.Quality("high") });
  output.addAudioTrack(audio);
  await output.start();
  const sample = new media.AudioSample({
    data: Float32Array.from(
      { length: 48_000 },
      (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.4,
    ),
    format: "f32",
    numberOfChannels: 1,
    sampleRate: 48_000,
    timestamp: 0,
  });
  try {
    await audio.add(sample);
  } finally {
    sample.close();
  }
  audio.close();
  await output.finalize();
  check(target.buffer, "encoded clip bytes");
  const ordinary = new Blob([target.buffer]);
  const ordinaryPcm = await decodeClip(ordinary);
  check(
    ordinaryPcm.some((value) => Math.abs(value) > 0.1),
    "ordinary compressed audio imports",
  );
  const input = new media.Input({
    source: new media.BufferSource(target.buffer),
    formats: media.ALL_FORMATS,
  });
  let trimmed: Blob;
  try {
    const track = await input.getPrimaryAudioTrack();
    const decoderConfig = await track?.getDecoderConfig();
    check(track && decoderConfig, "encoded clip track and config");
    const nextTarget = new media.BufferTarget();
    const next = new media.Output({
      format: codec === "aac" ? new media.Mp4OutputFormat() : new media.WebMOutputFormat(),
      target: nextTarget,
    });
    const packets = new media.EncodedAudioPacketSource(codec);
    next.addAudioTrack(packets, { decoderConfig });
    await next.start();
    let last: media.EncodedPacket | null = null;
    for await (const packet of new media.EncodedPacketSink(track).packets()) {
      if (last) await packets.add(last, { decoderConfig });
      last = packet;
    }
    check(last, "last audio packet exists");
    await packets.add(last.clone({ duration: 0.001 }), { decoderConfig });
    packets.close();
    await next.finalize();
    check(nextTarget.buffer, "trimmed clip bytes");
    trimmed = new Blob([nextTarget.buffer]);
  } finally {
    input.dispose();
  }
  const inspected = new media.Input({
    source: new media.BlobSource(trimmed),
    formats: media.ALL_FORMATS,
  });
  try {
    const track = await inspected.getPrimaryAudioTrack();
    check(track, "trimmed track exists");
    const duration = await track.computeDuration();
    let decodedEnd = 0;
    for await (const decoded of new media.AudioSampleSink(track).samples()) {
      decodedEnd = Math.max(decodedEnd, decoded.timestamp + decoded.duration);
      decoded.close();
    }
    check(decodedEnd > duration + 0.001, "fixture includes decoded tail padding");
    const nativeEndpoint =
      codec === "aac" ? await nativeMediaDuration(trimmed, AbortSignal.timeout(10_000)) : null;
    const pcm = await decodeClip(trimmed).catch((cause: unknown) => {
      throw new Error(
        `Trimmed import failed: ${JSON.stringify({ codec, duration, nativeEndpoint })}`,
        { cause },
      );
    });
    check(
      pcm.length === Math.ceil(duration * 48_000),
      "clip tail trimmed to its validated endpoint",
    );
    check(
      pcm.some((value) => Math.abs(value) > 0.1),
      "trimmed clip retains sound",
    );
    return {
      codec,
      bytes: trimmed.size,
      durationMs: duration * 1000,
      decodedEndMs: decodedEnd * 1000,
      nativeEndpoint,
      ordinaryFrames: ordinaryPcm.length,
      frames: pcm.length,
    };
  } finally {
    inspected.dispose();
  }
}

/** Repeats one synthetic key frame at exact fixture times. Never used on recorded evidence. */
async function retimedFixture(source: Blob, mp4: boolean) {
  const input = new media.Input({
    source: new media.BlobSource(source),
    formats: media.ALL_FORMATS,
  });
  try {
    const track = await input.getPrimaryVideoTrack();
    const codec = await track?.getCodec();
    const decoderConfig = await track?.getDecoderConfig();
    check(track && codec && decoderConfig, "retimed fixture source");
    const packet = await new media.EncodedPacketSink(track).getFirstKeyPacket();
    check(packet, "synthetic key frame exists");
    const target = new media.BufferTarget();
    const output = new media.Output({
      format: mp4 ? new media.Mp4OutputFormat() : new media.WebMOutputFormat(),
      target,
    });
    const packets = new media.EncodedVideoPacketSource(codec);
    output.addVideoTrack(packets, { decoderConfig, ...(mp4 ? { frameRate: 1_000_000 } : {}) });
    await output.start();
    const times = mp4
      ? [{ timestamp: 0, duration: 10.000015 }]
      : [
          { timestamp: 0, duration: 120 },
          { timestamp: 120, duration: 0.1 },
        ];
    for (const time of times) await packets.add(packet.clone(time), { decoderConfig });
    packets.close();
    await output.finalize();
    check(target.buffer, "retimed fixture bytes");
    return new Blob([target.buffer]);
  } finally {
    input.dispose();
  }
}

async function placementRegression(source: Blob, mp4: boolean) {
  const video = await retimedFixture(source, mp4);
  const facts = await measureVideo(video);
  check(
    Math.abs(facts.durationMs - (mp4 ? 10_000.015 : 120_100)) < 0.001,
    "exact regression fixture duration",
  );
  const clip = toneWav(1, 440);
  const speech = line(mp4 ? 9_000.015 : 0, "Teste", clip, await clipDurationMs(clip));
  check(speech.audio, "regression speech exists");
  const draft = { ...project([speech]), captions: false };
  check(
    presentationTimeline(draft, facts.durationMs).issues.length === 0,
    "regression timeline accepts placement",
  );
  const name = exportName(draft.recordingId, 0, mp4 ? "mp4" : "webm");
  let maxQueuedPackets = 0;
  let maxQueuedBytes = 0;
  let queueObservations = 0;
  // Pinned-library test instrumentation. Parse its private queue shape, never cast it or use it in production.
  const Queues = z.object({
    _connectedTrack: z.object({
      output: z.object({
        _muxer: z.object({
          trackDatas: z.array(
            z.object({
              type: z.string(),
              chunkQueue: z.array(z.object({ data: z.instanceof(Uint8Array) })),
            }),
          ),
        }),
      }),
    }),
  });
  const descriptor = Object.getOwnPropertyDescriptors(media.AudioSampleSource.prototype).add;
  const add = descriptor.value;
  check(add, "audio source method available for queue instrumentation");
  if (!mp4)
    media.AudioSampleSource.prototype.add = async function (sample) {
      await add.call(this, sample);
      for (const track of Queues.parse(this)._connectedTrack.output._muxer.trackDatas) {
        if (track.type !== "audio") continue;
        queueObservations += 1;
        maxQueuedPackets = Math.max(maxQueuedPackets, track.chunkQueue.length);
        maxQueuedBytes = Math.max(
          maxQueuedBytes,
          track.chunkQueue.reduce((sum, packet) => sum + packet.data.length, 0),
        );
      }
    };
  try {
    await writeNarratedVideo({
      video,
      project: draft,
      clips: new Map([[speech.audio.id, clip]]),
      file: await createExportFile(name),
      signal: new AbortController().signal,
      onProgress: () => undefined,
    });
  } finally {
    Object.defineProperty(media.AudioSampleSource.prototype, "add", descriptor);
  }
  const { file } = await readExportFile(name);
  const comparison = await unchanged(video, file);
  if (!mp4)
    check(
      queueObservations > 0 && maxQueuedPackets < 100,
      "120-second video gap keeps fewer than two seconds of encoded audio queued",
    );
  return {
    kind: mp4 ? "fractional-video-end" : "120-second-video-gap",
    durationMs: facts.durationMs,
    startMs: speech.startMs,
    maxQueuedPackets,
    maxQueuedBytes,
    queueObservations,
    packetsIdentical: comparison.packetsIdentical,
    outputBytes: file.size,
  };
}

async function stageRecording(source: Blob, draft: NarrationProject, durationMs: number) {
  await createRecording({
    id: draft.recordingId,
    title: "Synthetic media",
    source: "tab",
    status: "recording",
    owner: "offscreen",
    tabId: 1,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    endedAt: null,
    durationMs: 0,
    bytes: 0,
    chunks: 0,
    mimeType: source.type,
    width: 320,
    height: 240,
    error: null,
  });
  await appendChunk(draft.recordingId, source, durationMs);
  await finishRecording(draft.recordingId, { status: "complete", durationMs, error: null });
  await saveProject({ ...draft, lines: [] }, null);
}

async function run(mimeType: string, savedSource?: Blob) {
  const source = savedSource ?? (await record(mimeType));
  const sourceHash = await hash(new Uint8Array(await source.arrayBuffer()));
  const mp4 = mimeType.startsWith("video/mp4");
  const facts = await measureVideo(source);
  const placement =
    mp4 || mimeType.endsWith("=vp8") ? await placementRegression(source, mp4) : null;
  check(
    facts.durationMs > 2_800 && facts.durationMs < 3_300 && !facts.hasAudio,
    "measured synthetic source",
  );
  const a = toneWav(1, 440, 2);
  const b = toneWav(0.6, 660);
  const first = line(400, "Abra a tela de consentimento.", a, await clipDurationMs(a));
  const second = line(1_700, "Clique em Permitir.", b, await clipDurationMs(b));
  const draft = project([
    first,
    second,
    line(2_500, "Pronto <b>\n\n00:00:00.000 --> 00:00:09.000", null, 0, 300),
  ]);
  await stageRecording(source, draft, facts.durationMs);
  check(first.audio && second.audio, "voiced lines");
  const clips = new Map([
    [first.audio.id, a],
    [second.audio.id, b],
  ]);
  const progress: number[] = [];
  const job = {
    video: source,
    project: draft,
    clips,
    signal: new AbortController().signal,
    onProgress: (fraction: number) => {
      progress.push(fraction);
    },
  };
  const exported = await exportNarratedVideo(job);
  const compare = await unchanged(source, exported.file);
  const audio = await audioFacts(exported.file);
  check(
    audio?.codec === (mp4 ? "aac" : "opus") && audio.language === "por" && audio.channels === 1,
    "native audio codec, same language and mono",
  );
  check(
    exported.audioPaddingMs >= 0 && exported.audioPaddingMs <= MAX_AUDIO_PADDING_MS,
    "bounded audio priming and padding",
  );
  const { onsets, maxAfterVideoEnd } = await audioOnsets(exported.file, facts.durationMs);
  check(
    onsets.length === 2 &&
      onsets.every((time, index) => Math.abs(time - ([0.4, 1.7][index] ?? Infinity)) <= 0.02),
    "audio starts at the requested video times",
  );
  const captions = await subtitles(exported.file, mp4);
  const embedded = captions[0];
  check(
    captions.length === 1 &&
      embedded?.codec === (mp4 ? "wvtt" : "S_TEXT/WEBVTT") &&
      embedded.language === "por",
    "embedded subtitle codec and same language",
  );
  const expected = [
    { startMs: 400, endMs: 1400 },
    { startMs: 1700, endMs: 2300 },
    { startMs: 2500, endMs: 2800 },
  ];
  check(
    embedded.cues.length === expected.length &&
      embedded.cues.every(
        (cue, index) =>
          Math.abs(cue.startMs - (expected[index]?.startMs ?? -1)) <= 1 &&
          Math.abs(cue.endMs - (expected[index]?.endMs ?? -1)) <= 1,
      ),
    "embedded cue times",
  );
  check(
    embedded.cues[0]?.text === first.text &&
      embedded.cues[1]?.text === second.text &&
      embedded.cues[2]?.text.includes("&lt;b&gt;") &&
      !embedded.cues[2].text.includes("\n"),
    "embedded cue text and injection escaping",
  );
  const vtt = narrationCaptions(presentationTimeline(draft, facts.durationMs));
  const playback = await plays(exported.file, vtt, draft.language);
  check(playback.sidecar.length === 3, "native sidecar preview works");
  check(
    progress.at(-1) === 1 &&
      progress.every(
        (value, index) => value >= 0 && value <= 1 && value >= (progress[index - 1] ?? 0),
      ),
    "progress completes and does not go backwards",
  );

  const noCaptions = await exportNarratedVideo({
    ...job,
    project: {
      ...draft,
      captions: false,
      revision: 1,
      // These unused captions must not make a narration-only export invalid.
      lines: [...draft.lines, line(null, "Rascunho", null), line(facts.durationMs, "Depois", null)],
    },
  });
  await unchanged(source, noCaptions.file);
  check(
    (await subtitles(noCaptions.file, mp4)).length === 0 &&
      (await audioFacts(noCaptions.file))?.language === "por",
    "optional captions off, audio remains in run language",
  );
  const captionOnly = await exportNarratedVideo({
    ...job,
    project: {
      ...draft,
      lines: [line(400, "Abra a tela de consentimento.", null, 0, 1_000)],
      revision: 2,
    },
  });
  await unchanged(source, captionOnly.file);
  check((await audioFacts(captionOnly.file)) === null, "caption-only has no invented audio");
  check(
    (await subtitles(captionOnly.file, mp4))[0]?.language === "por",
    "caption-only uses run language",
  );
  await plays(captionOnly.file, null, draft.language);

  const alteredSource = await metadataFixture(source, mp4);
  const metadataCopy = await exportNarratedVideo({
    ...job,
    video: alteredSource,
    project: { ...draft, captions: false, revision: 3 },
  });
  const geometry = await unchanged(alteredSource, metadataCopy.file);
  check(
    geometry.before.metadata.rotation === 90 &&
      geometry.before.metadata.flip &&
      geometry.before.metadata.width !== 320,
    "non-default transform fixture exercised",
  );
  const nativeFidelity = savedSource
    ? await probeNativeFidelity(source, exported.file, compare.before, compare.after)
    : null;
  if (savedSource) {
    check(compare.before.packets.length === 89, "89-packet fixture exercised");
    check(nativeFidelity?.seekPoints === 221, "all 221 boundary seeks exercised");
  }
  const previous = await latestExportFile(draft.recordingId);
  check(previous?.name === metadataCopy.name, "latest completed revision found");

  const audioImportRegressions = [];
  if (mp4) {
    const { trimmed } = await audioTailTrimFixture();
    const saved = await readProject(draft.recordingId);
    check(saved, "audio import fixture has a saved project");
    const savedSnapshot = JSON.stringify(saved);
    const previousHash = await hash(new Uint8Array(await previous.file.arrayBuffer()));
    const importedHash = await hash(new Uint8Array(await trimmed.arrayBuffer()));
    let clipCommitReached = false;
    // Same order as local import: decode/validate first, then the existing atomic project/clip commit.
    const error = await rejection(async () => {
      const durationMs = await clipDurationMs(trimmed);
      clipCommitReached = true;
      const imported = line(0, "Synthetic imported audio", trimmed, durationMs);
      check(imported.audio, "imported clip metadata");
      imported.audio = { ...imported.audio, origin: "imported", spokenText: null };
      await saveProject({ ...saved, lines: [imported] }, saved.revision, {
        id: imported.audio.id,
        blob: trimmed,
      });
    }, "narration-audio-unreadable");
    const retained = await latestExportFile(draft.recordingId);
    const retainedHash =
      retained && (await hash(new Uint8Array(await retained.file.arrayBuffer())));
    const originalHash = await hash(
      new Uint8Array(await (await recordingBlob(draft.recordingId)).arrayBuffer()),
    );
    check(!clipCommitReached, "audio edit rejected before local clip commit");
    check(
      JSON.stringify(await readProject(draft.recordingId)) === savedSnapshot,
      "audio edit keeps saved project",
    );
    check(
      retained?.name === previous.name && retainedHash === previousHash,
      "audio edit keeps prior copy",
    );
    check(
      originalHash === sourceHash &&
        (await hash(new Uint8Array(await trimmed.arrayBuffer()))) === importedHash,
      "audio edit keeps original and imported bytes",
    );
    audioImportRegressions.push({
      error,
      clipCommitReached,
      projectUnchanged: true,
      previousHash,
      retainedHash,
      sourceHash,
      originalHash,
      importedHash,
    });
  }

  const nativePrecision = mp4 ? await probeNativeDurationPrecision(source) : null;
  const editRegressions = [];
  let editSource: Blob | null = null;
  if (mp4) {
    const previousHash = await hash(new Uint8Array(await previous.file.arrayBuffer()));
    const sourceEndpoint = Math.round(compare.before.videoEnd * compare.before.timeResolution);
    for (const endpoint of [1.5, (sourceEndpoint - 1) / compare.before.timeResolution]) {
      const trimmed = await tailTrimFixture(source, endpoint);
      editSource ??= trimmed;
      const trimmedHash = await hash(new Uint8Array(await trimmed.arrayBuffer()));
      const packetComparison = await unchanged(source, trimmed);
      const nativeEndpoint = await nativeMediaDuration(trimmed, AbortSignal.timeout(10_000));
      check(
        nativeEndpoint === Math.round(endpoint * 1_000_000) / 1_000_000 &&
          nativeEndpoint !== Math.round(compare.before.videoEnd * 1_000_000) / 1_000_000,
        "real tail edit changes the native endpoint, including a single source tick",
      );
      let readyMarkerWrites = 0;
      const descriptor = Object.getOwnPropertyDescriptors(
        FileSystemFileHandle.prototype,
      ).createWritable;
      const createWritable = descriptor.value;
      check(createWritable, "native marker instrumentation available");
      FileSystemFileHandle.prototype.createWritable = function (options) {
        if (this.name.startsWith(draft.recordingId) && this.name.endsWith(".ready"))
          readyMarkerWrites++;
        return createWritable.call(this, options);
      };
      let error: string;
      try {
        error = await rejection(
          () =>
            exportNarratedVideo({
              ...job,
              video: trimmed,
              project: {
                ...draft,
                revision: 4,
                lines: [line(0, "Synthetic caption", null, 0, 1_000)],
              },
              clips: new Map(),
            }),
          "narration-video-changed",
        );
      } finally {
        Object.defineProperty(FileSystemFileHandle.prototype, "createWritable", descriptor);
      }
      const retained = await latestExportFile(draft.recordingId);
      const retainedHash =
        retained && (await hash(new Uint8Array(await retained.file.arrayBuffer())));
      const originalHash = await hash(
        new Uint8Array(await (await recordingBlob(draft.recordingId)).arrayBuffer()),
      );
      check(readyMarkerWrites === 0, "tail edit publishes no ready marker");
      check(
        retained?.name === previous.name && retainedHash === previousHash,
        "tail edit preserves previous copy",
      );
      check(
        originalHash === sourceHash &&
          (await hash(new Uint8Array(await trimmed.arrayBuffer()))) === trimmedHash,
        "tail edit preserves original and edited input bytes",
      );
      editRegressions.push({
        requestedEndpoint: endpoint,
        nativeEndpoint,
        packetEndpoint: packetComparison.after.videoEnd,
        packets: packetComparison.after.packets.length,
        error,
        readyMarkerWrites,
        previousCopyRetained: true,
        previousHash,
        retainedHash,
        sourceHash,
        originalHash,
        trimmedHash,
      });
    }
  }

  const errors: Record<string, string> = {};
  errors.language = await rejection(
    () => exportNarratedVideo({ ...job, project: { ...draft, language: "en" } }),
    "narration-language-mismatch",
  );
  const bad = async (label: string, lines: NarrationLine[], expectedError: string) => {
    errors[label] = await rejection(
      () => exportNarratedVideo({ ...job, project: { ...draft, revision: 4, lines } }),
      expectedError,
    );
    check(
      (await latestExportFile(draft.recordingId))?.name === previous.name,
      `${label} preserves completed copy`,
    );
  };
  errors.stale = await rejection(
    () =>
      exportNarratedVideo({
        ...job,
        project: { ...draft, lines: [{ ...first, text: "Changed after voice." }] },
      }),
    "narration-stale-audio",
  );
  await bad("outside", [{ ...first, startMs: facts.durationMs + 10 }], "narration-outside-video");
  await bad("unplaced", [{ ...first, startMs: null }], "narration-unplaced");
  await bad(
    "duration",
    [{ ...first, audio: { ...first.audio, durationMs: 500 } }],
    "narration-clip-mismatch",
  );
  await bad(
    "sampleDuration",
    [{ ...first, audio: { ...first.audio, durationMs: first.audio.durationMs - 1000 / 48_000 } }],
    "narration-clip-mismatch",
  );
  const before = new AbortController();
  before.abort();
  errors.cancelBefore = await rejection(
    () => exportNarratedVideo({ ...job, signal: before.signal }),
    "narration-export-cancelled",
  );
  const during = new AbortController();
  errors.cancelDuring = await rejection(
    () => exportNarratedVideo({ ...job, signal: during.signal, onProgress: () => during.abort() }),
    "narration-export-cancelled",
  );
  const native = Object.assign({}, FileSystemFileHandle.prototype);
  for (const stage of ["data", "marker"] as const) {
    FileSystemFileHandle.prototype.createWritable = async function (options) {
      const stream = await native.createWritable.call(this, options);
      if (
        this.name.startsWith(draft.recordingId) &&
        (stage === "data" ? !this.name.endsWith(".ready") : this.name.endsWith(".ready"))
      )
        stream.write = () =>
          Promise.reject(new DOMException("Synthetic quota failure", "QuotaExceededError"));
      return stream;
    };
    try {
      errors[`${stage}Quota`] = await rejection(
        () => exportNarratedVideo({ ...job, project: { ...draft, revision: 4 } }),
        "narration-export-failed",
      );
    } finally {
      FileSystemFileHandle.prototype.createWritable = function (options) {
        return native.createWritable.call(this, options);
      };
    }
    check(
      (await latestExportFile(draft.recordingId))?.name === previous.name,
      "write failure keeps prior completed copy",
    );
  }
  const audioDescriptor = Object.getOwnPropertyDescriptors(media.AudioSampleSource.prototype).add;
  const audioAdd = audioDescriptor.value;
  check(audioAdd, "audio source method available for tail instrumentation");
  media.AudioSampleSource.prototype.add = async function (sample) {
    sample.setTimestamp(sample.timestamp + 0.2);
    await audioAdd.call(this, sample);
  };
  try {
    errors.audioPadding = await rejection(
      () => exportNarratedVideo({ ...job, project: { ...draft, revision: 4 } }),
      "narration-export-failed",
    );
  } finally {
    Object.defineProperty(media.AudioSampleSource.prototype, "add", audioDescriptor);
  }
  check(
    (await latestExportFile(draft.recordingId))?.name === previous.name,
    "excess audio tail preserves completed copy",
  );
  const emptyName = exportName(draft.recordingId, 100, mp4 ? "mp4" : "webm");
  const empty = await createExportFile(emptyName);
  await empty.abort();
  check(
    (await latestExportFile(draft.recordingId))?.name === previous.name,
    "empty aborted export is not ready",
  );
  const withAudio = await record(mimeType, true, 1_200);
  errors.existingAudio = await rejection(
    () => exportNarratedVideo({ ...job, video: withAudio }),
    "narration-source-has-audio",
  );
  errors.mixedImport = await rejection(() => decodeClip(withAudio), "narration-audio-unreadable");
  errors.importBytes = await rejection(
    () => decodeClip(new Blob([new Uint8Array(NARRATION_MAX_IMPORT_BYTES + 1)])),
    "narration-audio-size",
  );
  errors.decodedSize = await rejection(() => decodeClip(toneWav(181, 440)), "narration-audio-size");
  const rawName = exportName(crypto.randomUUID(), 0, mp4 ? "mp4" : "webm");
  const raw = await createExportFile(rawName);
  const cancelled = new AbortController();
  errors.rawCancel = await rejection(
    () =>
      writeNarratedVideo({
        ...job,
        file: raw,
        signal: cancelled.signal,
        onProgress: () => cancelled.abort(),
      }),
    "narration-export-cancelled",
  );
  check((await readExportFile(rawName)).file.size === 0, "cancel leaves no committed media bytes");
  const artifacts = {
    sourceBase64: await base64(source),
    outputBase64: await base64(exported.file),
    metadataSourceBase64: await base64(alteredSource),
    metadataOutputBase64: await base64(metadataCopy.file),
    editSourceBase64: editSource ? await base64(editSource) : null,
  };
  check(
    (await hash(new Uint8Array(await (await recordingBlob(draft.recordingId)).arrayBuffer()))) ===
      sourceHash && (await hash(new Uint8Array(await source.arrayBuffer()))) === sourceHash,
    "stored source and original blob remain byte-for-byte unchanged",
  );
  const lastExport = exportNarratedVideo({ ...job, project: { ...draft, revision: 4 } });
  const deleted = deleteRecording(draft.recordingId);
  const afterDelete = rejection(() => exportNarratedVideo(job), "recording-not-found");
  await Promise.all([lastExport, deleted]);
  errors.afterDelete = await afterDelete;
  check(
    (await getRecording(draft.recordingId)) === undefined,
    "recording deleted after in-flight export",
  );
  check(
    (await latestExportFile(draft.recordingId)) === null,
    "deletion waits for export and removes all generated copies",
  );
  return {
    passed: true,
    recorderMime: source.type,
    facts,
    placement,
    outputMime: exported.mimeType,
    outputBytes: exported.file.size,
    audio,
    audioPaddingMs: exported.audioPaddingMs,
    maxAfterVideoEnd,
    sourceHash,
    nativeFidelity,
    nativePrecision,
    audioImportRegressions,
    editRegressions,
    onsets,
    captions,
    playback,
    compare,
    geometry,
    errors,
    noCaption: true,
    captionOnly: true,
    ...artifacts,
  };
}

// Four half-second pictures. WebM adds a fifth distinct picture at EOF with no duration.
const colors = [
  [224, 32, 32],
  [32, 224, 32],
  [32, 32, 224],
  [224, 224, 32],
  [224, 32, 224],
] as const;

async function timingSource(mp4: boolean) {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 240;
  const context = canvas.getContext("2d");
  check(context, "timing fixture canvas");
  const target = new media.BufferTarget();
  const output = new media.Output({
    format: mp4 ? new media.Mp4OutputFormat() : new media.WebMOutputFormat(),
    target,
  });
  const pictures = new media.CanvasSource(canvas, {
    codec: mp4 ? "avc" : "vp8",
    quality: new media.Quality("high"),
    latencyMode: "realtime",
  });
  output.addVideoTrack(pictures);
  await output.start();
  for (const [i, rgb] of colors.slice(0, mp4 ? 4 : 5).entries()) {
    context.fillStyle = `rgb(${rgb.join(",")})`;
    context.fillRect(0, 0, canvas.width, canvas.height);
    await pictures.add(i * 0.5, i === 4 ? 0 : 0.5);
  }
  pictures.close();
  await output.finalize();
  check(target.buffer, "encoded timing fixture");
  return new Blob([target.buffer], { type: mp4 ? "video/mp4" : "video/webm" });
}

// Read the actual decoded sound in 10 ms windows, not the timestamps in the project.
// Each clip changes pitch for its final 100 ms so losing its last syllable is detectable.
async function readToneSpans(blob: Blob) {
  const rate = 48_000;
  const windowSize = rate / 100;
  const context = new OfflineAudioContext(1, 1, rate);
  const pcm = (await context.decodeAudioData(await blob.arrayBuffer())).getChannelData(0);
  const spans: { hz: number; startMs: number; endMs: number }[] = [];
  for (let start = 0; start + windowSize <= pcm.length; start += windowSize) {
    let loudest = 0.1;
    let tone = 0;
    for (const hz of [400, 800, 1200, 1600]) {
      let sin = 0;
      let cos = 0;
      for (let i = 0; i < windowSize; i++) {
        const phase = (2 * Math.PI * hz * i) / rate;
        const value = pcm[start + i] ?? 0;
        sin += value * Math.sin(phase);
        cos += value * Math.cos(phase);
      }
      const amplitude = (2 * Math.hypot(sin, cos)) / windowSize;
      if (amplitude > loudest) {
        loudest = amplitude;
        tone = hz;
      }
    }
    if (!tone) continue;
    const startMs = (start * 1000) / rate;
    const last = spans.at(-1);
    if (last?.hz === tone && last.endMs === startMs) last.endMs += 10;
    else spans.push({ hz: tone, startMs, endMs: startMs + 10 });
  }
  return spans;
}

async function timing(format: "mp4" | "webm") {
  const mp4 = format === "mp4";
  const video = await timingSource(mp4);
  const sourceHash = await hash(new Uint8Array(await video.arrayBuffer()));
  const firstClip = toneWav(1.25, 400, 1, 800);
  const lastClip = toneWav(1, 1200, 1, 1600);
  const first = line(250, "Abra a página.", firstClip, 1250);
  const middle = line(1000, "Revise o pedido.", null, 0, 250);
  const last = line(1500, "Confirme o pedido.", lastClip, 1000);
  check(first.audio && last.audio, "attached timing clips");
  const draft = project([first, middle, last]);
  await stageRecording(video, draft, 2000);
  const job = {
    video,
    project: draft,
    clips: new Map([
      [first.audio.id, firstClip],
      [last.audio.id, lastClip],
    ]),
    signal: new AbortController().signal,
    onProgress: () => undefined,
  };
  const fitted = await exportNarratedVideo({
    ...job,
    project: { ...draft, lines: [first] },
  });
  const fitting = await unchanged(video, fitted.file);
  check(
    fitting.packetsIdentical,
    "fitting voice leaves every picture byte, PTS and duration intact",
  );
  const exported = await exportNarratedVideo({ ...job, project: { ...draft, revision: 1 } });
  const before = fitting.before;
  const after = await videoManifest(exported.file);
  const starts = mp4 ? [0, 0.5, 1.5, 2] : [0, 0.5, 1.5, 2, 2.5];
  const durations = mp4 ? [0.5, 1, 0.5, 1] : [0.5, 1, 0.5, 0.5, 0.5];
  check(before.packets.length === starts.length && before.videoEnd === 2, "two-second source");
  check(
    after.packets.length === starts.length && after.videoEnd === 3,
    "three-second held picture track",
  );
  for (const [i, packet] of after.packets.entries()) {
    const source = before.packets[i];
    check(
      source?.timestamp === i * 0.5 && source.duration === (i === 4 ? 0 : 0.5),
      `source picture ${i} timing: ${JSON.stringify(source)}`,
    );
    check(
      packet.hash === source.hash && packet.type === source.type,
      `original picture ${i} in decode order`,
    );
    check(
      packet.timestamp === starts[i] && packet.duration === durations[i],
      `held picture ${i} timing: ${JSON.stringify(packet)}`,
    );
  }
  const points = [
    [0.25, 0],
    [0.75, 1],
    [1.25, 1],
    [1.55, 2],
    [1.95, 2],
    [2.15, 3],
    [2.8, mp4 ? 3 : 4],
  ] as const;
  const native = await seeks(
    exported.file,
    points.map(([at]) => at),
    true,
  );
  for (const [i, row] of native.rows.entries()) {
    const point = points[i];
    check(point, "native seek has a matching expectation");
    const [at, picture] = point;
    const rgb = colors[picture];
    check(
      Math.abs(row.currentTime - at) < 0.001 &&
        row.mediaTime === starts[picture] &&
        row.rgb?.every((value, channel) => Math.abs(value - (rgb[channel] ?? Infinity)) < 24),
      `native picture at ${at} seconds: ${JSON.stringify(row)}`,
    );
  }
  const tones = await readToneSpans(exported.file);
  const expectedTones = [
    [400, 250, 1400],
    [800, 1400, 1500],
    [1200, 2000, 2900],
    [1600, 2900, 3000],
  ] as const;
  check(
    tones.length === expectedTones.length &&
      expectedTones.every(([hz, start, end], i) => {
        const tone = tones[i];
        // One AAC frame plus rounding to the nearest analysis window.
        return (
          tone?.hz === hz &&
          Math.abs(tone.startMs - start) <= 25 &&
          Math.abs(tone.endMs - end) <= 25
        );
      }),
    `decoded clip bodies and tails: ${JSON.stringify(tones)}`,
  );

  const vtt = narrationCaptions(presentationTimeline(draft, 2000));
  const playback = await plays(exported.file, vtt, draft.language);
  check(
    playback.endedAt >= 3 && playback.endedAt <= 3.064,
    `native playback endpoint ${playback.endedAt}`,
  );
  const tracks = await subtitles(exported.file, mp4);
  const embedded = tracks[0];
  check(tracks.length === 1 && embedded?.language === "por", "embedded Portuguese subtitles");
  const expectedCues = [
    { startMs: 250, endMs: 1500, text: first.text },
    { startMs: 1500, endMs: 1750, text: middle.text },
    { startMs: 2000, endMs: 3000, text: last.text },
  ];
  for (const cues of [embedded.cues, playback.sidecar])
    check(
      JSON.stringify(cues) === JSON.stringify(expectedCues),
      `independent cue times and words: ${JSON.stringify(cues)}`,
    );
  const burned = await exportNarratedVideo({
    ...job,
    project: { ...draft, revision: 2, burnCaptions: true },
  });
  check(
    (await subtitles(burned.file, mp4)).length === 0,
    "burned captions do not rely on a subtitle track",
  );
  check(
    JSON.stringify(await readToneSpans(burned.file)) === JSON.stringify(tones),
    "burned copy keeps the same audio including the final hold",
  );
  const input = new media.Input({
    source: new media.BlobSource(burned.file),
    formats: [media.MP4, media.WEBM],
  });
  const captionsInPicture: boolean[] = [];
  try {
    const track = await input.getPrimaryVideoTrack();
    check(track, "burned copy has pictures");
    const ctx = new OffscreenCanvas(320, 240).getContext("2d");
    check(ctx, "read caption pixels");
    const times = [0.1, 0.3, 1.25, 1.61, 1.9, 2.8];
    for await (const frame of new media.CanvasSink(track).canvasesAtTimestamps(times)) {
      check(frame, "caption photo exists at the probe time");
      ctx.drawImage(frame.canvas, 0, 0);
      const rgba = ctx.getImageData(40, 175, 240, 40).data;
      let black = 0;
      for (let i = 0; i < rgba.length; i += 4)
        if (
          (rgba[i] ?? Infinity) < 64 &&
          (rgba[i + 1] ?? Infinity) < 64 &&
          (rgba[i + 2] ?? Infinity) < 64
        )
          black++;
      captionsInPicture.push(black > 80);
      const [r, g, b] = ctx.getImageData(5, 5, 1, 1).data;
      const expected = colors[[0, 0, 1, 2, 2, mp4 ? 3 : 4][captionsInPicture.length - 1] ?? -1];
      check(
        expected &&
          [r, g, b].every(
            (color, i) => Math.abs((color ?? Infinity) - (expected[i] ?? -Infinity)) < 32,
          ),
        "original picture stays visible behind the caption, including the final hold",
      );
    }
    check(
      JSON.stringify(captionsInPicture) === JSON.stringify([false, true, true, true, false, true]),
      "captions are in the pixels only while their cues are active",
    );
  } finally {
    input.dispose();
  }

  const badAnchor = await rejection(
    () =>
      exportNarratedVideo({
        ...job,
        project: { ...draft, revision: 2, lines: [{ ...last, startMs: 2010 }] },
      }),
    "narration-outside-video",
  );
  const storedHash = await hash(
    new Uint8Array(await (await recordingBlob(draft.recordingId)).arrayBuffer()),
  );
  check(
    storedHash === sourceHash &&
      (await hash(new Uint8Array(await video.arrayBuffer()))) === sourceHash,
    "raw stored and input files are unchanged",
  );
  return {
    before,
    after,
    sourceHash,
    storedHash,
    native,
    tones,
    embedded,
    playback,
    badAnchor,
    fittingPacketsIdentical: fitting.packetsIdentical,
    captionsInPicture,
    burnedBase64: await base64(burned.file),
    vtt,
    sourceBase64: await base64(video),
    outputBase64: await base64(exported.file),
    fittingBase64: await base64(fitted.file),
  };
}

const proof = {
  timing,
  audioEdits: audioEditRegression,
  trimmedClips: async () => {
    const wav = await decodeClip(toneWav(1, 440, 2));
    check(
      wav.length === 48_000 && wav.some((value) => Math.abs(value) > 0.1),
      "ordinary WAV imports",
    );
    const source44 = await audioTailTrimFixture(44_100);
    const aac44 = await decodeClip(source44.source);
    check(
      aac44.length >= 48_000 && aac44.some((value) => Math.abs(value) > 0.1),
      "ordinary 44.1 kHz M4A imports and resamples",
    );
    await rejection(() => decodeClip(source44.trimmed), "narration-audio-unreadable");
    return [
      { codec: "pcm-s16", frames: wav.length },
      {
        codec: "aac",
        sampleRate: 44_100,
        frames: aac44.length,
        nativeEndpoint: await nativeMediaDuration(source44.source, AbortSignal.timeout(10_000)),
      },
      await trimmedClip("aac"),
      await trimmedClip("opus"),
    ];
  },
  run: async (type: string) => {
    try {
      return await run(type);
    } catch (error) {
      throw new Error(
        error instanceof Error ? `${error.message} ${JSON.stringify(error.cause)}` : String(error),
      );
    }
  },
  generatedFixture: async () => {
    const source = await record("video/mp4;codecs=avc1.42E01E", false, 300);
    return run("video/mp4;codecs=avc1.42E01E", await fragmentBoundaryFixture(source));
  },
  savedFixture: async () => {
    const response = await fetch("/saved-fixture.mp4");
    check(response.ok, "saved MP4 fixture is available");
    return run("video/mp4;codecs=avc1.42E01E", await response.blob());
  },
  supported: (type: string) => MediaRecorder.isTypeSupported(type),
};
declare global {
  interface Window {
    proof: typeof proof;
  }
}
window.proof = proof;
