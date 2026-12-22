// The extension's theme: light, dark, or the device's, under the key all Enarro surfaces share.
//
// wxt.config.ts hands the same THEME to the pre-paint script, a file next to each page (the
// extension CSP forbids an inline script), so the page and the script cannot disagree. Every
// extension page shares one localStorage, so a choice made in the panel reaches the open
// library page too.
import { THEME } from "@enarro/shared";
import { createTheme } from "@gusnips/react/theme";

const controller = createTheme(THEME);

/** The choice, what it resolves to, and the setter. Wrapped: the controller's methods are not bound. */
export function useTheme() {
  return controller.useTheme();
}
