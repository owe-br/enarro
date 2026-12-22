import type en from "./locales/en.json";
import type mcp from "./mcp/en.json";
import type narration from "./narration/en.json";
import type providers from "./providers/en.json";

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: {
      translation: typeof en;
      mcp: typeof mcp;
      narration: typeof narration;
      providers: typeof providers;
    };
  }
}
