import { createLocales } from "@gusnips/locale";
import { canonicalTimeZone } from "@gusnips/locale/time";
import { z } from "zod";

export const SUPPORTED_LANGUAGES = ["en", "pt-BR", "es"] as const;
export type Language = (typeof SUPPORTED_LANGUAGES)[number];
const { matchLocale } = createLocales(SUPPORTED_LANGUAGES, "en");

/** UI language and number/date formatting are separate choices. */
export function canonicalFormattingLocale(raw: string): string | null {
  try {
    const [locale] = Intl.getCanonicalLocales(raw.trim());
    if (
      locale &&
      Intl.DateTimeFormat.supportedLocalesOf([locale]).length &&
      Intl.NumberFormat.supportedLocalesOf([locale]).length
    )
      return locale;
  } catch {
    // A malformed locale must not reach Intl in a rendering path.
  }
  return null;
}

const formattingLocale = z.string().transform((value, context) => {
  const locale = canonicalFormattingLocale(value);
  if (locale) return locale;
  context.addIssue({ code: "custom", message: "invalid-locale" });
  return z.NEVER;
});
const timeZone = z.string().transform((value, context) => {
  const zone = canonicalTimeZone(value.trim());
  if (zone) return zone;
  context.addIssue({ code: "custom", message: "invalid-time-zone" });
  return z.NEVER;
});

export const PreferencesSchema = z
  .object({
    language: z.enum(SUPPORTED_LANGUAGES).nullable(),
    formatLocale: formattingLocale.nullable(),
    timeZone: timeZone.nullable(),
  })
  .strict();
export type Preferences = z.infer<typeof PreferencesSchema>;

export interface DevicePreferences {
  languages: readonly string[];
  timeZone: string;
}

export function readPreferences(raw: Record<string, unknown>): Preferences {
  return {
    language: PreferencesSchema.shape.language.catch(null).parse(raw.language),
    formatLocale: PreferencesSchema.shape.formatLocale.catch(null).parse(raw.formatLocale),
    timeZone: PreferencesSchema.shape.timeZone.catch(null).parse(raw.timeZone),
  };
}

export function resolvePreferences(preferences: Preferences, device: DevicePreferences) {
  return {
    language: preferences.language ?? matchLocale(device.languages) ?? "en",
    formatLocale:
      preferences.formatLocale ??
      device.languages.map(canonicalFormattingLocale).find((value) => value !== null) ??
      "en-US",
    timeZone: preferences.timeZone ?? canonicalTimeZone(device.timeZone) ?? "UTC",
  };
}

export function timeZoneChoices(current: string): string[] {
  const available =
    typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [];
  return [...new Set(["UTC", current, ...available])].sort();
}
