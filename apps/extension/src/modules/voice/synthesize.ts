import { listModels } from "@providerkit/core";
import {
  listDeepgramVoices,
  listElevenLabsModels,
  listElevenLabsVoices,
} from "@providerkit/core/speech";
import { keepAwake } from "../../lib/keepalive.ts";
import { VOICE_NAME_MAX } from "../../shared/narration.ts";
import { validEndpoint } from "../../shared/providers.ts";
import { originPermission } from "../browser/safety.ts";
import { savedConnection } from "../agent/connection.ts";
import { sha256Hex } from "../../lib/sha256.ts";
import {
  VOICE_SAMPLE_TIMEOUT_MS,
  VoiceAudioSchema,
  VoiceListSchema,
  VoiceModelsSchema,
  voiceError,
  voiceOrigin,
  voiceSecrets,
  type OffscreenVoiceRequest,
  type ListedVoiceProvider,
  type VoiceAudio,
  type VoiceConnection,
  type VoiceEntry,
  type VoiceError,
  type VoiceJobRequest,
  type VoiceModelEntry,
  type VoiceRequest,
  type VoiceSettings,
} from "../../shared/voice.ts";
import {
  chooseVoice,
  chooseVoiceModel,
  copyGoogleKey,
  forgetVoice,
  readVoice,
  saveVoiceConnection,
  voiceSampleSettings,
  voiceSettings,
} from "./connection.ts";
import { voiceFailure } from "./offscreen.ts";

const VOICE_MODELS_TIMEOUT_MS = 10_000;

/**
 * A failed voice list, in the same closed codes. Listing is free, so nothing here may say a try
 * could still bill: a lost or slow answer is a server that could not be reached.
 */
function listFailure(cause: unknown): VoiceError {
  const code = voiceFailure(cause);
  return code === "voice-lost" || code === "voice-stopped" ? "voice-unreachable" : code;
}

/** The languages Enarro speaks. Deepgram lists voices for some twenty more. */
const SPOKEN = /^(?:en|pt|es)(?:-|$)/;

/** The live voices of one provider, in the shape pages read. */
async function listVoices(provider: ListedVoiceProvider, apiKey: string): Promise<VoiceEntry[]> {
  const voices =
    provider === "elevenlabs"
      ? await listElevenLabsVoices({ apiKey })
      : (await listDeepgramVoices({ apiKey }))
          .filter((voice) => voice.languages.some((language) => SPOKEN.test(language)))
          .map(({ sampleUrl: previewUrl, languages, ...voice }) => {
            // "pt, pt-BR" says no more than "pt-BR".
            const regional = languages.filter((language) => language.includes("-"));
            return { ...voice, previewUrl, languages: regional.length ? regional : languages };
          })
          .toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    voices
      // A cut id would name another voice, or none: leave it out.
      .filter((voice) => voice.id.length <= VOICE_NAME_MAX)
      .slice(0, 500)
      .map(({ id, name, languages, previewUrl }) => ({
        id,
        name: name.slice(0, VOICE_NAME_MAX),
        languages: languages.slice(0, 64).map((language) => language.slice(0, 16)),
        ...(previewUrl ? { previewUrl } : {}),
      }))
  );
}

export interface VoiceHost {
  /** Make sure the offscreen page exists. Nothing is sent yet, so a failure here costs nothing. */
  prepare: () => Promise<void>;
  /** Send one command to the offscreen page and return what it answers. */
  call: (command: OffscreenVoiceRequest["command"]) => Promise<unknown>;
  /** Is the offscreen page in the middle of a call? False when there is no page. */
  busy: () => Promise<boolean>;
  /** Tell open pages that the saved connection changed. */
  notify: () => void;
}

/** The messages createVoice answers. The ones about a line are createVoiceJobs'. */
type SettingsRequest = Exclude<VoiceRequest, VoiceJobRequest>;

