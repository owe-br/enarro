// Runs inside Chrome for Testing for scripts/voice-samples.ts: WAV in, Ogg Opus out (base64).
import {
  ALL_FORMATS,
  BufferSource,
  BufferTarget,
  Conversion,
  Input,
  OggOutputFormat,
  Output,
} from "mediabunny";

window.encodeSample = async (wavBase64: string): Promise<string> => {
  const bytes = Uint8Array.from(atob(wavBase64), (char) => char.charCodeAt(0));
  const target = new BufferTarget();
  const conversion = await Conversion.init({
    input: new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) }),
    output: new Output({ format: new OggOutputFormat(), target }),
    audio: { codec: "opus", numberOfChannels: 1, sampleRate: 48_000, bitrate: 24_000 },
  });
  if (!conversion.isValid) throw new Error("This sample can't be encoded as Opus here.");
  await conversion.execute();
  if (!target.buffer) throw new Error("The encoder returned no file.");
  let binary = "";
  for (const byte of new Uint8Array(target.buffer)) binary += String.fromCharCode(byte);
  return btoa(binary);
};
