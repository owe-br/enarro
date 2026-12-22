import { ProviderError } from "@providerkit/core";
import type { z } from "zod";
import {
  createDeepgramSpeechProvider,
  createElevenLabsSpeechProvider,
  createSpeechProvider,
  type FetchLike,
  type SpeechProvider,
  type SpeechResult,
} from "@providerkit/core/speech";
import { NARRATION_MAX_IMPORT_BYTES } from "../../shared/narration.ts";
import {
  SynthesizeCommandSchema,
  VoiceAudioSchema,
  VoiceErrorSchema,
  VoiceFormatSchema,
  voiceFormat,
  voiceModel,
  type VoiceAudio,
  type VoiceConnection,
  type VoiceError,
  type VoiceFormat,
} from "../../shared/voice.ts";
import { discardOldVoiceFiles, writeVoiceFile } from "./files.ts";

// A reply that came whole but is not audio, or was cut short. The provider billed it.
const BAD_AUDIO = new Set(["bad_audio", "empty_audio", "incomplete", "response_too_large"]);

/**
 * The closed code for anything a call throws. The provider's own words never get past here: they
 * can echo the text that was sent, and an error can carry the key. A network failure before any
 * answer came (`answered` false) is a server that could not be reached, which is not the same as a
 * reply that was cut off.
 */
export function voiceFailure(cause: unknown, answered = true): VoiceError {
  if (!(cause instanceof ProviderError)) {
    const ours = VoiceErrorSchema.safeParse(cause instanceof Error ? cause.message : "");
    if (ours.success) return ours.data;
  }
  const error = ProviderError.from("voice", cause);
  if (error.code && BAD_AUDIO.has(error.code)) return "voice-bad-audio";
  if (error.code === "voice_not_found") return "voice-unknown-voice";
  switch (error.kind) {
    case "aborted":
      return "voice-stopped";
    case "auth":
    case "entitlement":
      return "voice-key-refused";
    case "rate":
    case "quota":
      return "voice-limit";
    case "model":
      return "voice-model";
    case "content":
      return "voice-content";
    case "context":
    case "invalid":
      return "voice-rejected";
    case "network":
      return answered ? "voice-lost" : "voice-unreachable";
    case "timeout":
    case "overload":
    case "unknown":
      return "voice-lost";
  }
}

/** A fetch that notes when the provider's headers arrive, so a failure before that is told apart. */
function watched(base: FetchLike, progress: { answered: boolean }): FetchLike {
  return async (input, init) => {
    const response = await base(input, init);
    progress.answered = true;
    return response;
  };
}

function speechFor(
  connection: VoiceConnection,
  timeoutMs: number,
  fetchImpl: FetchLike,
): SpeechProvider {
  const shared = {
    apiKey: connection.apiKey,
    model: voiceModel(connection),
    voice: connection.voice,
    format: voiceFormat(connection.provider),
    maxAudioBytes: NARRATION_MAX_IMPORT_BYTES,
    timeoutMs,
    fetchImpl,
  };
  switch (connection.provider) {
    case "google":
      return createSpeechProvider("google", shared);
    case "custom":
      return createSpeechProvider("openai", { ...shared, baseUrl: connection.baseUrl });
    case "elevenlabs":
      return createElevenLabsSpeechProvider(shared);
    case "deepgram":
      return createDeepgramSpeechProvider(shared);
  }
}

function containerOf(result: SpeechResult): VoiceFormat {
  const format = VoiceFormatSchema.safeParse(result.format);
  if (!format.success) throw new Error("voice-bad-audio");
  return format.data;
}

interface VoiceFiles {
  save: (bytes: Uint8Array, format: VoiceFormat) => Promise<VoiceAudio>;
  prune: () => Promise<void>;
}

/** The ids of stopped requests that had not started yet. Old ones fall out. */
const STOPPED_KEPT = 16;

/**
 * Lives in the offscreen page, which Chrome keeps while a slow provider answers. The service worker
 * would be ended after 30 seconds of waiting. One call at a time, one request per call. The command
 * names the request; the connection (and its key) is asked for from the background by that name,
 * lives only in this call's arguments, and is gone when the call ends. Stop names the request too:
 * it closes that request's connection, or refuses that request if it has not started.
 */
export function createVoiceOwner(options: {
  /** Ask the background for the connection of one request. It answers once. */
  connection: (requestId: string) => Promise<VoiceConnection>;
  fetchImpl?: FetchLike;
  files?: VoiceFiles;
}) {
  const files = options.files ?? { save: writeVoiceFile, prune: discardOldVoiceFiles };
  let active: { requestId: string; controller: AbortController } | null = null;
  const stopped = new Set<string>();

  async function synthesize(raw: z.input<typeof SynthesizeCommandSchema>): Promise<VoiceAudio> {
    const { requestId, text, voice, timeoutMs } = SynthesizeCommandSchema.parse(raw);
    if (active) throw new Error("voice-busy");
    const mine = { requestId, controller: new AbortController() };
    active = mine;
    try {
      if (stopped.delete(requestId)) throw new Error("voice-stopped");
      await files.prune().catch(() => undefined);
      const progress = { answered: false };
      let speech: SpeechProvider;
      try {
        const connection = await options.connection(requestId);
        speech = speechFor(connection, timeoutMs, watched(options.fetchImpl ?? fetch, progress));
      } catch {
        // Nothing was sent.
        throw new Error("voice-unavailable");
      }
      let result: SpeechResult;
      try {
        // A Stop that came while the connection was on its way is already on this signal, and the
        // kit starts no request for a signal that is aborted (the Stop tests check it).
        result = await speech.synthesize({
          text,
          ...(voice === undefined ? {} : { voice }),
          signal: mine.controller.signal,
        });
      } catch (cause) {
        throw new Error(voiceFailure(cause, progress.answered));
      }
      const format = containerOf(result);
      let audio: VoiceAudio;
      try {
        audio = await files.save(result.bytes, format);
      } catch {
        // The provider answered, so it may have billed, but the audio could not be kept.
        throw new Error("voice-lost");
      }
      return VoiceAudioSchema.parse(audio);
    } finally {
      active = null;
    }
  }

  /** Stop closes the connection of that request, or refuses it if it has not started. */
  function stop(requestId: string): null {
    if (active?.requestId === requestId) {
      active.controller.abort();
      return null;
    }
    stopped.add(requestId);
    const oldest = stopped.size > STOPPED_KEPT ? stopped.values().next() : null;
    if (oldest && !oldest.done) stopped.delete(oldest.value);
    return null;
  }

  return { synthesize, stop, busy: () => active !== null };
}