/** The background side of voice: check, read the slot, send ONE request, and never repeat it. */
export function createVoice(host: VoiceHost) {
  // The connection of each request that is on its way to the offscreen page. The command names the
  // request and the page asks for the connection: a runtime message reaches every open extension
  // page, and the key must not be in it.
  const waiting = new Map<string, VoiceConnection>();

  /**
   * The one request. Chrome's access to the provider and the words are checked first, then a single
   * command goes to the offscreen page. A closed port or a restart reads as a lost reply: the
   * request may have gone out, so it is never sent again.
   */
  async function send(
    connection: VoiceConnection,
    text: string,
    options: {
      requestId: string;
      voice?: string;
      timeoutMs: number;
      /** The last look, once the offscreen page exists. It throws when the request is no longer wanted. */
      beforeSending?: () => Promise<void>;
    },
  ): Promise<VoiceAudio> {
    if (
      !(await chrome.permissions.contains({
        origins: [originPermission(voiceOrigin(connection))],
      }))
    )
      throw new Error("voice-permission");
    // A key pasted into the words would go to the provider with them.
    if (voiceSecrets(connection).some((secret) => text.includes(secret)))
      throw new Error("voice-secret");
    await host.prepare();
    await options.beforeSending?.();
    waiting.set(options.requestId, connection);
    let answer: unknown;
    try {
      answer = await host.call({
        type: "synthesize",
        requestId: options.requestId,
        text,
        ...(options.voice === undefined ? {} : { voice: options.voice }),
        timeoutMs: options.timeoutMs,
      });
    } catch (cause) {
      // A code from the offscreen page is exact. A closed port or a restart is not.
      const code = voiceError(cause);
      throw new Error(code === "voice-unavailable" ? "voice-lost" : code);
    } finally {
      waiting.delete(options.requestId);
    }
    const audio = VoiceAudioSchema.safeParse(answer);
    // The provider answered, so a reply that is not a file name, a format and a size is a lost one.
    if (!audio.success) throw new Error("voice-lost");
    return audio.data;
  }

  /** The connection of one waiting request, handed to the offscreen page once. Null when none waits. */
  function lend(requestId: string): VoiceConnection | null {
    const connection = waiting.get(requestId) ?? null;
    waiting.delete(requestId);
    return connection;
  }

  /** Ask the offscreen page to stop this request. Nothing happens when it is not running. */
  async function stop(requestId: string): Promise<void> {
    await host.call({ type: "stop", requestId });
  }

  async function handle(
    message: SettingsRequest,
  ): Promise<VoiceSettings | VoiceAudio | VoiceEntry[] | VoiceModelEntry[] | null> {
    switch (message.type) {
      case "sample-settings":
        return voiceSampleSettings();
      case "settings":
        return voiceSettings();
      case "save-connection":
        await saveVoiceConnection(message.connection, message.remember);
        host.notify();
        return voiceSettings();
      case "use-google-key":
        if (!(await copyGoogleKey(message, message.remember))) throw new Error("voice-unavailable");
        host.notify();
        return voiceSettings();
      case "choose-voice":
        if (!(await chooseVoice(message.voice, message.label)))
          throw new Error("voice-not-connected");
        host.notify();
        return voiceSettings();
      case "choose-model":
        if (!(await chooseVoiceModel(message.model))) throw new Error("voice-not-connected");
        host.notify();
        return voiceSettings();
      case "models": {
        const saved = await readVoice();
        const provider = message.provider ?? saved?.connection.provider;
        if (!provider) throw new Error("voice-not-connected");
        const baseUrl =
          provider === "custom"
            ? (message.baseUrl?.trim() ??
              (saved?.connection.provider === "custom" ? saved.connection.baseUrl : ""))
            : undefined;
        if (provider === "custom" && (!baseUrl || !validEndpoint(baseUrl)))
          throw new Error("voice-rejected");
        let apiKey = message.apiKey?.trim() ?? "";
        if (!apiKey) {
          if (provider === "google" && message.useGoogleKey) {
            const ai = await savedConnection("google");
            apiKey = ai && "apiKey" in ai ? ai.apiKey : "";
          } else if (
            saved?.connection.provider === provider &&
            (saved.connection.provider !== "custom" || saved.connection.baseUrl === baseUrl)
          ) {
            apiKey = saved.connection.apiKey;
          }
        }
        if (provider !== "custom" && !apiKey) throw new Error("voice-not-connected");
        const origin = voiceOrigin({
          provider,
          ...(baseUrl === undefined ? {} : { baseUrl }),
        });
        if (!(await chrome.permissions.contains({ origins: [originPermission(origin)] })))
          throw new Error("voice-permission");
        try {
          if (provider === "elevenlabs") {
            const models = await listElevenLabsModels({ apiKey });
            return VoiceModelsSchema.parse(
              models.slice(0, 200).map((item) => ({
                id: item.id.slice(0, 160),
                ...(item.name && item.name !== item.id ? { name: item.name.slice(0, 160) } : {}),
              })),
            );
          }
          const models =
            provider === "google"
              ? await listModels({
                  preset: "google",
                  apiKey,
                  modality: "speech",
                  timeoutMs: VOICE_MODELS_TIMEOUT_MS,
                })
              : await listModels({
                  baseUrl,
                  ...(apiKey ? { apiKey } : {}),
                  modality: "all",
                  timeoutMs: VOICE_MODELS_TIMEOUT_MS,
                });
          return VoiceModelsSchema.parse(
            models.slice(0, 200).map((item) => ({
              id: item.id.slice(0, 160),
              ...(item.name ? { name: item.name.slice(0, 160) } : {}),
            })),
          );
        } catch (cause) {
          throw new Error(listFailure(cause));
        }
      }
      case "voices": {
        // The key typed in the form, or the saved one. It goes to its provider and nowhere else.
        const { provider } = message;
        const saved = await readVoice();
        const apiKey =
          message.apiKey ??
          (saved?.connection.provider === provider ? saved.connection.apiKey : undefined);
        if (!apiKey) throw new Error("voice-not-connected");
        const origins = [originPermission(voiceOrigin({ provider }))];
        if (!(await chrome.permissions.contains({ origins }))) throw new Error("voice-permission");
        try {
          return VoiceListSchema.parse(await listVoices(provider, apiKey));
        } catch (cause) {
          throw new Error(listFailure(cause));
        }
      }
      case "forget":
        await forgetVoice();
        host.notify();
        return null;
      case "sample": {
        const saved = await readVoice();
        if (!saved) throw new Error("voice-not-connected");
        if (
          saved.connection.voice !== message.voice ||
          (await sha256Hex(saved.id)) !== message.sampleScope
        )
          throw new Error("voice-changed");
        // The worker stays awake for the wait, so a slow reply does not end it.
        const stopAwake = keepAwake();
        try {
          return await send(saved.connection, message.text, {
            requestId: crypto.randomUUID(),
            timeoutMs: VOICE_SAMPLE_TIMEOUT_MS,
            beforeSending: async () => {
              const now = await readVoice();
              if (now?.id !== saved.id || now.connection.voice !== message.voice)
                throw new Error("voice-changed");
            },
          });
        } finally {
          stopAwake();
        }
      }
    }
  }

  return { handle, send, stop, lend, busy: host.busy };
}
