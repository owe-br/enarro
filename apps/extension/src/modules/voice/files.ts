import {
  VOICE_MIME,
  VoiceAudioSchema,
  type VoiceAudio,
  type VoiceFormat,
} from "../../shared/voice.ts";

// Audio a provider sent, between the page that asked for it and the page that decodes it.
// Messages carry the name, never the bytes.
const FOLDER = "voice";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

async function folder(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });
}

async function removeEntry(directory: FileSystemDirectoryHandle, name: string): Promise<void> {
  await directory.removeEntry(name).catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
  });
}

export async function writeVoiceFile(bytes: Uint8Array, format: VoiceFormat): Promise<VoiceAudio> {
  const directory = await folder();
  const name = `${crypto.randomUUID()}.${format}`;
  const writable = await (await directory.getFileHandle(name, { create: true })).createWritable();
  try {
    await writable.write(bytes.slice());
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    await removeEntry(directory, name).catch(() => undefined);
    throw error;
  }
  return VoiceAudioSchema.parse({ name, format, bytes: bytes.byteLength });
}

/** The audio in memory, so removing the file afterwards cannot cut a read short. */
export async function readVoiceFile(audio: VoiceAudio): Promise<Blob> {
  const { name, format, bytes } = VoiceAudioSchema.parse(audio);
  const file = await (await (await folder()).getFileHandle(name)).getFile();
  if (file.size !== bytes) throw new Error("voice-bad-audio");
  return new Blob([await file.arrayBuffer()], { type: VOICE_MIME[format] });
}

export async function discardVoiceFile(name: string): Promise<void> {
  await removeEntry(await folder(), VoiceAudioSchema.shape.name.parse(name));
}

/** A reply nobody picked up, because its page closed, does not stay forever. */
export async function discardOldVoiceFiles(now = Date.now()): Promise<void> {
  const directory = await folder();
  const expired: string[] = [];
  // Only files live here, and the list is read in full before anything is removed.
  for await (const name of directory.keys()) {
    const file = await (await directory.getFileHandle(name)).getFile();
    if (file.lastModified <= now - MAX_AGE_MS) expired.push(name);
  }
  for (const name of expired) await removeEntry(directory, name);
}
