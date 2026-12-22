import type { Language } from "@enarro/shared";
import type { Input, Output, StreamTargetChunk } from "mediabunny";
import {
  NARRATION_MAX_CLIP_DURATION_MS,
  NARRATION_MAX_DECODED_BYTES,
  NARRATION_MAX_IMPORT_BYTES,
  NARRATION_SAMPLE_RATE,
  NarrationProjectSchema,
  type NarrationProject,
} from "../../shared/narration.ts";
import {
  completeExportFile,
  createExportFile,
  discardExportFile,
  exportName,
  readExportFile,
  withExportLock,
  type ExportFile,
} from "./files.ts";
import { writeCaptionedPictures, CAPTION_VIDEO_FPS } from "./burn-captions.ts";
import type { JournalEntry } from "../../shared/protocol.ts";
import { getRecording } from "../recording/store.ts";
import {
  hasExportableContent,
  narrationCaptions,
  planTimeline,
  presentationTimeline,
  type Timeline,
} from "./project.ts";
import { heldVideoPackets, verifyVideoCopy } from "./fidelity.ts";
import { nativeMediaDuration } from "./native-presentation.ts";
import { assertProjectLanguage } from "./store.ts";

const BLOCK_FRAMES = NARRATION_SAMPLE_RATE / 2;
const AHEAD_SECONDS = 0.5;
// PCM ends at the nearest video sample. AAC priming/final frames and Opus padding may outlast it.
export const MAX_AUDIO_PADDING_MS = 64;
const TRACK_LANGUAGE: Record<Language, string> = { en: "eng", "pt-BR": "por", es: "spa" };

export interface VideoFacts {
  durationMs: number;
  containerDurationMs: number;
  firstTimestampMs: number;
  container: "mp4" | "webm";
  hasAudio: boolean;
}

interface NarratedVideoJob {
  video: Blob;
  project: NarrationProject;
  clips: ReadonlyMap<string, Blob>;
  file: FileSystemWritableFileStream;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
}

/** A muxer cancel also closes its target. Only successful finalization may commit the OPFS stream. */
function fileSink(
  file: FileSystemWritableFileStream,
  mayCommit: () => boolean,
  signal: AbortSignal,
) {
  return new WritableStream<StreamTargetChunk>({
    write: async (chunk) => {
      signal.throwIfAborted();
      await file.write({ type: "write", data: chunk.data, position: chunk.position });
    },
    close: async () => {
      if (!mayCommit() || signal.aborted) {
        await file.abort();
        throw new Error(signal.aborted ? "narration-export-cancelled" : "narration-export-failed");
      }
      await file.close();
    },
    abort: (reason) => file.abort(reason),
  });
}

function loadMediabunny() {
  return import("mediabunny");
}

function validDuration(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("narration-source-unreadable");
  return seconds;
}

/** Uses encoded media time, not capture-time metadata or a filename. */
export async function measureVideo(video: Blob, signal?: AbortSignal): Promise<VideoFacts> {
  if (signal?.aborted) throw new Error("narration-export-cancelled");
  const media = await loadMediabunny();
  const input = new media.Input({
    source: new media.BlobSource(video),
    formats: [media.MP4, media.WEBM],
  });
  const abort = () => input.dispose();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("narration-source-unreadable");
    return {
      durationMs: validDuration(await input.computeDuration([track])) * 1000,
      containerDurationMs: validDuration(await input.computeDuration()) * 1000,
      firstTimestampMs: (await track.getFirstTimestamp()) * 1000,
      container: (await input.getFormat()) === media.MP4 ? "mp4" : "webm",
      hasAudio: (await input.getAudioTracks()).length > 0,
    };
  } catch {
    if (signal?.aborted) throw new Error("narration-export-cancelled");
    throw new Error("narration-source-unreadable");
  } finally {
    signal?.removeEventListener("abort", abort);
    input.dispose();
  }
}

