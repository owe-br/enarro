import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { getPreferences, initializePreferences, subscribePreferences } from "../lib/preferences.ts";
import { SUPPORTED_LANGUAGES } from "@enarro/shared";
import en from "./locales/en.json";
import ptBR from "./locales/pt-BR.json";
import es from "./locales/es.json";
import mcpEn from "./mcp/en.json";
import mcpPt from "./mcp/pt-BR.json";
import mcpEs from "./mcp/es.json";
import narrationEn from "./narration/en.json";
import narrationPt from "./narration/pt-BR.json";
import narrationEs from "./narration/es.json";
import providersEn from "./providers/en.json";
import providersPt from "./providers/pt-BR.json";
import providersEs from "./providers/es.json";

const i18n = i18next.createInstance();

i18n.on("languageChanged", (language) => {
  document.documentElement.lang = language;
});

export const ready = (async () => {
  await initializePreferences();
  await i18n.use(initReactI18next).init({
    lng: getPreferences().language,
    fallbackLng: "en",
    supportedLngs: SUPPORTED_LANGUAGES,
    resources: {
      en: {
        translation: en,
        mcp: mcpEn,
        narration: narrationEn,
        providers: providersEn,
      },
      "pt-BR": {
        translation: ptBR,
        mcp: mcpPt,
        narration: narrationPt,
        providers: providersPt,
      },
      es: {
        translation: es,
        mcp: mcpEs,
        narration: narrationEs,
        providers: providersEs,
      },
    },
    interpolation: { escapeValue: false },
  });
  const applyLanguage = () => {
    const language = getPreferences().language;
    if (language !== i18n.language) void i18n.changeLanguage(language);
  };
  subscribePreferences(applyLanguage);
  applyLanguage();
})();
