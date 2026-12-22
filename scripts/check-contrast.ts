/**
 * The shared palette's contrast gate: every pair below stays readable in the light theme and the
 * dark one, and the toolbar colors the theme script writes are the grounds of the two themes. The
 * measuring is @gusnips/vite's checkTokenPairs; this file only says which pairs matter here.
 *
 *   bun run check:contrast
 */
import { resolve } from "node:path";
import {
  checkTokenPairs,
  formatContrastReport,
  loadTokenThemes,
  type TokenPair,
  type TokenPairsBundle,
} from "@gusnips/vite/contrast";
import { THEME } from "../packages/shared/src/theme.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MIN_TEXT = 4.5;
const MIN_NON_TEXT = 3.0;
/** Fills closer than this in lightness (CIE L*) blend into one: a ratio of 1.2 reads as the same color. */
const MIN_STEP = 4;

type Pair = readonly [bg: string, fg: string];

const backgrounds = ["ground", "band", "surface", "surface-hover", "surface-pressed"];
const tints = ["tint-butter", "tint-sky", "tint-stone", "tint-rose"];
const dots = ["dot-graphite", "dot-blue", "dot-gold", "dot-rose"];
const statuses = ["success", "warning", "error", "info"];
const fills = [
  ["primary", "primary-ink"],
  ["primary-hover", "primary-ink"],
  ["primary-pressed", "primary-ink"],
  ["quiet", "quiet-ink"],
  ["quiet-hover", "quiet-ink"],
  ["quiet-pressed", "quiet-ink"],
  ["record-fill", "record-ink"],
  ["record-hover", "record-ink"],
  ["record-pressed", "record-ink"],
  ["disabled-fill", "disabled-ink"],
] satisfies Pair[];

// --soft-line is decorative only. --line defines controls; status colors need words too.
const textPairs: Pair[] = [
  ...backgrounds.flatMap((bg) =>
    ["ink", "muted", "record", ...statuses].map((fg): Pair => [bg, fg]),
  ),
  ...statuses.flatMap((status) =>
    [status, "ink", "muted"].map((fg): Pair => [`${status}-ground`, fg]),
  ),
  ...tints.flatMap((bg) => ["ink", "muted"].map((fg): Pair => [bg, fg])),
  ...fills,
  ["media-matte", "media-ink"],
];
const nonTextPairs: Pair[] = [
  ...[...backgrounds, ...statuses.map((status) => `${status}-ground`), "disabled-fill"].flatMap(
    (bg) => ["line", "focus"].map((fg): Pair => [bg, fg]),
  ),
  // Disabled controls use --line as their visible boundary. Quiet buttons rely on their label.
  ...["ground", "surface"].flatMap((bg) =>
    fills
      .filter(([fill]) => fill !== "disabled-fill" && !fill.startsWith("quiet"))
      .map(([fill]): Pair => [bg, fill]),
  ),
  ...tints.flatMap((bg) => ["line", "focus"].map((fg): Pair => [bg, fg])),
  // Round feature icons: a dot-ink glyph on a dot fill.
  ...dots.map((dot): Pair => [dot, "dot-ink"]),
  ["media-matte", "focus"],
];

/** CIE L* of a #rrggbb color, 0 (black) to 100 (white). */
function lightness(hex: string): number {
  const channel = (offset: number): number => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const y = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return y > 216 / 24389 ? 116 * Math.cbrt(y) - 16 : (24389 / 27) * y;
}

/** The kit names a pair's tokens as CSS does, with the leading dashes. */
const css = (pairs: readonly Pair[]): TokenPair[] =>
  pairs.map(([bg, fg]) => [`--${bg}`, `--${fg}`]);

export const SHARED_TOKENS = {
  name: "packages/ui",
  css: "packages/ui/src/tokens.css",
  dark: ':root[data-theme="dark"]',
  // Dark again, for a page the theme script has not reached: it follows the system.
  system: ":root:not([data-theme])",
  textPairs: css(textPairs),
  nonTextPairs: css(nonTextPairs),
  textFloor: MIN_TEXT,
  nonTextFloor: MIN_NON_TEXT,
} as const satisfies TokenPairsBundle;

if (import.meta.main) {
  const report = await checkTokenPairs([SHARED_TOKENS], { root: ROOT });
  const problems = report.problems.map((problem) => problem.message);

  // The toolbar colors the theme script writes are the grounds of the two themes.
  const { light, dark } = await loadTokenThemes(SHARED_TOKENS, { root: ROOT });
  for (const [mode, palette] of [
    ["light", light],
    ["dark", dark],
  ] as const) {
    const ground = palette.get("--ground");
    if (ground !== THEME.themeColor[mode])
      problems.push(
        `packages/shared/src/theme.ts: the ${mode} toolbar color ${THEME.themeColor[mode]} is not the ${mode} --ground ${ground ?? "(missing)"}.`,
      );
  }

  // The ratio gate cannot see two fills that are 1.2:1 apart, so a card, a tint and a status ground
  // in the same dark green passed it. In dark each layer stays a step above the one before, and a
  // card (surface) stays a step away from every tint and status ground that sits on it.
  const apart: Pair[] = [
    ...backgrounds.slice(1).map((layer, index): Pair => [backgrounds[index] ?? layer, layer]),
    ...[...tints, ...statuses.map((status) => `${status}-ground`)].map((ground): Pair => [
      "surface",
      ground,
    ]),
  ];
  for (const [first, second] of apart) {
    const a = dark.get(`--${first}`);
    const b = dark.get(`--${second}`);
    if (a === undefined || b === undefined) continue;
    const gap = Math.abs(lightness(a) - lightness(b));
    if (gap < MIN_STEP)
      problems.push(
        `packages/ui: dark --${first} and --${second} are ${gap.toFixed(1)} L* apart (need ${MIN_STEP}); they blend into one fill.`,
      );
  }

  console.log(formatContrastReport(report));
  for (const message of problems.slice(report.problems.length)) console.error(message);
  process.exit(
    report.problems.some((problem) => problem.level === "error") ||
      problems.length > report.problems.length
      ? 1
      : 0,
  );
}