/** One bounded clip at a time. Preflight prevents large compressed imports allocating unbounded PCM. */
export async function decodeClip(clip: Blob, signal?: AbortSignal): Promise<Float32Array> {
  signal?.throwIfAborted();
  if (clip.size <= 0 || clip.size > NARRATION_MAX_IMPORT_BYTES)
    throw new Error("narration-audio-size");
  const media = await loadMediabunny();
  const input = new media.Input({ source: new media.BlobSource(clip), formats: media.ALL_FORMATS });
  let unsupportedEdit = false;
  const hasUnsupportedEdit = () => unsupportedEdit;
  // ponytail: SDK 1.65 warnings are global. Reject concurrent unsupported edits too until warnings are per-input.
  const removeWarning = media.Logging.on("warn", (messages) => {
    if (
      messages.some(
        (value) => typeof value === "string" && value.startsWith("Unsupported edit list"),
      )
    )
      unsupportedEdit = true;
  });
  const abort = () => input.dispose();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const tracks = await input.getAudioTracks();
    const track = tracks[0];
    if (tracks.length !== 1 || !track || (await input.getVideoTracks()).length)
      throw new Error("narration-audio-unreadable");
    const duration = await track.computeDuration();
    const channels = await track.getNumberOfChannels();
    const rate = await track.getSampleRate();
    if (
      !Number.isFinite(duration) ||
      duration <= 0 ||
      !Number.isInteger(channels) ||
      channels <= 0 ||
      !Number.isInteger(rate) ||
      rate <= 0
    )
      throw new Error("narration-audio-unreadable");
    const capacity = Math.ceil(duration * rate);
    if (
      duration * 1000 > NARRATION_MAX_CLIP_DURATION_MS ||
      capacity * channels * 4 > NARRATION_MAX_DECODED_BYTES ||
      Math.ceil(duration * NARRATION_SAMPLE_RATE) * 4 > NARRATION_MAX_DECODED_BYTES
    )
      throw new Error("narration-audio-size");
    if (hasUnsupportedEdit()) throw new Error("narration-audio-unreadable");
    if ((await input.getFormat()) === media.MP4) {
      // SDK 1.65 ignores a rate-1 edit's segment duration. Never import words Chrome would not play.
      const nativeEnd = await nativeMediaDuration(
        clip,
        signal ?? new AbortController().signal,
      ).catch((cause: unknown) => {
        throw new Error("narration-audio-unreadable", { cause });
      });
      // Chrome rounds metadata to microseconds and can round an AAC edit's end up by one source sample.
      // Only allow that longer native endpoint: importing past a shorter native end would add unplayed audio.
      const packetEnd = Math.round(duration * 1_000_000) / 1_000_000;
      const nextSampleEnd = Math.round((duration + 1 / rate) * 1_000_000) / 1_000_000;
      if (nativeEnd < packetEnd || nativeEnd > nextSampleEnd)
        throw new Error("narration-audio-unreadable", {
          cause: "native audio endpoint differs from packets",
        });
    }
    signal?.throwIfAborted();
    const buffer = new AudioBuffer({ numberOfChannels: 1, length: capacity, sampleRate: rate });
    const mono = buffer.getChannelData(0);
    let frames = 0;
    // No whole-file decodeAudioData allocation: stop as soon as the decoded data exceeds its bounds.
    for await (const sample of new media.AudioSampleSink(track).samples()) {
      try {
        signal?.throwIfAborted();
        if (sample.sampleRate !== rate || sample.numberOfChannels !== channels)
          throw new Error("narration-audio-unreadable");
        if (sample.numberOfFrames * channels * 4 > NARRATION_MAX_DECODED_BYTES)
          throw new Error("narration-audio-size");
        const offset = Math.round(sample.timestamp * rate);
        const skip = Math.max(0, -offset);
        const start = Math.max(0, offset);
        // Encoders decode whole frames. Container trims can end inside the final AAC/Opus frame.
        const length = Math.min(sample.numberOfFrames - skip, capacity - start);
        if (length <= 0) continue;
        const plane = new Float32Array(length);
        for (let channel = 0; channel < channels; channel += 1) {
          sample.copyTo(plane, {
            planeIndex: channel,
            format: "f32-planar",
            frameOffset: skip,
            frameCount: length,
          });
          for (let frame = 0; frame < length; frame += 1)
            mono[start + frame] = (mono[start + frame] ?? 0) + (plane[frame] ?? 0) / channels;
        }
        frames = Math.max(frames, start + length);
      } finally {
        sample.close();
      }
    }
    signal?.throwIfAborted();
    if (hasUnsupportedEdit() || !frames || !mono.subarray(0, frames).every(Number.isFinite))
      throw new Error("narration-audio-unreadable");
    if (rate === NARRATION_SAMPLE_RATE) return mono.subarray(0, frames);
    // Resample this one bounded mono clip using the browser's native resampler, not a new DSP implementation.
    const context = new OfflineAudioContext(
      1,
      Math.round((frames / rate) * NARRATION_SAMPLE_RATE),
      NARRATION_SAMPLE_RATE,
    );
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(0, 0, frames / rate);
    const resampled = await context.startRendering();
    signal?.throwIfAborted();
    const pcm = resampled.getChannelData(0);
    if (!pcm.every(Number.isFinite)) throw new Error("narration-audio-unreadable");
    return pcm;
  } catch (error) {
    if (signal?.aborted) throw new Error("narration-export-cancelled");
    throw error instanceof Error && error.message.startsWith("narration-")
      ? error
      : new Error("narration-audio-unreadable");
  } finally {
    signal?.removeEventListener("abort", abort);
    removeWarning();
    input.dispose();
  }
}

