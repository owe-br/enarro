import { useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "@enarro/shared";
import { usePreferences } from "./usePreferences.ts";
import { subscribeVoiceSamples, testedVoiceSample } from "./voiceSamples.ts";

/** This player has no provider or permission path. A different voice or video language gets no substitute. */
export function VoiceSampleReplay({
  scope,
  voice,
  language,
  autoPlayUrl,
}: {
  scope: string;
  voice: string;
  language: Language;
  autoPlayUrl?: string | undefined;
}) {
  const clip = useSyncExternalStore(subscribeVoiceSamples, () =>
    testedVoiceSample(scope, voice, language),
  );
  return clip ? (
    <SamplePlayer key={clip.url} {...clip} autoPlay={autoPlayUrl === clip.url} />
  ) : null;
}

function SamplePlayer({
  url,
  durationMs,
  autoPlay,
}: {
  url: string;
  durationMs: number;
  autoPlay: boolean;
}) {
  const { t: p } = useTranslation("providers");
  const { formatLocale } = usePreferences();
  const [status, setStatus] = useState<
    "voiceReadyToPlay" | "voicePlaying" | "voicePlayed" | "voiceReplayFailed"
  >("voiceReadyToPlay");
  const seconds = new Intl.NumberFormat(formatLocale, { maximumFractionDigits: 1 }).format(
    durationMs / 1000,
  );
  return (
    <div className="voice-sample">
      <strong>{p("voiceReplay")}</strong>
      <audio
        src={url}
        controls
        autoPlay={autoPlay}
        aria-label={p("voiceReplay")}
        onPlay={() => setStatus("voicePlaying")}
        onEnded={() => setStatus("voicePlayed")}
        onError={() => setStatus("voiceReplayFailed")}
        onPause={(event) => {
          if (!event.currentTarget.ended) setStatus("voiceReadyToPlay");
        }}
      />
      <p role="status" className="hint">
        {p(status, { seconds })}
      </p>
    </div>
  );
}
