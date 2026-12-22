// Reads the subtitle tracks of an MP4 or WebM file. Shared by the media proof (in the page) and the
// narration proof (in Bun), because Mediabunny 1.65 reads video and audio, not subtitles.
function check(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(`Proof failed: ${label}`);
}

interface Cue {
  startMs: number;
  endMs: number;
  text: string;
}
interface SubtitleTrack {
  codec: string;
  language: string;
  cues: Cue[];
}
interface Box {
  type: string;
  start: number;
  end: number;
}

// Mediabunny 1.65 reads video/audio, not subtitles. Parse the actual container tables instead of byte searches.
function mp4Subtitles(data: Uint8Array): SubtitleTrack[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const text = (start: number, end: number) => new TextDecoder().decode(data.subarray(start, end));
  function boxes(start: number, end: number): Box[] {
    const result: Box[] = [];
    while (start + 8 <= end) {
      let size = view.getUint32(start);
      const type = text(start + 4, start + 8);
      const header = size === 1 ? 16 : 8;
      if (size === 1) size = Number(view.getBigUint64(start + 8));
      if (size === 0) size = end - start;
      check(size >= header && start + size <= end, `valid ${type} box`);
      result.push({ type, start: start + header, end: start + size });
      start += size;
    }
    return result;
  }
  function child(parent: Box, type: string): Box {
    const result = boxes(parent.start, parent.end).find((box) => box.type === type);
    check(result, `${type} box exists`);
    return result;
  }
  const movie = boxes(0, data.length).find((box) => box.type === "moov");
  check(movie, "MP4 movie exists");
  const tracks: SubtitleTrack[] = [];
  for (const trak of boxes(movie.start, movie.end).filter((box) => box.type === "trak")) {
    const mdia = child(trak, "mdia");
    const hdlr = child(mdia, "hdlr");
    if (text(hdlr.start + 8, hdlr.start + 12) !== "text") continue;
    const mdhd = child(mdia, "mdhd");
    const version = data[mdhd.start];
    const timescale = view.getUint32(mdhd.start + (version === 1 ? 20 : 12));
    const code = view.getUint16(mdhd.start + (version === 1 ? 32 : 20));
    const language = String.fromCharCode(
      ((code >> 10) & 31) + 96,
      ((code >> 5) & 31) + 96,
      (code & 31) + 96,
    );
    const stbl = child(child(mdia, "minf"), "stbl");
    const stsd = child(stbl, "stsd");
    const entry = boxes(stsd.start + 8, stsd.end)[0];
    check(entry, "subtitle sample description exists");
    const stsz = child(stbl, "stsz");
    const defaultSize = view.getUint32(stsz.start + 4);
    const count = view.getUint32(stsz.start + 8);
    const sizes = Array.from(
      { length: count },
      (_, index) => defaultSize || view.getUint32(stsz.start + 12 + index * 4),
    );
    const stts = child(stbl, "stts");
    const durations: number[] = [];
    for (let pos = stts.start + 8; pos < stts.end; pos += 8) {
      for (let i = 0; i < view.getUint32(pos); i += 1)
        durations.push((view.getUint32(pos + 4) / timescale) * 1000);
    }
    const offsets = boxes(stbl.start, stbl.end).find(
      (box) => box.type === "stco" || box.type === "co64",
    );
    check(offsets, "subtitle chunk offsets exist");
    const stsc = child(stbl, "stsc");
    const mapping: { first: number; count: number }[] = [];
    for (let pos = stsc.start + 8; pos < stsc.end; pos += 12)
      mapping.push({ first: view.getUint32(pos), count: view.getUint32(pos + 4) });
    const cues: Cue[] = [];
    let sample = 0;
    let time = 0;
    const width = offsets.type === "co64" ? 8 : 4;
    for (let chunk = 1, pos = offsets.start + 8; pos < offsets.end; chunk += 1, pos += width) {
      let offset = width === 8 ? Number(view.getBigUint64(pos)) : view.getUint32(pos);
      const map = mapping.findLast((value) => value.first <= chunk);
      check(map, "chunk mapping exists");
      for (let i = 0; i < map.count; i += 1) {
        const size = sizes[sample];
        const duration = durations[sample];
        check(size !== undefined && duration !== undefined, "subtitle sample size and time exist");
        for (const cue of boxes(offset, offset + size).filter((box) => box.type === "vttc")) {
          const payload = child(cue, "payl");
          cues.push({
            startMs: time,
            endMs: time + duration,
            text: text(payload.start, payload.end),
          });
        }
        time += duration;
        offset += size;
        sample += 1;
      }
    }
    check(sample === count, "all subtitle samples parsed");
    tracks.push({ codec: entry.type, language, cues });
  }
  return tracks;
}