export async function clipDurationMs(clip: Blob, signal?: AbortSignal): Promise<number> {
  return ((await decodeClip(clip, signal)).length / NARRATION_SAMPLE_RATE) * 1000;
}

/** How long a clip plays, read from its container without decoding it. For a clip decodeClip refused. */
export async function clipLengthMs(clip: Blob): Promise<number> {
  const media = await loadMediabunny();
  const input = new media.Input({ source: new media.BlobSource(clip), formats: media.ALL_FORMATS });
  try {
    const [track] = await input.getAudioTracks();
    if (!track) throw new Error("narration-audio-unreadable");
    return (await track.computeDuration()) * 1000;
  } finally {
    input.dispose();
  }
}

type CopyJob =
  | Omit<NarratedVideoJob, "file">
  | (Pick<NarratedVideoJob, "video" | "signal" | "onProgress"> & {
      recordingId: string;
      project: null;
      entries: readonly JournalEntry[];
      captions: readonly string[];
    });

function copyTimeline(job: CopyJob, durationMs: number): Timeline {
  return job.project
    ? presentationTimeline(job.project, durationMs)
    : planTimeline(job.entries, job.captions, durationMs);
}

function burnsCaptions(project: NarrationProject | null, timeline: Timeline): boolean {
  return (
    !project ||
    (project.captions &&
      project.burnCaptions === true &&
      timeline.lines.some((line) => line.text !== ""))
  );
}

