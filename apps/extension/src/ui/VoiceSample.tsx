import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "@enarro/shared";
import { NarrationVoiceSchema, type NarrationVoice } from "@enarro/shared/narration";
import { Icon } from "./Icon.tsx";

// Google's own word for each prebuilt voice, so 30 star names say something before you listen.
const STYLES = {
  Zephyr: "bright",
  Puck: "upbeat",
  Charon: "informative",
  Kore: "firm",
  Fenrir: "excitable",
  Leda: "youthful",
  Orus: "firm",
  Aoede: "breezy",
  Callirrhoe: "easygoing",
  Autonoe: "bright",
  Enceladus: "breathy",
  Iapetus: "clear",
  Umbriel: "easygoing",
  Algieba: "smooth",
  Despina: "smooth",
  Erinome: "clear",
  Algenib: "gravelly",
  Rasalgethi: "informative",
  Laomedeia: "upbeat",
  Achernar: "soft",
  Alnilam: "firm",
  Schedar: "even",
  Gacrux: "mature",
  Pulcherrima: "forward",
  Achird: "friendly",
  Zubenelgenubi: "casual",
  Vindemiatrix: "gentle",
  Sadachbia: "lively",
  Sadaltager: "knowledgeable",
  Sulafat: "warm",
} as const satisfies Record<NarrationVoice, string>;

/**
 * The sample that ships with Enarro for a Gemini voice: the same sentence in every voice, in the
 * video's language (scripts/voice-samples.ts). No account, key or request. Other voices have none.
 */
export function voiceSampleUrl(voice: string, language: Language): string | null {
  const known = NarrationVoiceSchema.safeParse(voice);
  return known.success
    ? chrome.runtime.getURL(`voice-samples/${language}/${known.data}.ogg`)
    : null;
}

/** "Kore · firm" for a Gemini voice, the name alone for any other. */
export function useVoiceOptionLabel(): (voice: string) => string {
  const { t } = useTranslation("providers");
  return (voice) => {
    const known = NarrationVoiceSchema.safeParse(voice);
    return known.success ? `${voice} · ${t(`voiceStyle_${STYLES[known.data]}`)}` : voice;
  };
}

/** One sample plays at a time on a page: the next one stops it. */
export function useVoiceSample() {
  const player = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  useEffect(() => () => player.current?.pause(), []);
  const stop = useCallback(() => {
    player.current?.pause();
    setPlaying(null);
  }, []);
  const play = useCallback((url: string | null) => {
    if (!url) return;
    const audio = (player.current ??= new Audio());
    audio.onended = () => setPlaying(null);
    audio.onerror = () => setPlaying(null);
    audio.pause();
    audio.src = url;
    setPlaying(url);
    void audio.play().catch(() => setPlaying(null));
  }, []);
  return { play, stop, playing };
}

/**
 * Play or stop a voice's sample, if it has one. It plays on its own when the person picks the
 * voice. `name` is the voice as the person reads it.
 */
export function VoiceSampleButton({
  url,
  name,
  sample,
}: {
  url: string | null;
  name: string;
  sample: ReturnType<typeof useVoiceSample>;
}) {
  const { t } = useTranslation("providers");
  if (!url) return null;
  const playing = sample.playing === url;
  const label = t(playing ? "voiceSampleStop" : "voiceSamplePlay", { voice: name });
  return (
    <button
      type="button"
      className="secondary icon-button voice-sample-button"
      aria-label={label}
      title={label}
      aria-pressed={playing}
      onClick={() => (playing ? sample.stop() : sample.play(url))}
    >
      <Icon name={playing ? "square" : "volume2"} size={18} />
    </button>
  );
}
