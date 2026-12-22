/**
 * One theme setup for the extension and the site: the same storage key, the way a page says
 * which theme it is in (`data-theme` on <html>, read by packages/ui/src/tokens.css), and the
 * browser toolbar color of each theme. `scripts/check-contrast.ts` fails when a toolbar color
 * stops matching the theme's ground.
 */
export const THEME = {
  key: "enarro.theme",
  attribute: "data-theme",
  themeColor: { light: "#f5f5f3", dark: "#121214" },
} as const;
