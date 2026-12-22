import { resolve } from "node:path";
import { checkI18n, formatI18nReport } from "@gusnips/vite/i18n";
import { z } from "zod";

const root = resolve(import.meta.dirname, "..");
const report = await checkI18n(
  [
    {
      name: "extension",
      locales: ["en", "pt-BR", "es"],
      canonical: "en",
      load: async (locale: string) => {
        const raw: unknown = await Bun.file(
          resolve(root, `apps/extension/src/i18n/locales/${locale}.json`),
        ).json();
        const messages: Record<string, Record<string, unknown>> = {
          translation: z.record(z.string(), z.unknown()).parse(raw),
        };
        for (const namespace of ["mcp", "narration", "providers"]) {
          const raw: unknown = await Bun.file(
            resolve(root, `apps/extension/src/i18n/${namespace}/${locale}.json`),
          ).json();
          messages[namespace] = z.record(z.string(), z.unknown()).parse(raw);
        }
        return messages;
      },
      code: ["apps/extension/src/**/*.{ts,tsx}"],
    },
    {
      name: "site",
      locales: ["en", "pt-BR", "es"],
      canonical: "en",
      load: async (locale: string) => {
        const raw: unknown = await Bun.file(
          resolve(root, `apps/site/src/locales/${locale}.json`),
        ).json();
        return { translation: z.record(z.string(), z.unknown()).parse(raw) };
      },
      code: ["apps/site/src/**/*.ts"],
    },
  ],
  { root },
);
console.log(formatI18nReport(report));
for (const locale of ["en", "pt_BR", "es"]) {
  const raw: unknown = await Bun.file(
    resolve(root, `apps/extension/public/_locales/${locale}/messages.json`),
  ).json();
  const metadata = z.object({
    extName: z.object({ message: z.literal("Enarro") }),
    extDescription: z.object({ message: z.string().min(1).max(132) }),
    actionTitle: z.object({ message: z.string().min(1) }),
  });
  metadata.parse(raw);
}
if (report.problems.some((problem) => problem.level === "error")) process.exit(1);