/** Low-level mux step. Use exportNarratedVideo to check packet timing before publishing a copy. */
export async function writeNarratedVideo(
  job: CopyJob & { file: FileSystemWritableFileStream },
): Promise<string> {
  let input: Input | null = null;
  let output: Output | null = null;
  let finishing = false;
  // Cancellation can arrive while a native decoder/encoder or the writer is awaiting work.
  const abort = () => {
    finishing = false;
    void job.file.abort().catch(() => undefined);
  };
  job.signal.addEventListener("abort", abort, { once: true });
  try {
    job.signal.throwIfAborted();
    const project = job.project && NarrationProjectSchema.parse(job.project);
    const media = await loadMediabunny();
    input = new media.Input({
      source: new media.BlobSource(job.video),
      formats: [media.MP4, media.WEBM],
    });
    const videos = await input.getVideoTracks();
    const video = videos[0];
    const codec = await video?.getCodec();
    const decoderConfig = await video?.getDecoderConfig();
    if (videos.length !== 1 || !video || !codec || !decoderConfig)
      throw new Error("narration-source-unreadable");
    if ((await input.getAudioTracks()).length) throw new Error("narration-source-has-audio");
    const sourceMs = validDuration(await input.computeDuration([video])) * 1000;
    const timeline = copyTimeline(job, sourceMs);
    const durationSeconds = timeline.durationMs / 1000;
    const issue = timeline.issues[0]?.issue;
    if (issue)
      throw new Error(issue === "outside" ? "narration-outside-video" : `narration-${issue}`);
    if (project ? !hasExportableContent(project, timeline) : !timeline.lines.length)
      throw new Error("narration-empty");
    const totalFrames = timeline.holds.reduce(
      (frames, hold) => frames + Math.round((hold.durationMs / 1000) * NARRATION_SAMPLE_RATE),
      Math.round((sourceMs / 1000) * NARRATION_SAMPLE_RATE),
    );
    const mp4 = (await input.getFormat()) === media.MP4;
    const format = mp4 ? new media.Mp4OutputFormat() : new media.WebMOutputFormat();
    const voiced = timeline.lines.flatMap((line) => (line.audioId === null ? [] : [line]));
    const audioCodec = voiced.length ? await pickAudioCodec(media, mp4) : null;
    if (voiced.length && (!audioCodec || !format.getSupportedCodecs().includes(audioCodec)))
      throw new Error("narration-audio-encoder-unavailable");
    if (!format.getSupportedCodecs().includes(codec))
      throw new Error("narration-source-unreadable");
    const burn = burnsCaptions(project, timeline);
    const subtitleTrack = project?.captions && !burn;
    if (subtitleTrack && !format.getSupportedSubtitleCodecs().includes("webvtt"))
      throw new Error("narration-captions-unsupported");
    let audioEnd = 0;
    output = new media.Output({
      format,
      target: new media.StreamTarget(
        fileSink(
          job.file,
          () => finishing && audioEnd * 1000 <= durationSeconds * 1000 + MAX_AUDIO_PADDING_MS,
          job.signal,
        ),
        { chunked: true, chunkSize: 4 * 1024 * 1024 },
      ),
    });
    const resolution = await video.getTimeResolution();
    const burnedCodec = mp4 ? "avc" : "vp8";
    const canvas = burn
      ? new OffscreenCanvas(
          Math.ceil((await video.getDisplayWidth()) / 2) * 2,
          Math.ceil((await video.getDisplayHeight()) / 2) * 2,
        )
      : null;
    const encode = canvas
      ? { width: canvas.width, height: canvas.height, frameRate: CAPTION_VIDEO_FPS }
      : null;
    if (encode && !(await media.canEncodeVideo(burnedCodec, encode)))
      throw new Error("narration-burn-unavailable");
    const rendered = canvas
      ? new media.CanvasSource(canvas, {
          codec: burnedCodec,
          quality: new media.Quality("high"),
          latencyMode: "realtime",
        })
      : null;
    const original = rendered ? null : new media.EncodedVideoPacketSource(codec);
    if (rendered) output.addVideoTrack(rendered);
    if (original)
      output.addVideoTrack(original, {
        decoderConfig,
        transformationMatrix: await video.getTransformationMatrix(),
        // frameRate selects a timestamp/duration grid, not an output cadence. Source ticks avoid rounding.
        ...(mp4 ? { frameRate: resolution } : {}),
      });
    const languageCode = project ? TRACK_LANGUAGE[project.language] : undefined;
    const audioSource = audioCodec
      ? new media.AudioSampleSource({
          codec: audioCodec,
          quality: new media.Quality("high"),
          onEncodedPacket: (packet) => {
            audioEnd = Math.max(audioEnd, packet.timestamp + packet.duration);
          },
        })
      : null;
    if (audioSource) output.addAudioTrack(audioSource, { languageCode });
    const captionSource = subtitleTrack ? new media.TextSubtitleSource("webvtt") : null;
    if (captionSource) output.addSubtitleTrack(captionSource, { languageCode });
    await output.start();
    if (captionSource) {
      await captionSource.add(narrationCaptions(timeline));
      captionSource.close();
    }

    let cursor = 0;
    let clipIndex = 0;
    let active: { start: number; pcm: Float32Array } | null = null;
    const writeAudioUntil = async (seconds: number) => {
      if (!audioSource || !job.project) return;
      const until = Math.min(totalFrames, Math.ceil(seconds * NARRATION_SAMPLE_RATE));
      while (cursor < until) {
        job.signal.throwIfAborted();
        const length = Math.min(BLOCK_FRAMES, until - cursor);
        const block = new Float32Array(length);
        while (clipIndex < voiced.length) {
          const line = voiced[clipIndex];
          if (!line) break;
          const start = Math.round((line.startMs / 1000) * NARRATION_SAMPLE_RATE);
          if (start >= cursor + length) break;
          if (!active) {
            const ref = job.project.lines.find((value) => value.id === line.id)?.audio;
            const blob = line.audioId === null ? undefined : job.clips.get(line.audioId);
            if (!blob || !ref) throw new Error("narration-clip-missing");
            if (blob.size !== ref.bytes) throw new Error("narration-clip-mismatch");
            const pcm = await decodeClip(blob, job.signal);
            if (pcm.length !== Math.round((ref.durationMs / 1000) * NARRATION_SAMPLE_RATE))
              throw new Error("narration-clip-mismatch");
            if (start + pcm.length > totalFrames) throw new Error("narration-outside-video");
            active = { start, pcm };
          }
          const from = Math.max(cursor, active.start);
          const to = Math.min(cursor + length, active.start + active.pcm.length);
          if (from < to)
            block.set(active.pcm.subarray(from - active.start, to - active.start), from - cursor);
          if (active.start + active.pcm.length > cursor + length) break;
          active = null;
          clipIndex += 1;
        }
        const sample = new media.AudioSample({
          data: block,
          format: "f32",
          numberOfChannels: 1,
          sampleRate: NARRATION_SAMPLE_RATE,
          timestamp: cursor / NARRATION_SAMPLE_RATE,
        });
        try {
          await audioSource.add(sample);
        } finally {
          sample.close();
        }
        cursor += length;
      }
    };

    const written = async (seconds: number): Promise<void> => {
      await writeAudioUntil(seconds + AHEAD_SECONDS);
      job.onProgress(Math.min(1, seconds / durationSeconds));
    };
    if (rendered && canvas) {
      await writeCaptionedPictures({
        canvas,
        sink: new media.CanvasSink(video, {
          width: canvas.width,
          height: canvas.height,
          fit: "contain",
          poolSize: 1,
        }),
        source: rendered,
        timeline,
        first: await video.getFirstTimestamp(),
        sourceMs,
        signal: job.signal,
        written,
      });
    } else if (original) {
      let count = 0;
      const packets = new media.EncodedPacketSink(video).packets();
      const presented = timeline.holds.length
        ? heldVideoPackets(packets, timeline, sourceMs, resolution, mp4, job.signal)
        : packets;
      for await (const packet of presented) {
        job.signal.throwIfAborted();
        // Supply the pending video timestamp first, so sparse footage cannot queue minutes of audio.
        await original.add(packet, count === 0 ? { decoderConfig } : undefined);
        await written(packet.timestamp);
        count += 1;
      }
      if (!count) throw new Error("narration-source-unreadable");
      original.close();
    }
    await writeAudioUntil(totalFrames / NARRATION_SAMPLE_RATE);
    if (clipIndex !== voiced.length) throw new Error("narration-outside-video");
    audioSource?.close();
    job.signal.throwIfAborted();
    finishing = true;
    await output.finalize();
    job.signal.throwIfAborted();
    job.onProgress(1);
    return await output.getMimeType();
  } catch (error) {
    finishing = false;
    await output?.cancel().catch(() => undefined);
    await job.file.abort().catch(() => undefined);
    if (job.signal.aborted) throw new Error("narration-export-cancelled");
    throw error instanceof Error && error.message.startsWith("narration-")
      ? error
      : new Error("narration-export-failed");
  } finally {
    job.signal.removeEventListener("abort", abort);
    input?.dispose();
  }
}

