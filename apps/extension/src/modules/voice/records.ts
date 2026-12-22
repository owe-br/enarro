import { VoiceLocalJobsSchema, voiceJobsKey, type VoiceLocalJob } from "../../shared/voice.ts";

/** The intents of one recording's own-provider voices. They hold no key and no words, so pages read them directly. */
export async function readVoiceJobs(recordingId: string): Promise<VoiceLocalJob[]> {
  const key = voiceJobsKey(recordingId);
  const values: Record<string, unknown> = await chrome.storage.local.get(key);
  return VoiceLocalJobsSchema.parse(values[key] ?? []);
}
