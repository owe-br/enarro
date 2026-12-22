import type { EncodedPacket, InputVideoTrack } from "mediabunny";
import { NARRATION_SAMPLE_RATE } from "../../shared/narration.ts";
import type { Timeline } from "./project.ts";
import { nativeMediaDuration } from "./native-presentation.ts";

function unchanged(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error("narration-video-changed", { cause: detail });
}

function bytes(value: AllowSharedBufferSource | undefined): Uint8Array {
  if (value === undefined) return new Uint8Array();
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function metadata(track: InputVideoTrack) {
  const config = await track.getDecoderConfig();
  unchanged(config !== null, "missing decoder config");
  const { description, ...fields } = config;
  return {
    description: bytes(description),
    fields: JSON.stringify(
      {
        ...fields,
        hasDescription: description !== undefined,
        matrix: await track.getTransformationMatrix(),
        width: await track.getDisplayWidth(),
        height: await track.getDisplayHeight(),
        aspect: await track.getPixelAspectRatio(),
        color: await track.getColorSpace(),
      },
      (_key, value: unknown) => {
        // JSON would otherwise turn both NaN and Infinity into null, hiding a metadata change.
        unchanged(typeof value !== "number" || Number.isFinite(value), "nonfinite video metadata");
        return value;
      },
    ),
  };
}

/** Recover exact clock ticks, allowing only the roundoff of division, multiplication and subtraction. */
function ticks(seconds: number, resolution: number, subtractionMagnitude = 0): number {
  const scaled = seconds * resolution;
  const integer = Math.round(scaled);
  // Two relative rounding errors for seconds/ticks conversion. For a duration obtained by
  // subtracting large timestamps, also bound the two operands' representation error.
  const roundoff = Number.EPSILON * (2 * Math.abs(scaled) + subtractionMagnitude * resolution);
  unchanged(
    Number.isFinite(seconds) &&
      Number.isSafeInteger(integer) &&
      roundoff < 0.5 &&
      Math.abs(scaled - integer) <= roundoff,
    "invalid or ambiguous timestamp grid",
  );
  return integer;
}

function sample(packet: EncodedPacket, resolution: number) {
  unchanged(
    packet.data.length > 0 &&
      packet.byteLength === packet.data.length &&
      Number.isSafeInteger(packet.sequenceNumber) &&
      packet.sequenceNumber >= 0 &&
      packet.timestamp >= 0 &&
      packet.duration >= 0,
    "invalid video packet",
  );
  const timestamp = ticks(packet.timestamp, resolution);
  const duration = ticks(
    packet.duration,
    resolution,
    Math.abs(packet.timestamp) + Math.abs(packet.timestamp + packet.duration),
  );
  const end = timestamp + duration;
  unchanged(duration >= 0 && Number.isSafeInteger(end), "invalid video endpoint");
  return { timestamp, duration, end, packet };
}

type PicturePlan = Pick<Timeline, "holds" | "durationMs">;

/** Convert cumulative audio samples once per boundary, so many sub-tick holds cannot cause drift. */
function holdClock(plan: PicturePlan, sourceMs: number, resolution: number) {
  let addedSamples = 0;
  let lastAnchor = -1;
  const boundaries = plan.holds.map(({ atMs, durationMs }) => {
    unchanged(atMs > lastAnchor && atMs <= sourceMs && atMs >= 0, "invalid hold anchor");
    lastAnchor = atMs;
    const samples = Math.round((durationMs / 1000) * NARRATION_SAMPLE_RATE);
    unchanged(Number.isSafeInteger(samples) && samples > 0, "invalid hold duration");
    addedSamples += samples;
    const scaled = addedSamples * resolution;
    unchanged(Number.isSafeInteger(scaled), "ambiguous hold duration");
    // The first frame at or after this audio sample moves. EOF instead extends the final picture,
    // even if WebM omitted its BlockDuration and the last packet starts exactly at EOF.
    const anchor = Math.round((atMs / 1000) * NARRATION_SAMPLE_RATE) * resolution;
    unchanged(Number.isSafeInteger(anchor), "ambiguous hold anchor");
    return {
      at: atMs === sourceMs ? Infinity : Math.ceil(anchor / NARRATION_SAMPLE_RATE),
      shift: Math.round(scaled / NARRATION_SAMPLE_RATE),
    };
  });
  const plannedMs = sourceMs + (addedSamples / NARRATION_SAMPLE_RATE) * 1000;
  unchanged(
    Math.abs(plan.durationMs - plannedMs) <= Number.EPSILON * plannedMs * 2,
    "planned video endpoint",
  );
  let index = 0;
  let previous = -1;
  return {
    total: boundaries.at(-1)?.shift ?? 0,
    before(timestamp: number) {
      unchanged(
        previous < 0 ? timestamp === 0 : timestamp > previous,
        "unsupported held video origin/order",
      );
      previous = timestamp;
      // Show the first picture at time zero, including a hold shared by two cues at zero.
      if (timestamp === 0) return 0;
      while ((boundaries[index]?.at ?? Infinity) <= timestamp) index++;
      return boundaries[index - 1]?.shift ?? 0;
    },
  };
}

/** One packet of lookahead identifies the picture actually displayed at a hold in sparse footage. */
export async function* heldVideoPackets(
  packets: AsyncIterable<EncodedPacket>,
  plan: PicturePlan,
  sourceMs: number,
  resolution: number,
  mp4: boolean,
  signal: AbortSignal,
): AsyncGenerator<EncodedPacket> {
  const clock = holdClock(plan, sourceMs, resolution);
  let pending: { original: ReturnType<typeof sample>; shift: number } | null = null;
  for await (const packet of packets) {
    signal.throwIfAborted();
    const current = sample(packet, resolution);
    const shift = clock.before(current.timestamp);
    if (pending) {
      const { original, shift: priorShift } = pending;
      // Flat MP4 gets each interior duration from consecutive timestamps. Matroska does likewise
      // for a block with no duration, including the last block of a source cluster before a gap.
      const duration =
        mp4 || original.duration === 0 ? current.timestamp - original.timestamp : original.duration;
      yield original.packet.clone({
        timestamp: (original.timestamp + priorShift) / resolution,
        duration: (duration + shift - priorShift) / resolution,
      });
    }
    pending = { original: current, shift };
  }
  if (pending) {
    signal.throwIfAborted();
    const { original, shift } = pending;
    yield original.packet.clone({
      timestamp: (original.timestamp + shift) / resolution,
      duration: (original.duration + clock.total - shift) / resolution,
    });
  }
}

/** Bounded read-back checks encoded picture identity and timestamps on the container's own clock. */
export async function verifyVideoCopy(
  source: Blob,
  copy: Blob,
  signal: AbortSignal,
  plan?: PicturePlan,
): Promise<void> {
  signal.throwIfAborted();
  const media = await import("mediabunny");
  const inputs = [source, copy].map(
    (blob) =>
      new media.Input({ source: new media.BlobSource(blob), formats: [media.MP4, media.WEBM] }),
  );
  let unsupportedEdit = false;
  // ponytail: 1.65 warnings are global. A concurrent unsupported edit also rejects this copy;
  // use per-input warnings if the SDK adds them. Never ignore an edit the demuxer cannot read.
  const removeWarning = media.Logging.on("warn", (messages) => {
    if (
      messages.some(
        (value) => typeof value === "string" && value.startsWith("Unsupported edit list"),
      )
    )
      unsupportedEdit = true;
  });
  const abort = () => inputs.forEach((input) => input.dispose());
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const [before, after] = await Promise.all(inputs.map((input) => input.getPrimaryVideoTrack()));
    unchanged(before && after, "missing video track");
    const [format, copyFormat] = await Promise.all(inputs.map((input) => input.getFormat()));
    unchanged(format === copyFormat, "container changed");
    const mp4 = format === media.MP4;
    const [a, b] = await Promise.all([metadata(before), metadata(after)]);
    unchanged(a.fields === b.fields && equalBytes(a.description, b.description), "video metadata");
    const resolution = await before.getTimeResolution();
    unchanged(
      Number.isSafeInteger(resolution) &&
        resolution > 0 &&
        resolution === (await after.getTimeResolution()),
      "inconsistent timestamp grids",
    );
    const sourceDuration = await before.computeDuration();
    const clock = plan?.holds.length ? holdClock(plan, sourceDuration * 1000, resolution) : null;
    if (plan && !clock)
      unchanged(plan.durationMs === sourceDuration * 1000, "planned video endpoint");
    const original = new media.EncodedPacketSink(before).packets();
    const exported = new media.EncodedPacketSink(after).packets();
    let previous: { a: ReturnType<typeof sample>; b: ReturnType<typeof sample> } | null = null;
    let first = Infinity;
    let last = -Infinity;
    let sourceEnd = 0;
    let copyEnd = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const [left, right] = await Promise.all([original.next(), exported.next()]);
        signal.throwIfAborted();
        unchanged(Boolean(left.done) === Boolean(right.done), "video packet count");
        if (left.done || right.done) break;
        const a = sample(left.value, resolution);
        const b = sample(right.value, resolution);
        // A WebM duration of zero is unspecified. Only a planned EOF hold may lengthen the final block.
        unchanged(!mp4 || (a.duration > 0 && b.duration > 0), "missing MP4 duration");
        const shift = clock?.before(a.timestamp) ?? 0;
        unchanged(
          a.timestamp + shift === b.timestamp &&
            a.packet.type === b.packet.type &&
            equalBytes(a.packet.data, b.packet.data) &&
            a.packet.sideData.alphaByteLength === b.packet.sideData.alphaByteLength &&
            equalBytes(bytes(a.packet.sideData.alpha), bytes(b.packet.sideData.alpha)),
          "video payload, timestamp or key flag",
        );
        if (previous) {
          unchanged(
            a.packet.sequenceNumber > previous.a.packet.sequenceNumber &&
              b.packet.sequenceNumber > previous.b.packet.sequenceNumber,
            "video decode order",
          );
          if (mp4)
            unchanged(a.timestamp > previous.a.timestamp, "unsupported MP4 presentation order");
          const beforeGap = a.timestamp - previous.a.timestamp;
          const afterGap = b.timestamp - previous.b.timestamp;
          const duration = previous.a.duration;
          unchanged(
            clock
              ? previous.b.duration ===
                  (mp4 || duration === 0 ? afterGap : duration + afterGap - beforeGap)
              : previous.b.duration === duration || (mp4 && previous.b.duration === beforeGap),
            "interior video duration",
          );
        } else if (mp4) unchanged(a.timestamp === 0, "unsupported MP4 origin/edit");
        first = Math.min(first, a.timestamp);
        last = Math.max(last, a.timestamp);
        sourceEnd = Math.max(sourceEnd, a.end);
        copyEnd = Math.max(copyEnd, b.end);
        previous = { a, b };
      }
      unchanged(previous !== null, "empty video");
      const addedTicks = clock?.total ?? 0;
      unchanged(previous.a.end + addedTicks === previous.b.end, "final video duration");
      unchanged(sourceEnd + addedTicks === copyEnd, "maximum video endpoint");
      unchanged(last === previous.a.timestamp || !mp4, "last presentation timestamp");
      for (const track of [before, after]) {
        unchanged(ticks(await track.getFirstTimestamp(), resolution) === first, "first video PTS");
      }
      unchanged(ticks(sourceDuration, resolution) === sourceEnd, "source video endpoint");
      unchanged(
        ticks(await after.computeDuration(), resolution) === copyEnd,
        "copy video endpoint",
      );
      unchanged(!unsupportedEdit, "unsupported MP4 edit list");
      if (mp4) {
        // Chrome exposes native duration rounded to microseconds (calibrated in the media proof).
        // Compare the SOURCE only: the copy's container can include bounded narration audio padding.
        const endpoint = (sourceEnd / resolution) * 1_000_000;
        unchanged(
          Number.isSafeInteger(Math.round(endpoint)) &&
            Number.EPSILON * 2 * Math.abs(endpoint) < 0.5 &&
            ticks(await nativeMediaDuration(source, signal), 1_000_000) === Math.round(endpoint),
          "native source presentation endpoint differs from packets",
        );
      }
      signal.throwIfAborted();
    } finally {
      await Promise.all([original.return(), exported.return()]);
    }
  } finally {
    removeWarning();
    signal.removeEventListener("abort", abort);
    inputs.forEach((input) => input.dispose());
  }
}
