import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Language } from "@enarro/shared";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { AiSettingsSchema } from "../shared/agent.ts";
import { VOICE_NAME_MAX, VoiceNameSchema } from "../shared/narration.ts";
import { PROVIDERS, validEndpoint } from "../shared/providers.ts";
import { request } from "../shared/request.ts";
import {
  GOOGLE_DEFAULT_VOICE,
  GOOGLE_VOICE_NAMES,
  LISTED_VOICE_SITES,
  VOICE_PROVIDER_IDS,
  VoiceAudioSchema,
  VoiceConnectionSchema,
  VoiceDraftSchema,
  VoiceErrorSchema,
  VoiceListSchema,
  VoiceModelsSchema,
  VoiceSettingsSchema,
  listsVoices,
  voiceOrigin,
  voiceProviderName,
  voicesFor,
  type ListedVoiceProvider,
  type VoiceEntry,
  type VoiceModelEntry,
  type VoiceProvider,
  type VoiceSettings,
} from "../shared/voice.ts";
import { originPermission } from "../modules/browser/safety.ts";
import { clipDurationMs } from "../modules/narration/export.ts";
import { discardVoiceFile, readVoiceFile } from "../modules/voice/files.ts";
import { Icon } from "./Icon.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { VoiceSampleReplay } from "./VoiceSampleReplay.tsx";
import {
  VoiceSampleButton,
  useVoiceOptionLabel,
  useVoiceSample,
  voiceSampleUrl,
} from "./VoiceSample.tsx";
import { keepTestedVoiceSample, testedVoiceSample } from "./voiceSamples.ts";
import { usePreferences } from "./usePreferences.ts";
import {
  useRefreshOnChange,
  useVoiceChoice,
  useVoiceProblem,
  type VoiceProblem,
} from "./useVoice.ts";

interface Context {
  provider: string;
  model: string;
}
type Run = (name: string, context: Context, work: () => Promise<string | null>) => Promise<void>;

/** Whether a Google key is saved for the AI, whichever AI is in use. */
function useAiGoogleKey(): boolean {
  const [aiGoogleKey, setAiGoogleKey] = useState(false);
  const read = useCallback(async () => {
    try {
      const ai = await request({ target: "agent", type: "settings" }, AiSettingsSchema);
      setAiGoogleKey(ai.saved.some((item) => item.provider === "google" && item.hasKey));
    } catch {
      /* Only the shortcut to that key is missing; the form still takes one. */
    }
  }, []);
  useRefreshOnChange(read);
  return aiGoogleKey;
}

function voiceOptionName(provider: VoiceProvider, customLabel: string): string {
  return provider === "custom" ? customLabel : voiceProviderName({ provider });
}

