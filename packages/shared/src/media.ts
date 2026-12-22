// Header checks identify a container, not codecs, duration or full-file integrity.
export const MEDIA_HEADER_BYTES = 4096;

function ebmlInteger(
  bytes: Uint8Array,
  offset: number,
  keepMarker = false,
): { value: number; length: number } | null {
  const first = bytes[offset];
  if (!first) return null;
  let mask = 0x80;
  let length = 1;
  while (!(first & mask) && length <= 8) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > bytes.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i++) value = value * 256 + (bytes[offset + i] ?? 0);
  return Number.isSafeInteger(value) ? { value, length } : null;
}

export function mediaHeaderMatches(
  bytes: Uint8Array,
  mimeType: string,
  totalBytes: number,
): boolean {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < bytes.length) return false;
  if (mimeType === "video/mp4") {
    if (
      bytes.length < 16 ||
      bytes[4] !== 0x66 ||
      bytes[5] !== 0x74 ||
      bytes[6] !== 0x79 ||
      bytes[7] !== 0x70
    )
      return false;
    const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    return boxSize >= 16 && boxSize <= totalBytes;
  }
  if (mimeType !== "video/webm") return false;
  if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3)
    return false;
  const headerSize = ebmlInteger(bytes, 4);
  if (!headerSize) return false;
  let offset = 4 + headerSize.length;
  const end = offset + headerSize.value;
  if (end > bytes.length) return false;
  while (offset < end) {
    const id = ebmlInteger(bytes, offset, true);
    if (!id || id.length > 4) return false;
    offset += id.length;
    const size = ebmlInteger(bytes, offset);
    if (!size) return false;
    offset += size.length;
    if (offset + size.value > end) return false;
    if (id.value === 0x4282)
      return (
        size.value === 4 &&
        bytes[offset] === 0x77 &&
        bytes[offset + 1] === 0x65 &&
        bytes[offset + 2] === 0x62 &&
        bytes[offset + 3] === 0x6d
      );
    offset += size.value;
  }
  return false;
}
