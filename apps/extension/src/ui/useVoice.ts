import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { readVoiceJobs } from "../modules/voice/records.ts";
import { request } from "../shared/request.ts";
import {
  VoiceSampleSettingsSchema,
  voiceJobsKey,
  type VoiceError,
  type VoiceLocalJob,
  type VoiceSettings,
} from "../shared/voice.ts";
import { VOICE_PROBLEMS } from "./narrationError.ts";
import { usePreferences } from "./usePreferences.ts";
import { selectSampleScope } from "./voiceSamples.ts";

/** Run `read` when the page opens and again whenever the background says something changed. */
export function useRefreshOnChange(read: () => Promise<void>): void {
  useEffect(() => {
    const timer = setTimeout(() => void read(), 0);
    const changed = (raw: unknown) => {
      if (z.object({ target: z.literal("ui") }).safeParse(raw).success) void read();
      return false;
    };
    chrome.runtime.onMessage.addListener(changed);
    return () => {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(changed);
    };
  }, [read]);
}

/** The saved voice provider that speaks the lines. The key is never in it. */
export function useVoiceChoice(): {
  saved: VoiceSettings | null;
  sampleScope: string | null;
  loaded: boolean;
  /** The saved provider could not be read. That is not the same as none being saved. */
  failed: boolean;
  refresh: () => Promise<void>;
} {
  const [saved, setSaved] = useState<z.infer<typeof VoiceSampleSettingsSchema> | null>(null);
  const latest = useRef<number | null>(0);
  useEffect(() => {
    latest.current = 0;
    return () => {
      latest.current = null;
    };
  }, []);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    if (latest.current === null) return;
    const turn = ++latest.current;
    try {
      const current = await request(
        { target: "voice", type: "sample-settings" },
        VoiceSampleSettingsSchema.nullable(),
      );
      if (turn !== latest.current) return;
      selectSampleScope(current?.sampleScope ?? null);
      setSaved(current);
      setFailed(false);
    } catch {
      if (turn !== latest.current) return;
      selectSampleScope(null);
      setFailed(true);
    }
    setLoaded(true);
  }, []);
  useRefreshOnChange(refresh);

  return {
    saved,
    sampleScope: failed ? null : (saved?.sampleScope ?? null),
    loaded,
    failed,
    refresh,
  };
}

/** The intents to make a line's voice with the person's own provider, as the background keeps them. */
export function useVoiceJobs(recordingId: string, onFailure: () => void): VoiceLocalJob[] {
  const [jobs, setJobs] = useState<VoiceLocalJob[]>([]);
  useEffect(() => {
    let live = true;
    const read = () => {
      void readVoiceJobs(recordingId).then(
        (value) => {
          if (live) setJobs(value);
        },
        () => {
          if (live) onFailure();
        },
      );
    };
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && voiceJobsKey(recordingId) in changes) read();
    };
    read();
    chrome.storage.onChanged.addListener(changed);
    return () => {
      live = false;
      chrome.storage.onChanged.removeListener(changed);
    };
    // The failure callback only sets a message, so it is not a reason to read again.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [recordingId]);
  return jobs;
}

export interface VoiceProblem {
  text: string;
  /** The fix is in Settings, Voice. */
  fix: boolean;
}

/** The words for a voice problem: what failed, why, and what to do. `setup` is Settings' wording. */
export function useVoiceProblem() {
  const { t } = useTranslation("narration");
  const { t: p } = useTranslation("providers");
  const regional = usePreferences();
  return (
    code: VoiceError,
    context: { provider: string; model: string; lengthMs?: number | null },
    where: "line" | "setup" = "line",
  ): VoiceProblem => {
    const words = VOICE_PROBLEMS[code];
    const values = {
      provider: context.provider,
      name: context.provider,
      model: context.model,
      seconds: new Intl.NumberFormat(regional.formatLocale, { maximumFractionDigits: 1 }).format(
        (context.lengthMs ?? 0) / 1000,
      ),
    };
    const text =
      where === "setup" && "setup" in words
        ? p(words.setup, values)
        : words.from === "providers"
          ? p(words.key, values)
          : t(words.key, values);
    return { text, fix: words.fix };
  };
}