/** The provider that reads the lines aloud. Works in both side panel and library. */
export function VoiceSetup() {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const voiceProblem = useVoiceProblem();
  const id = useId();
  const { saved, sampleScope, loaded, failed, refresh } = useVoiceChoice();
  const aiGoogleKey = useAiGoogleKey();
  const [chosen, setChosen] = useState<VoiceProvider | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<VoiceProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run: Run = async (name, context, work) => {
    if (busy) return;
    setBusy(name);
    setProblem(null);
    setNotice(null);
    try {
      setNotice(await work());
      await refresh();
    } catch (cause) {
      const code = VoiceErrorSchema.safeParse(cause instanceof Error ? cause.message : "");
      setProblem(
        code.success
          ? name === "sample" && code.data === "voice-changed"
            ? { text: p("voiceTestChanged"), fix: false }
            : voiceProblem(code.data, context, "setup")
          : // A sample whose answer never came back may still have been billed. Saving has its own plain line.
            name === "sample"
            ? voiceProblem("voice-lost", context, "setup")
            : name === "save" || name === "copy"
              ? { text: t("aiSaveFailed"), fix: false }
              : voiceProblem("voice-unavailable", context, "setup"),
      );
    } finally {
      setBusy(null);
    }
  };

  // A Google key saved for the AI can speak too, so a first voice starts there.
  const provider: VoiceProvider | "" =
    chosen ?? saved?.provider ?? (loaded && !failed && aiGoogleKey ? "google" : "");
  const current = provider !== "" && saved?.provider === provider ? saved : null;

  function chooseProvider(next: VoiceProvider): void {
    setChosen(next);
    setEditing(false);
    setProblem(null);
    setNotice(null);
  }

  function connected(): void {
    setChosen(null);
    setEditing(false);
  }

  return (
    <div className="stack">
      {failed && (
        <div role="alert" className="feedback error">
          <p>{p("voiceReadFailed")}</p>
        </div>
      )}

      {!failed && (
        <>
          {loaded && !saved && <p>{p("voiceNone")}</p>}
          <div className="field">
            <label htmlFor={`${id}-provider`}>{t("aiProvider")}</label>
            <select
              id={`${id}-provider`}
              name="voice-provider"
              value={provider}
              onChange={(event) => {
                const next = VOICE_PROVIDER_IDS.find((item) => item === event.target.value);
                if (next) chooseProvider(next);
              }}
            >
              {provider === "" && (
                <option value="" disabled>
                  {p("chooseProvider")}
                </option>
              )}
              {VOICE_PROVIDER_IDS.map((item) => (
                <option key={item} value={item}>
                  {voiceOptionName(item, p("voiceCustom"))}
                </option>
              ))}
            </select>
          </div>

          {provider !== "" &&
            (current && !editing ? (
              <VoiceReady
                key={current.provider}
                saved={current}
                sampleScope={sampleScope}
                busy={busy}
                run={run}
                onChange={() => {
                  setProblem(null);
                  setNotice(null);
                  setEditing(true);
                }}
                onChooseModel={(model) =>
                  void run("model", providerContext(current), async () => {
                    await request(
                      { target: "voice", type: "choose-model", model },
                      VoiceSettingsSchema,
                    );
                    return p("voiceModelChosen", { model });
                  })
                }
                onChoose={(voice, label) =>
                  void run("voice", providerContext(current), async () => {
                    await request(
                      {
                        target: "voice",
                        type: "choose-voice",
                        voice,
                        ...(label === undefined ? {} : { label }),
                      },
                      VoiceSettingsSchema,
                    );
                    return p("voiceChosen");
                  })
                }
                onRemove={() =>
                  void run("forget", providerContext(current), async () => {
                    await request({ target: "voice", type: "forget" }, z.null());
                    setChosen(null);
                    return p("voiceRemoved");
                  })
                }
              />
            ) : (
              <VoiceForm
                key={`${provider}-${editing}`}
                provider={provider}
                saved={current}
                replaces={saved && saved.provider !== provider ? saved : null}
                aiGoogleKey={aiGoogleKey}
                busy={busy}
                run={run}
                onSaved={connected}
                onCancel={current ? () => setEditing(false) : undefined}
              />
            ))}
        </>
      )}

      {problem && (
        <div role="alert" className="feedback error">
          <p>{problem.text}</p>
          {problem.fix && current && (
            <div className="actions">
              <button
                type="button"
                className="secondary small"
                onClick={() => {
                  setProblem(null);
                  setEditing(true);
                }}
              >
                <Icon name="pencil" size={16} />
                {t("change")}
              </button>
            </div>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className="feedback">
          {notice}
        </p>
      )}
    </div>
  );
}

function providerContext(settings: VoiceSettings): Context {
  return { provider: voiceProviderName(settings), model: settings.model };
}

/** The fields Save can stop at, in the order an error focuses them. */
type Field = "baseUrl" | "apiKey" | "model" | "voice";

/** Set up or edit a Google Gemini, ElevenLabs, Deepgram or OpenAI-compatible speech provider. */
function VoiceForm({
  provider,
  saved,
  replaces,
  aiGoogleKey,
  busy,
  run,
  onSaved,
  onCancel,
}: {
  provider: VoiceProvider;
  saved: VoiceSettings | null;
  replaces: VoiceSettings | null;
  aiGoogleKey: boolean;
  busy: string | null;
  run: Run;
  onSaved: () => void;
  onCancel: (() => void) | undefined;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const voiceProblem = useVoiceProblem();
  const id = useId();
  const google = provider === "google";
  const listed = listsVoices(provider) ? provider : null;
  const custom = provider === "custom";
  // A Deepgram voice is its own model.
  const hasModel = provider !== "deepgram";
  const name = voiceProviderName({ provider });
  const [model, setModel] = useState(saved?.model ?? "");
  const [voice, setVoice] = useState(saved?.voice ?? (google ? GOOGLE_DEFAULT_VOICE : ""));
  const { language } = usePreferences();
  const sample = useVoiceSample();
  const voiceOption = useVoiceOptionLabel();
  const [voiceLabel, setVoiceLabel] = useState(saved?.voiceLabel);
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [useAiKey, setUseAiKey] = useState(google && aiGoogleKey && !saved?.hasKey);
  const [voicesReloadTick, setVoicesReloadTick] = useState(0);
  // Keys stay for the browser session unless the person chooses this device (PRODUCT.md). A key
  // already kept on this device stays there when they change it.
  const [remember, setRemember] = useState(saved?.remembered ?? false);
  // The field Save stopped at. Its error sits under it, and focus goes there once it shows.
  const [invalid, setInvalid] = useState<{ field: Field } | null>(null);
  useEffect(() => {
    if (invalid) document.getElementById(`${id}-${invalid.field}`)?.focus();
  }, [id, invalid]);
  const errorId = (field: Field) => (invalid?.field === field ? `${id}-${field}-error` : undefined);
  const keyHintId = `${id}-apiKey-hint`;
  const keyDescribedBy = [errorId("apiKey"), keyHintId].filter(Boolean).join(" ");
  const fieldError = (field: Field, text: string) =>
    invalid?.field === field && (
      <p id={errorId(field)} className="agent-field-error">
        {text}
      </p>
    );

  // A saved key stays when the field is left empty, for the same provider and, for another
  // server, the same address. The page never holds the saved key; the background keeps it.
  const trimmedBase = baseUrl.trim();
  const sameAddress = saved?.baseUrl === trimmedBase;
  const keepsKey = apiKey.trim() === "" && saved?.hasKey === true && (!custom || sameAddress);
  const canReuseGoogleKey = google && aiGoogleKey && useAiKey;

  async function loadModels(askChrome: boolean): Promise<VoiceModelEntry[]> {
    if (provider === "deepgram") return [];
    if (custom && !validEndpoint(trimmedBase)) throw new Error(t("aiAddressInvalid"));
    const draftKey = apiKey.trim();
    if (!custom && !draftKey && !keepsKey && !canReuseGoogleKey)
      throw new Error(t("aiKeyRequired"));
    const origin = voiceOrigin({
      provider,
      ...(custom ? { baseUrl: trimmedBase } : {}),
    });
    if (askChrome && !(await chrome.permissions.request({ origins: [originPermission(origin)] }))) {
      throw new Error(
        voiceProblem(
          "voice-permission",
          { provider: voiceProviderName({ provider, baseUrl: trimmedBase }), model },
          "setup",
        ).text,
      );
    }
    try {
      return await request(
        {
          target: "voice",
          type: "models",
          provider,
          ...(draftKey ? { apiKey: draftKey } : {}),
          ...(custom ? { baseUrl: trimmedBase } : {}),
          ...(canReuseGoogleKey ? { useGoogleKey: true } : {}),
        },
        VoiceModelsSchema,
      );
    } catch (cause) {
      const parsed = VoiceErrorSchema.safeParse(cause instanceof Error ? cause.message : "");
      const code = parsed.success ? parsed.data : "voice-unavailable";
      if (code === "voice-model")
        throw new Error(p("modelsFailed", { name: voiceOptionName(provider, p("voiceCustom")) }));
      throw new Error(
        voiceProblem(
          code,
          { provider: voiceProviderName({ provider, baseUrl: trimmedBase }), model },
          "setup",
        ).text,
      );
    }
  }

  function save(): void {
    const trimmedModel = model.trim();
    const trimmedVoice = voice.trim();
    if (canReuseGoogleKey) {
      if (!trimmedModel) {
        setInvalid({ field: "model" });
        return;
      }
      if (!VoiceNameSchema.safeParse(trimmedVoice).success) {
        setInvalid({ field: "voice" });
        return;
      }
      setInvalid(null);
      void run("copy", { provider: PROVIDERS.google.name, model: trimmedModel }, async () => {
        const granted = await chrome.permissions.request({
          origins: [originPermission(voiceOrigin({ provider: "google" }))],
        });
        if (!granted) throw new Error("voice-permission");
        await request(
          {
            target: "voice",
            type: "use-google-key",
            model: trimmedModel,
            voice: trimmedVoice,
            remember,
          },
          VoiceSettingsSchema,
        );
        onSaved();
        return p("voiceSavedNotice");
      });
      return;
    }

    const fields = {
      provider,
      voice: trimmedVoice,
      ...(hasModel ? { model: trimmedModel } : {}),
      ...(custom ? { baseUrl: trimmedBase } : {}),
      ...(listed && voiceLabel ? { voiceLabel } : {}),
    };
    const connection = keepsKey
      ? VoiceDraftSchema.safeParse(fields)
      : VoiceConnectionSchema.safeParse({ ...fields, apiKey: apiKey.trim() });
    if (!connection.success) {
      const field = connection.error.issues[0]?.path[0];
      // A new object each time, so pressing Save again brings focus back to the field.
      setInvalid({
        field: field === "apiKey" || field === "baseUrl" || field === "voice" ? field : "model",
      });
      return;
    }
    setInvalid(null);
    const context = { provider: voiceProviderName(connection.data), model: trimmedModel };
    void run("save", context, async () => {
      // Permission first: the click's user gesture must reach Chrome's prompt.
      const granted = await chrome.permissions.request({
        origins: [originPermission(voiceOrigin(connection.data))],
      });
      if (!granted) throw new Error("voice-permission");
      await request(
        { target: "voice", type: "save-connection", connection: connection.data, remember },
        VoiceSettingsSchema,
      );
      setApiKey("");
      onSaved();
      return p("voiceSavedNotice");
    });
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
      {custom && (
        <div className="field">
          <label htmlFor={`${id}-baseUrl`}>{t("aiAddress")}</label>
          <input
            id={`${id}-baseUrl`}
            type="url"
            inputMode="url"
            spellCheck={false}
            autoComplete="off"
            placeholder="https://api.example.com/v1"
            value={baseUrl}
            aria-invalid={invalid?.field === "baseUrl" || undefined}
            aria-describedby={errorId("baseUrl")}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          {fieldError("baseUrl", t("aiAddressInvalid"))}
        </div>
      )}

      {google && aiGoogleKey && (
        <label className="check">
          <input
            type="checkbox"
            checked={useAiKey}
            onChange={(event) => {
              setUseAiKey(event.target.checked);
              setInvalid(null);
            }}
          />
          <span>
            {p("voiceUseGoogleKey")}
            <span className="hint block">{p("voiceUseGoogleKeyHint")}</span>
          </span>
        </label>
      )}

      {!canReuseGoogleKey && (
        <div className="field">
          <label htmlFor={`${id}-apiKey`}>{custom ? t("aiKeyOptional") : t("aiKey")}</label>
          <input
            id={`${id}-apiKey`}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={apiKey}
            aria-invalid={invalid?.field === "apiKey" || undefined}
            aria-describedby={custom ? (saved?.hasKey ? keyHintId : undefined) : keyDescribedBy}
            onChange={(event) => setApiKey(event.target.value)}
          />
          {!custom && fieldError("apiKey", t("aiKeyRequired"))}
          {saved?.hasKey ? (
            <p id={keyHintId} className="hint">
              {!custom || sameAddress ? p("voiceKeyKept") : p("voiceKeyDropped")}
            </p>
          ) : (
            !custom && (
              <>
                <p id={keyHintId} className="hint">
                  {listed ? p("voiceKeyWhatListed", { provider: name }) : p("voiceKeyWhat")}
                </p>
                <a
                  className="text-action hint"
                  href={listed ? LISTED_VOICE_SITES[listed].keyUrl : PROVIDERS.google.keyUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  {listed ? p("voiceGetListedKey", { provider: name }) : p("voiceGetKey")}
                </a>
              </>
            )
          )}
        </div>
      )}

      {hasModel && (
        <div className="field">
          <label htmlFor={`${id}-model`}>{t("aiModel")}</label>
          <ModelPicker
            id={`${id}-model`}
            value={model}
            autoLoad={keepsKey}
            disabled={busy !== null}
            invalid={invalid?.field === "model"}
            describedBy={errorId("model")}
            hint={p("voiceModelLiveHint")}
            load={loadModels}
            onChange={setModel}
            onLoaded={
              listed
                ? () => {
                    // Loading models already granted access to the provider; load its voices too.
                    if (!voice.trim()) setVoicesReloadTick((tick) => tick + 1);
                  }
                : undefined
            }
          />
          {fieldError("model", t("aiModelRequired"))}
        </div>
      )}

      <div className="field">
        <label htmlFor={`${id}-voice`}>{p("voiceVoice")}</label>
        {listed ? (
          <>
            <ListedVoices
              id={`${id}-voice`}
              provider={listed}
              apiKey={apiKey.trim() || undefined}
              value={voice}
              label={voiceLabel}
              autoLoad={keepsKey}
              reloadTick={voicesReloadTick}
              invalid={invalid?.field === "voice"}
              describedBy={errorId("voice")}
              onPick={(next, label) => {
                setVoice(next);
                setVoiceLabel(label);
              }}
            />
            {fieldError("voice", p("voicePickFirst"))}
          </>
        ) : google ? (
          <>
            <div className="voice-pick">
              <input
                id={`${id}-voice`}
                list={`${id}-google-voices`}
                spellCheck={false}
                autoComplete="off"
                maxLength={VOICE_NAME_MAX}
                value={voice}
                placeholder={GOOGLE_DEFAULT_VOICE}
                aria-invalid={invalid?.field === "voice" || undefined}
                aria-describedby={errorId("voice")}
                onChange={(event) => {
                  setVoice(event.target.value);
                  // A whole name picked from the list plays its sample, as the select does.
                  sample.play(voiceSampleUrl(event.target.value, language));
                }}
              />
              <VoiceSampleButton
                url={voiceSampleUrl(voice, language)}
                name={voice}
                sample={sample}
              />
            </div>
            <datalist id={`${id}-google-voices`}>
              {GOOGLE_VOICE_NAMES.map((item) => (
                <option key={item} value={item} label={voiceOption(item)} />
              ))}
            </datalist>
            {fieldError("voice", p("voiceVoiceRequired"))}
          </>
        ) : (
          <>
            <input
              id={`${id}-voice`}
              spellCheck={false}
              autoComplete="off"
              maxLength={VOICE_NAME_MAX}
              value={voice}
              placeholder="voice-name"
              aria-invalid={invalid?.field === "voice" || undefined}
              aria-describedby={errorId("voice")}
              onChange={(event) => setVoice(event.target.value)}
            />
            {fieldError("voice", p("voiceVoiceRequired"))}
            <p className="hint">{p("voiceVoiceHint")}</p>
          </>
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
      <p className="hint">
        {google
          ? p("voiceDataGoogle")
          : listed
            ? p("voiceDataListed", { provider: name })
            : p("voiceDataCustom")}
      </p>
      {google && <p className="hint">{p("voiceFreeTier")}</p>}
      {provider === "deepgram" && <p className="hint">{p("voiceDeepgramUse")}</p>}
      {replaces && (
        <p className="hint">{p("voiceReplaces", { provider: voiceProviderName(replaces) })}</p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy !== null}>
          {busy === "save" || busy === "copy" ? t("saving") : t("aiSave")}
        </button>
        {onCancel && (
          <button type="button" className="quiet" onClick={onCancel}>
            {t("cancel")}
          </button>
        )}
      </div>
    </form>
  );
}

/** A saved voice: switch model or voice directly, and hear it say one short sentence. */
function VoiceReady({
  saved,
  sampleScope,
  busy,
  run,
  onChange,
  onChooseModel,
  onChoose,
  onRemove,
}: {
  saved: VoiceSettings;
  sampleScope: string | null;
  busy: string | null;
  run: Run;
  onChange: () => void;
  onChooseModel: (model: string) => void;
  onChoose: (voice: string, label?: string) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const voiceProblem = useVoiceProblem();
  const id = useId();
  const { language } = usePreferences();
  const sample = useVoiceSample();
  const voiceOption = useVoiceOptionLabel();
  const optionLabel = (voice: string, name: string) =>
    sampleScope && testedVoiceSample(sampleScope, voice, language)
      ? p("voiceWithSample", { voice: name })
      : name;

  async function loadSavedModels(askChrome: boolean): Promise<VoiceModelEntry[]> {
    const origin = voiceOrigin(saved);
    if (askChrome && !(await chrome.permissions.request({ origins: [originPermission(origin)] }))) {
      throw new Error(voiceProblem("voice-permission", providerContext(saved), "setup").text);
    }
    try {
      return await request({ target: "voice", type: "models" }, VoiceModelsSchema);
    } catch (cause) {
      const parsed = VoiceErrorSchema.safeParse(cause instanceof Error ? cause.message : "");
      const code = parsed.success ? parsed.data : "voice-unavailable";
      if (code === "voice-model")
        throw new Error(p("modelsFailed", { name: voiceProviderName(saved) }));
      throw new Error(voiceProblem(code, providerContext(saved), "setup").text);
    }
  }

  const googleCustomVoice =
    saved.provider === "google" && !GOOGLE_VOICE_NAMES.some((item) => item === saved.voice);

  return (
    <div className="stack">
      {saved.provider !== "deepgram" && (
        <div className="field">
          <label htmlFor={`${id}-model`}>{t("aiModel")}</label>
          <ModelPicker
            id={`${id}-model`}
            value={saved.model}
            autoLoad
            disabled={busy !== null}
            load={loadSavedModels}
            onChange={(next) => {
              if (!next.trim() || next === saved.model) return;
              onChooseModel(next);
            }}
          />
        </div>
      )}

      {listsVoices(saved.provider) && (
        <div className="field">
          <label htmlFor={`${id}-voice`}>{p("voiceVoice")}</label>
          <ListedVoices
            id={`${id}-voice`}
            provider={saved.provider}
            value={saved.voice}
            label={saved.voiceLabel}
            autoLoad
            optionLabel={optionLabel}
            disabled={busy !== null}
            onPick={onChoose}
          />
        </div>
      )}
      {saved.provider === "google" && (
        <div className="field">
          <label htmlFor={`${id}-voice`}>{p("voiceVoice")}</label>
          <div className="voice-pick">
            <select
              id={`${id}-voice`}
              value={saved.voice}
              disabled={busy !== null}
              onChange={(event) => {
                onChoose(event.target.value);
                sample.play(voiceSampleUrl(event.target.value, language));
              }}
            >
              {googleCustomVoice && (
                <option value={saved.voice}>{optionLabel(saved.voice, saved.voice)}</option>
              )}
              {GOOGLE_VOICE_NAMES.map((item) => (
                <option key={item} value={item}>
                  {optionLabel(item, voiceOption(item))}
                </option>
              ))}
            </select>
            <VoiceSampleButton
              url={voiceSampleUrl(saved.voice, language)}
              name={saved.voice}
              sample={sample}
            />
          </div>
        </div>
      )}
      {saved.provider === "custom" && (
        <p className="hint">
          {p("voiceVoice")}: <strong>{saved.voice}</strong>
        </p>
      )}
      <div className="actions">
        <button
          type="button"
          className="secondary small"
          disabled={busy !== null}
          onClick={onChange}
        >
          <Icon name="pencil" size={16} />
          {t("change")}
        </button>
        <button type="button" className="quiet small" disabled={busy !== null} onClick={onRemove}>
          {busy === "forget" ? t("pending") : t("remove")}
        </button>
      </div>
      {sampleScope && (
        <VoiceTest
          key={JSON.stringify([sampleScope, saved.voice, language])}
          scope={sampleScope}
          language={language}
          saved={saved}
          busy={busy}
          run={run}
        />
      )}
    </div>
  );
}

/** One short sentence in the video's language, spoken by the saved voice. Each press is one paid request. */
function VoiceTest({
  saved,
  scope,
  language,
  busy,
  run,
}: {
  saved: VoiceSettings;
  scope: string;
  language: Language;
  busy: string | null;
  run: Run;
}) {
  const { t: p } = useTranslation("providers");
  const [autoPlayUrl, setAutoPlayUrl] = useState<string>();
  const label = voiceProviderName(saved);
  const text = p("voiceSampleText", { lng: language });

  function tryVoice(): void {
    void run("sample", providerContext(saved), async () => {
      // Permission first: the click's user gesture must reach Chrome's prompt.
      const granted = await chrome.permissions.request({
        origins: [originPermission(voiceOrigin(saved))],
      });
      if (!granted) throw new Error("voice-permission");
      const file = await request(
        { target: "voice", type: "sample", text, sampleScope: scope, voice: saved.voice },
        VoiceAudioSchema,
      );
      let blob: Blob;
      let durationMs: number;
      try {
        blob = await readVoiceFile(file);
        durationMs = await clipDurationMs(blob);
      } catch {
        throw new Error("voice-bad-audio");
      } finally {
        await discardVoiceFile(file.name).catch(() => undefined);
      }
      setAutoPlayUrl(keepTestedVoiceSample(scope, saved.voice, language, blob, durationMs)?.url);
      return null;
    });
  }

  return (
    <div className="voice-sample">
      <VoiceSampleReplay
        scope={scope}
        voice={saved.voice}
        language={language}
        autoPlayUrl={autoPlayUrl}
      />
      <p className="hint">{p("voiceSays", { text })}</p>
      <p className="hint">
        {saved.provider === "google"
          ? p("voiceTryGoogle")
          : listsVoices(saved.provider)
            ? p("voiceTryListed", { provider: label })
            : p("voiceTryCustom", { host: label })}
      </p>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy !== null} onClick={tryVoice}>
          {busy === "sample" ? p("voiceAsking", { provider: label }) : p("voiceTry")}
        </button>
      </div>
    </div>
  );
}

/**
 * The live voices of ElevenLabs or Deepgram, the ones in the video's language first. Show voices
 * asks Chrome for the host on the click, then the background asks the provider with the key typed
 * above, or the saved one. The list holds names, ids and public samples only. Until it is loaded,
 * the saved voice shows by its name.
 */
function ListedVoices({
  id,
  provider,
  apiKey,
  value,
  label,
  autoLoad = false,
  reloadTick = 0,
  optionLabel = (_voice, name) => name,
  invalid = false,
  describedBy,
  disabled = false,
  onPick,
}: {
  id: string;
  provider: ListedVoiceProvider;
  apiKey?: string | undefined;
  value: string;
  label: string | undefined;
  autoLoad?: boolean;
  reloadTick?: number;
  optionLabel?: (voice: string, name: string) => string;
  invalid?: boolean;
  describedBy?: string | undefined;
  disabled?: boolean;
  onPick: (voice: string, label: string) => void;
}) {
  const { t: p } = useTranslation("providers");
  const voiceProblem = useVoiceProblem();
  const { language } = usePreferences();
  const name = voiceProviderName({ provider });
  const sample = useVoiceSample();
  const [voices, setVoices] = useState<VoiceEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const load = useCallback(
    async (askChrome: boolean): Promise<void> => {
      setLoading(true);
      setProblem(null);
      try {
        if (askChrome) {
          // Permission first: the click's user gesture must reach Chrome's prompt.
          const granted = await chrome.permissions.request({
            origins: [originPermission(voiceOrigin({ provider }))],
          });
          if (!granted) throw new Error("voice-permission");
        }
        const list = voicesFor(
          await request(
            { target: "voice", type: "voices", provider, ...(apiKey ? { apiKey } : {}) },
            VoiceListSchema,
          ),
          language,
        );
        setVoices(list);
        const first = list[0];
        if (first && !list.some((item) => item.id === value)) onPick(first.id, first.name);
      } catch (cause) {
        const code = VoiceErrorSchema.safeParse(cause instanceof Error ? cause.message : "");
        setProblem(
          voiceProblem(
            code.success ? code.data : "voice-unavailable",
            { provider: name, model: "" },
            "setup",
          ).text,
        );
      } finally {
        setLoading(false);
      }
    },
    [apiKey, language, name, onPick, provider, value, voiceProblem],
  );

  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    if (!autoLoad && reloadTick === 0) return;
    const timer = setTimeout(() => void loadRef.current(false), 0);
    return () => clearTimeout(timer);
  }, [autoLoad, reloadTick]);

  const shown = voices?.find((item) => item.id === value);

  return (
    <div className="stack">
      {voices && voices.length > 0 ? (
        <div className="voice-pick">
          <select
            id={id}
            value={value}
            disabled={disabled}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            onChange={(event) => {
              const picked = voices.find((item) => item.id === event.target.value);
              if (!picked) return;
              onPick(picked.id, picked.name);
              // The provider's own sample of the voice: a public file, no key and no charge.
              sample.play(picked.previewUrl ?? null);
            }}
          >
            {voices.map((item) => (
              <option key={item.id} value={item.id}>
                {optionLabel(
                  item.id,
                  item.languages.length ? `${item.name} (${item.languages.join(", ")})` : item.name,
                )}
              </option>
            ))}
          </select>
          <VoiceSampleButton
            url={shown?.previewUrl ?? null}
            name={shown?.name ?? label ?? value}
            sample={sample}
          />
        </div>
      ) : (
        value && <p className="hint">{label ?? value}</p>
      )}
      {voices?.length === 0 && <p className="hint">{p("voiceNoVoices", { provider: name })}</p>}
      <div className="actions">
        <button
          id={voices ? undefined : id}
          type="button"
          className="secondary small"
          disabled={disabled || loading}
          aria-invalid={(!voices && invalid) || undefined}
          aria-describedby={voices ? undefined : describedBy}
          onClick={() => void load(true)}
        >
          <Icon name="refreshCw" size={16} />
          {loading ? p("voiceLoadingVoices") : p("voiceShowVoices")}
        </button>
      </div>
      {problem && (
        <p role="alert" className="feedback error">
          {problem}
        </p>
      )}
    </div>
  );
}
