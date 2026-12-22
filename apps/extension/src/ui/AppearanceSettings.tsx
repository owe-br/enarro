import { useTranslation } from "react-i18next";
import type { IconName } from "@enarro/ui/icons";
import type { ThemeMode } from "@gusnips/react/theme";
import { Icon } from "./Icon.tsx";
import { useTheme } from "./theme.ts";

const MODES = [
  { mode: "light", label: "themeLight", icon: "sun" },
  { mode: "dark", label: "themeDark", icon: "moon" },
  { mode: "system", label: "themeSystem", icon: "monitor" },
] as const satisfies readonly { mode: ThemeMode; label: string; icon: IconName }[];

/** Applies at once and is remembered on this device. System follows the device, live. */
export function AppearanceSettings() {
  const { t } = useTranslation();
  const theme = useTheme();
  return (
    <section
      className="settings-section"
      id="settings/appearance"
      aria-labelledby="appearance-heading"
    >
      <h2 id="appearance-heading" tabIndex={-1}>
        {t("settingsAppearance")}
      </h2>
      <fieldset className="stack">
        <legend>{t("theme")}</legend>
        <div className="segmented stacked">
          {MODES.map(({ mode, label, icon }) => (
            <label key={mode}>
              <input
                type="radio"
                name="enarro-theme"
                value={mode}
                checked={theme.mode === mode}
                onChange={() => theme.setMode(mode)}
              />
              <Icon name={icon} size={20} />
              {t(label)}
            </label>
          ))}
        </div>
        <p className="hint">{t("themeHint")}</p>
      </fieldset>
    </section>
  );
}