interface Element {
  id: number;
  start: number;
  end: number;
}
function webmSubtitles(data: Uint8Array): SubtitleTrack[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  function vint(at: number, strip: boolean) {
    const first = data[at];
    check(first !== undefined && first !== 0, "valid EBML integer");
    let length = 1;
    let mask = 128;
    while (!(first & mask)) {
      mask >>= 1;
      length += 1;
    }
    let value = strip ? first & (mask - 1) : first;
    for (let i = 1; i < length; i += 1) value = value * 256 + (data[at + i] ?? 0);
    return { value, length };
  }
  function elements(start: number, end: number): Element[] {
    const result: Element[] = [];
    while (start < end) {
      const id = vint(start, false);
      const size = vint(start + id.length, true);
      const body = start + id.length + size.length;
      const stop = body + size.value;
      check(stop <= end && stop >= body, "valid EBML element bounds");
      result.push({ id: id.value, start: body, end: stop });
      start = stop;
    }
    return result;
  }
  function children(parent: Element) {
    return elements(parent.start, parent.end);
  }
  function child(parent: Element, id: number) {
    const value = children(parent).find((entry) => entry.id === id);
    check(value, `EBML ${id.toString(16)} exists`);
    return value;
  }
  function integer(element: Element) {
    let value = 0;
    for (const byte of data.subarray(element.start, element.end)) value = value * 256 + byte;
    return value;
  }
  function text(element: Element) {
    return new TextDecoder().decode(data.subarray(element.start, element.end));
  }
  const segment = elements(0, data.length).find((entry) => entry.id === 0x18538067);
  check(segment, "WebM segment exists");
  const info = child(segment, 0x1549a966);
  const tickMs = integer(child(info, 0x2ad7b1)) / 1e6;
  const tracks = new Map<number, SubtitleTrack>();
  for (const entry of children(child(segment, 0x1654ae6b)).filter((value) => value.id === 0xae)) {
    if (integer(child(entry, 0x83)) !== 17) continue;
    tracks.set(integer(child(entry, 0xd7)), {
      codec: text(child(entry, 0x86)),
      language: text(child(entry, 0x22b59c)),
      cues: [],
    });
  }
  for (const cluster of children(segment).filter((entry) => entry.id === 0x1f43b675)) {
    const time = integer(child(cluster, 0xe7));
    for (const group of children(cluster).filter((entry) => entry.id === 0xa0)) {
      const block = child(group, 0xa1);
      const trackId = vint(block.start, true);
      const track = tracks.get(trackId.value);
      if (!track) continue;
      const startMs = (time + view.getInt16(block.start + trackId.length)) * tickMs;
      const duration = integer(child(group, 0x9b)) * tickMs;
      track.cues.push({
        startMs,
        endMs: startMs + duration,
        text: new TextDecoder().decode(data.subarray(block.start + trackId.length + 3, block.end)),
      });
    }
  }
  return [...tracks.values()];
}

export async function subtitles(blob: Blob, mp4: boolean) {
  const data = new Uint8Array(await blob.arrayBuffer());
  return mp4 ? mp4Subtitles(data) : webmSubtitles(data);
}
