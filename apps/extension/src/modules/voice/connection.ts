import { slot, type Area } from "../../lib/slot.ts";
import {
  VOICE_SLOT_KEY,
  StoredVoiceSchema,
  VoiceConnectionSchema,
  voiceModel,
  voiceSecrets,
  type VoiceConnection,
  type VoiceDraft,
  type VoiceSettings,
} from "../../shared/voice.ts";
import { savedConnection } from "../agent/connection.ts";
import { sha256Hex } from "../../lib/sha256.ts";

// The same storage rules as the AI slot (lib/slot.ts), in a slot of its own: the AI may be a
// plan sign-in, and speech needs a key even then.
const voice = slot(VOICE_SLOT_KEY, StoredVoiceSchema);

/** The saved connection and its id. The id changes on every save, so a call can tell it moved on. */
export async function readVoice(): Promise<{ id: string; connection: VoiceConnection } | null> {
  const found = await voice.read();
  if (!found) return null;
  const { id, ...connection } = found.value;
  return { id, connection };
}

function settingsOf(connection: VoiceConnection, area: Area): VoiceSettings {
  return {
    provider: connection.provider,
    model: voiceModel(connection),
    voice: connection.voice,
    ...(connection.provider === "custom" ? { baseUrl: connection.baseUrl } : {}),
    ...("voiceLabel" in connection && connection.voiceLabel
      ? { voiceLabel: connection.voiceLabel }
      : {}),
    hasKey: connection.apiKey !== "",
    remembered: area === "local",
  };
}

/** The only view of the slot a page gets. */
export async function voiceSettings(): Promise<VoiceSettings | null> {
  const found = await voice.read();
  return found && settingsOf(found.value, found.area);
}

/** Read the public settings and their sample scope from the same snapshot. */
export async function voiceSampleSettings() {
  const found = await voice.read();
  return (
    found && {
      ...settingsOf(found.value, found.area),
      sampleScope: await sha256Hex(found.value.id),
    }
  );
}

/**
 * The key a draft without one keeps: the saved key of the same provider, and for another server of
 * the same address. A key never moves to an address the person did not save it for.
 */
async function keptKey(draft: VoiceDraft): Promise<string> {
  const saved = (await voice.read())?.value;
  if (saved?.provider !== draft.provider) return "";
  if (saved.provider === "custom" && draft.provider === "custom" && saved.baseUrl !== draft.baseUrl)
    return "";
  return saved.apiKey;
}

export async function saveVoiceConnection(draft: VoiceDraft, remember: boolean): Promise<void> {
  const apiKey = draft.apiKey ?? (await keptKey(draft));
  await voice.save(
    { ...VoiceConnectionSchema.parse({ ...draft, apiKey }), id: crypto.randomUUID() },
    remember,
  );
}

/**
 * The voice of the stored connection, in the area it came from. False when nothing is stored. An
 * ElevenLabs or Deepgram voice is an id; its name from the provider's list is kept beside it.
 */
export async function chooseVoice(name: string, label?: string): Promise<boolean> {
  const found = await voice.read();
  if (!found) return false;
  const next = { ...found.value, voice: name };
  // A name belongs to one voice: another voice without its name drops the old one.
  if (next.provider === "elevenlabs" || next.provider === "deepgram") {
    if (label) next.voiceLabel = label;
    else delete next.voiceLabel;
  }
  // The id stays: the same connection, with another voice.
  await voice.replace(StoredVoiceSchema.parse(next), found.area);
  return true;
}

/**
 * Change the saved voice provider's model in place, keeping its key and storage area. A fresh save
 * id clears cached voice samples recorded on the previous model.
 */
export async function chooseVoiceModel(model: string): Promise<boolean> {
  const found = await voice.read();
  if (!found) return false;
  await voice.replace(
    StoredVoiceSchema.parse({ ...found.value, model, id: crypto.randomUUID() }),
    found.area,
  );
  return true;
}

/**
 * Copy the Google key saved for the AI into the voice slot, once, whichever AI is in use. The copy
 * keeps one storage shape and does not follow the AI's key when the person changes it later.
 */
export async function copyGoogleKey(
  choice: { model: string; voice: string },
  remember: boolean,
): Promise<boolean> {
  const ai = await savedConnection("google");
  if (!ai || !("apiKey" in ai) || !ai.apiKey) return false;
  await saveVoiceConnection(
    VoiceConnectionSchema.parse({
      provider: "google",
      apiKey: ai.apiKey,
      model: choice.model,
      voice: choice.voice,
    }),
    remember,
  );
  return true;
}

export async function forgetVoice(): Promise<void> {
  await voice.forget();
}

/** What the AI must never see or repeat. Empty when no voice key is stored. */
export async function storedVoiceSecrets(): Promise<string[]> {
  const saved = await readVoice();
  return saved ? voiceSecrets(saved.connection) : [];
}
