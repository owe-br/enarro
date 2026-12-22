import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { connectionOrigin, ProviderSettingsSchema } from "../shared/agent.ts";
import { googleStartModel, PROVIDERS } from "../shared/providers.ts";
import { request } from "../shared/request.ts";
import { SignInModelSchema } from "../shared/sign-in.ts";
import { GOOGLE_DEFAULT_VOICE, GOOGLE_SPEECH_MODEL, VoiceSettingsSchema } from "../shared/voice.ts";
import { originPermission } from "../modules/browser/safety.ts";
import type { Run } from "./AiSetup.tsx";
import { Icon } from "./Icon.tsx";

/**
 * The first AI: one Google key plans the videos and reads the voice-over. Reading the live model
 * list proves the key works and picks the model, so there is only one field to fill.
 */
export function GoogleStart({
  busy,
  run,
  onSaved,
  onOther,
}: {
  busy: string | null;
  run: Run;
  onSaved: () => Promise<void>;
  onOther: () => void;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [apiKey, setApiKey] = useState("");
  const [remember, setRemember] = useState(false);
  // A new object each time, so pressing the button again brings focus back to the field.
  const [missing, setMissing] = useState<object | null>(null);
  useEffect(() => {
    if (missing) input.current?.focus();
  }, [missing]);
  const { name } = PROVIDERS.google;

  function save(): void {
    const key = apiKey.trim();
    if (!key) {
      setMissing({});
      return;
    }
    setMissing(null);
    void run(
      "save",
      async () => {
        // Permission first: the click's user gesture must reach Chrome's prompt.
        const origin = connectionOrigin({ provider: "google" });
        if (!(await chrome.permissions.request({ origins: [originPermission(origin)] })))
          throw new Error("browser-permission");
        const models = await request(
          { target: "agent", type: "models", provider: "google", apiKey: key },
          z.array(SignInModelSchema),
        );
        const model = googleStartModel(models.map((item) => item.id));
        if (!model) throw new Error("agent-models-failed");
        await request(
          {
            target: "agent",
            type: "save-connection",
            connection: { provider: "google", model, apiKey: key },
            remember,
          },
          ProviderSettingsSchema,
        );
        // The AI is ready either way. Without a voice, the editor asks for one when it is needed.
        await addVoice().catch(() => undefined);
        await onSaved();
        return t("aiSaved", { provider: name });
      },
      (code) => {
        if (code === "model-auth") return p("modelsKeyRefused", { name });
        if (code === "model-unavailable") return p("modelsNetwork", { name });
        if (code === "agent-models-failed") return p("modelsFailed", { name });
        return undefined;
      },
    );
  }

  /** The same key reads the lines aloud, unless the person already has a voice. */
  async function addVoice(): Promise<void> {
    const saved = await request(
      { target: "voice", type: "settings" },
      VoiceSettingsSchema.nullable(),
    );
    if (saved) return;
    await request(
      {
        target: "voice",
        type: "use-google-key",
        model: GOOGLE_SPEECH_MODEL,
        voice: GOOGLE_DEFAULT_VOICE,
        remember,
      },
      VoiceSettingsSchema,
    );
  }

  return (
    <form
      className="settings-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <p>{p("googleStart")}</p>
      <a
        className="button secondary"
        href={PROVIDERS.google.keyUrl}
        target="_blank"
        rel="noreferrer"
      >
        <Icon name="externalLink" size={18} />
        {p("googleStartGetKey")}
      </a>
      <div className="field">
        <label htmlFor={`${id}-key`}>{p("googleStartKey")}</label>
        <input
          ref={input}
          id={`${id}-key`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          aria-invalid={missing !== null || undefined}
          aria-describedby={missing ? `${id}-key-error` : undefined}
          onChange={(event) => setApiKey(event.target.value)}
        />
        {missing && (
          <p id={`${id}-key-error`} className="agent-field-error">
            {p("googleStartKeyRequired")}
          </p>
        )}
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={remember}
          onChange={(event) => setRemember(event.target.checked)}
        />
        <span>
          {t("aiRemember")}
          <span className="hint block">{t("aiRememberHint")}</span>
        </span>
      </label>
      <p className="hint">{p("googleStartData")}</p>
      <div className="actions">
        <button type="submit" disabled={busy !== null}>
          {busy === "save" ? p("googleStartChecking") : p("googleStartSave")}
        </button>
        <button type="button" className="quiet" disabled={busy !== null} onClick={onOther}>
          {p("useAnotherAi")}
        </button>
      </div>
    </form>
  );
}
