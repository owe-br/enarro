import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { savePreferences } from "../lib/preferences.ts";
import {
  canonicalFormattingLocale,
  PreferencesSchema,
  readPreferences,
  resolvePreferences,
  timeZoneChoices,
  type Language,
} from "@enarro/shared";
import { Icon } from "./Icon.tsx";
import { usePreferences } from "./usePreferences.ts";
import { formatTimestamp } from "./format.ts";

/** Saves on change: the whole app switches language at once, which is its own answer. */
function LanguagePicker() {
  const { t } = useTranslation();
  const { preferences } = usePreferences();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState<Language | null | undefined>();

  async function saveLanguage(language: Language | null): Promise<void> {
    setAttempt(language);
    setPending(true);
    setFailed(false);
    try {
      await savePreferences({ language });
      setAttempt(undefined);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="field language-control">
      <label htmlFor="enarro-language">{t("language")}</label>
      <select
        id="enarro-language"
        aria-busy={pending}
        aria-describedby="enarro-language-help"
        disabled={pending}
        value={(attempt !== undefined ? attempt : preferences.language) ?? ""}
        onChange={(event) => {
          const language = PreferencesSchema.shape.language.parse(event.target.value || null);
          void saveLanguage(language);
        }}
      >
        <option value="">{t("automaticLanguage")}</option>
        <option value="en">English</option>
        <option value="pt-BR">Português (Brasil)</option>
        <option value="es">Español</option>
      </select>
      <p className="hint" id="enarro-language-help">
        {t("preferencesHelp")}
      </p>
      {pending && (
        <p className="hint" role="status">
          {t("pending")}
        </p>
      )}
      {failed && (
        <div className="feedback error" role="alert">
          <p>{t("settingsSaveFailed")}</p>
          <div className="actions">
            <button
              className="secondary small"
              disabled={pending}
              onClick={() => saveLanguage(attempt ?? null)}
            >
              {t("retry")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function RegionalSettings() {
  const { t } = useTranslation();
  const regional = usePreferences();
  const [draft, setDraft] = useState<{ formatLocale?: string; timeZone?: string }>({});
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<
    "invalidLocale" | "invalidTimeZone" | "settingsSaved" | "settingsSaveFailed" | null
  >(null);
  const [sampleAt] = useState(Date.now);
  const zones = useMemo(() => timeZoneChoices(regional.timeZone), [regional.timeZone]);
  const formatLocale = draft.formatLocale ?? regional.preferences.formatLocale ?? "";
  const timeZone = draft.timeZone ?? regional.preferences.timeZone ?? "";
  const preview = resolvePreferences(readPreferences({ formatLocale, timeZone }), {
    languages: navigator.languages,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });

  async function save(reset: boolean): Promise<void> {
    const locale = formatLocale.trim() ? canonicalFormattingLocale(formatLocale) : null;
    if (!reset && formatLocale.trim() && !locale) {
      setFeedback("invalidLocale");
      document.getElementById("format-locale")?.focus();
      return;
    }
    const zone = PreferencesSchema.shape.timeZone.safeParse(timeZone || null);
    if (!reset && !zone.success) {
      setFeedback("invalidTimeZone");
      document.getElementById("time-zone")?.focus();
      return;
    }
    setPending(true);
    setFeedback(null);
    try {
      if (reset) await savePreferences({ language: null, formatLocale: null, timeZone: null });
      else if (zone.success) await savePreferences({ formatLocale: locale, timeZone: zone.data });
      setDraft({});
      setFeedback("settingsSaved");
    } catch {
      setFeedback("settingsSaveFailed");
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      className="regional-settings settings-section"
      id="settings/language"
      aria-labelledby="regional-heading"
    >
      <h2 id="regional-heading" tabIndex={-1}>
        {t("regionalSettings")}
      </h2>
      <LanguagePicker />
      <form
        className="section-part stack"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save(false);
        }}
      >
        <div className="field">
          <label htmlFor="format-locale">{t("formatLocale")}</label>
          <input
            id="format-locale"
            name="format-locale"
            list="format-locale-options"
            autoComplete="off"
            spellCheck={false}
            value={formatLocale}
            placeholder={regional.formatLocale}
            maxLength={100}
            disabled={pending}
            aria-invalid={feedback === "invalidLocale"}
            aria-describedby={
              feedback === "invalidLocale" ? "format-locale-error" : "format-locale-help"
            }
            onChange={(event) => {
              setDraft({ ...draft, formatLocale: event.target.value });
              setFeedback(null);
            }}
          />
          <datalist id="format-locale-options">
            {[
              ...new Set([
                regional.formatLocale,
                "pt-BR",
                "pt-PT",
                "en-US",
                "en-GB",
                "es-ES",
                "es-MX",
              ]),
            ].map((locale) => (
              <option key={locale} value={locale} />
            ))}
          </datalist>
          {feedback === "invalidLocale" ? (
            <p id="format-locale-error" className="field-error" role="alert">
              <Icon name="circleAlert" size={16} />
              {t("invalidLocale")}
            </p>
          ) : (
            <p id="format-locale-help" className="hint">
              {t("localeHint")}
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor="time-zone">{t("timeZone")}</label>
          <select
            id="time-zone"
            name="time-zone"
            value={timeZone}
            disabled={pending}
            aria-invalid={feedback === "invalidTimeZone"}
            aria-describedby={feedback === "invalidTimeZone" ? "time-zone-error" : undefined}
            onChange={(event) => {
              setDraft({ ...draft, timeZone: event.target.value });
              setFeedback(null);
            }}
          >
            <option value="">{t("followDevice")}</option>
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone.replaceAll("_", " ")}
              </option>
            ))}
          </select>
          {feedback === "invalidTimeZone" && (
            <p id="time-zone-error" className="field-error" role="alert">
              <Icon name="circleAlert" size={16} />
              {t("invalidTimeZone")}
            </p>
          )}
        </div>
        <p className="status-line muted">
          <Icon name="clock" size={18} />
          <output>
            {t("settingsExample", {
              date: formatTimestamp(sampleAt, preview.formatLocale, preview.timeZone),
            })}{" "}
            ({preview.timeZone.replaceAll("_", " ")})
          </output>
        </p>
        <div className="actions">
          <button type="submit" className="secondary" disabled={pending}>
            {pending ? t("pending") : t("saveSettings")}
          </button>
          <button type="button" className="quiet" disabled={pending} onClick={() => save(true)}>
            {t("resetSettings")}
          </button>
          {feedback === "settingsSaved" && (
            <span className="status-line" role="status">
              <Icon name="check" size={18} />
              {t("settingsSaved")}
            </span>
          )}
        </div>
        {feedback === "settingsSaveFailed" && (
          <p className="feedback error" role="alert">
            {t("settingsSaveFailed")}
          </p>
        )}
      </form>
    </section>
  );
}