/** The UI entry point: a copy is discoverable only after finalization and media read-back succeed. */
export async function exportNarratedVideo(
  job: CopyJob,
): Promise<ExportFile & { mimeType: string; audioPaddingMs: number }> {
  const recordingId = job.project ? job.project.recordingId : job.recordingId;
  return withExportLock(
    recordingId,
    async () => {
      const recording = await getRecording(recordingId);
      if (!recording) throw new Error("recording-not-found");
      if (recording.status === "recording") throw new Error("recording-active");
      if (job.project) await assertProjectLanguage(job.project);
      const facts = await measureVideo(job.video, job.signal);
      const name = exportName(recordingId, job.project?.revision ?? "plan", facts.container);
      try {
        const mimeType = await writeNarratedVideo({ ...job, file: await createExportFile(name) });
        job.signal.throwIfAborted();
        const { file } = await readExportFile(name);
        const plan = copyTimeline(job, facts.durationMs);
        const result = await measureVideo(file, job.signal);
        if (burnsCaptions(job.project, plan)) {
          // Codec/container ticks can round a re-encoded endpoint. A missing picture or audio track is not a copy.
          if (
            result.container !== facts.container ||
            Math.abs(result.durationMs - plan.durationMs) > 2 ||
            result.hasAudio !== plan.lines.some((line) => line.audioId !== null)
          )
            throw new Error("narration-export-failed");
        } else {
          await verifyVideoCopy(job.video, file, job.signal, plan);
        }
        const audioPaddingMs = result.containerDurationMs - result.durationMs;
        if (audioPaddingMs < -1 || audioPaddingMs > MAX_AUDIO_PADDING_MS)
          throw new Error("narration-export-failed");
        if (plan.holds.length) {
          const nativeMs = (await nativeMediaDuration(file, job.signal)) * 1000;
          // The flat MP4 movie clock is 57,600 Hz, separate from video ticks. Chrome reports µs.
          const roundoffMs = (facts.container === "mp4" ? 1000 / 57_600 : 0) + 0.001;
          if (
            nativeMs + roundoffMs < result.durationMs ||
            nativeMs > result.durationMs + MAX_AUDIO_PADDING_MS + roundoffMs
          )
            throw new Error("narration-video-changed", {
              cause: "native copy presentation endpoint",
            });
        }
        job.signal.throwIfAborted();
        const completed = await completeExportFile(name, result.durationMs, job.signal);
        return { ...completed, mimeType, audioPaddingMs };
      } catch (error) {
        await discardExportFile(name).catch(() => undefined);
        if (job.signal.aborted) throw new Error("narration-export-cancelled");
        throw error instanceof Error && error.message.startsWith("narration-")
          ? error
          : new Error("narration-export-failed");
      }
    },
    job.signal,
  ).catch((error: unknown) => {
    if (job.signal.aborted) throw new Error("narration-export-cancelled");
    throw error;
  });
}

async function pickAudioCodec(
  media: Awaited<ReturnType<typeof loadMediabunny>>,
  mp4: boolean,
): Promise<"aac" | "opus" | null> {
  const options = { numberOfChannels: 1, sampleRate: NARRATION_SAMPLE_RATE };
  if (mp4 && (await media.canEncodeAudio("aac", options))) return "aac";
  return (await media.canEncodeAudio("opus", options)) ? "opus" : null;
}
