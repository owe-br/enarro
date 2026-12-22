#!/usr/bin/env bun
/**
 * Regenerate the brand assets from the masters in /brand: the web app's and the site's favicons,
 * app icons and manifests, the extension's icons, the Chrome Web Store promo tile and every share
 * card (one site card per language).
 *
 *   bun run icons          write everything
 *   bun run og             write only the share cards and the promo tile
 *   bun run icons:check    fail when a file is missing or stale, or when card copy overflows
 *                          (nothing is written)
 *   --marks                write only the transparent product marks
 *
 * Edit the SVG masters, brand/brand.config.ts copy or packages/ui/src/tokens.css colors.
 * Generated assets are overwritten on each run. Card colors come from tokens.css, the type is
 * the bundled Schibsted Grotesk in brand/fonts, and card copy is read from the apps' own
 * catalogs, so a card cannot drift from the screen it advertises.
 *
 * resvg draws every PNG with its own fonts only, so the output is the same on every machine.
 * The kit's writeOgCards lays every card out first and refuses the whole run when one line does
 * not fit, by the kit's character budget and by each line's measured width. The masters' colors
 * must be brand colors from tokens.css. writeIconSet is not used: it writes one master at every size, and this set needs a
 * square apple icon and a padded maskable icon beside the rounded favicon.
 */
import { existsSync, readFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";
import { SUPPORTED_LANGUAGES, type Language } from "@enarro/shared";
import { videoTemplateText, type VideoTemplateId } from "@enarro/shared/templates";
import { iconSvg, type IconName } from "@enarro/ui/icons";
import { fitText, resolveKey, webManifest, writeOgCards, type OgOverflow } from "@gusnips/vite";
import { loadTokenThemes } from "@gusnips/vite/contrast";
import { packIco } from "@ideare/kit";
import { BRAND } from "../brand/brand.config.ts";
import { SHARED_TOKENS } from "./check-contrast.ts";

const ROOT = `${import.meta.dir}/..`;
const BRAND_DIR = `${ROOT}/brand`;
const THEMES = await loadTokenThemes(SHARED_TOKENS, { root: ROOT });

function color(name: string, theme: keyof typeof THEMES = "light"): string {
  const hex = THEMES[theme].get(`--${name}`);
  if (!hex) throw new Error(`Shared ${theme} palette is missing --${name}.`);
  return hex;
}

const COLORS = {
  ground: color("ground"),
  band: color("band"),
  surface: color("surface"),
  ink: color("ink"),
  muted: color("muted"),
  line: color("line"),
  softLine: color("soft-line"),
  primary: color("primary"),
  primaryInk: color("primary-ink"),
  dotInk: color("dot-ink"),
  dotGraphite: color("dot-graphite"),
  dotBlue: color("dot-blue"),
  dotGold: color("dot-gold"),
  dotRose: color("dot-rose"),
};

const MARK_SVG = readFileSync(`${BRAND_DIR}/icon.svg`, "utf8");
const PRODUCT_MARK_MASTER = readFileSync(`${BRAND_DIR}/mark.svg`, "utf8");
const LOCKUP_SVG = readFileSync(`${BRAND_DIR}/logo.svg`, "utf8");

if (!LOCKUP_SVG.includes('<g id="mark">') || !LOCKUP_SVG.includes('<g id="wordmark">'))
  throw new Error('brand/logo.svg: <g id="mark"> and <g id="wordmark"> are both required');

// The masters carry their own hex. A palette change in tokens.css must reach them by hand, so a
// color outside the brand set stops the run instead of leaving the icons behind the cards.
const MASTER_COLORS = new Set([
  color("primary"),
  color("ground"),
  color("ink"),
  color("record-fill", "dark"),
]);
for (const [name, svg] of [
  ["icon.svg", MARK_SVG],
  ["logo.svg", LOCKUP_SVG],
] as const)
  for (const hex of svg.match(/#[\da-f]{3,8}\b/gi) ?? [])
    if (!MASTER_COLORS.has(hex.toLowerCase()))
      throw new Error(
        `brand/${name} uses ${hex}, which is not a brand color in packages/ui/src/tokens.css (${[...MASTER_COLORS].join(", ")}). Update the master or the tokens.`,
      );

/** A master's inner art, without the prolog, comments, title and <svg> wrapper. */
function inner(svg: string): string {
  return svg
    .replace(/<\?xml[\s\S]*?\?>/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<svg[\s\S]*?>/, "")
    .replace(/<\/svg>\s*$/, "")
    .replace(/<title>[\s\S]*?<\/title>/, "")
    .trim();
}

function productMark(theme: keyof typeof THEMES): string {
  const art = inner(PRODUCT_MARK_MASTER);
  if (
    (art.match(/<rect\b/g)?.length ?? 0) !== 1 ||
    (art.match(/<path\b/g)?.length ?? 0) !== 1 ||
    (art.match(/<circle\b/g)?.length ?? 0) !== 1
  )
    throw new Error("brand/mark.svg changed shape. Check the transparent mark derivation.");
  const transparent = art
    .replace(/<rect\b[^>]*\/>/, "")
    .replace(/stroke="#[a-f\d]{6}"/gi, `stroke="${color("ink", theme)}"`)
    .replace(/fill="#[a-f\d]{6}"/gi, `fill="${color("record", theme)}"`)
    .trim();
  return (
    `<!-- Derived from brand/mark.svg without its tile. Geometry unchanged; colors from packages/ui/src/tokens.css. -->\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">\n` +
    `  <title>Enarro</title>\n  ${transparent}\n</svg>\n`
  );
}

function viewBoxWidth(svg: string, name: string): number {
  const width = /viewBox="0 0 ([\d.]+) [\d.]+"/.exec(svg)?.[1];
  if (!width) throw new Error(`brand/${name}: viewBox not found`);
  return Number(width);
}

const MARK_WIDTH = viewBoxWidth(MARK_SVG, "icon.svg");
const LOCKUP_WIDTH = viewBoxWidth(LOCKUP_SVG, "logo.svg");

const FONT_FAMILY = "Schibsted Grotesk";
const FONT_FILES = ["Regular", "Bold"].map(
  (weight) => `${BRAND_DIR}/fonts/SchibstedGrotesk-${weight}.ttf`,
);
for (const file of FONT_FILES)
  if (!existsSync(file))
    throw new Error(`${file} is missing. Restore the vendored font before generating assets.`);
const FONT = { loadSystemFonts: false, fontFiles: FONT_FILES, defaultFontFamily: FONT_FAMILY };

function renderPng(svg: string, width: number): Buffer {
  return Buffer.from(
    new Resvg(svg, { fitTo: { mode: "width", value: width }, font: FONT }).render().asPng(),
  );
}

/**
 * The mark on a square tile. `pad` is the share of the tile kept as margin: Android's maskable
 * safe zone needs more, iOS masks its own corners. The tile and the mark share the same light
 * ground, so a padded mark reads as the viewfinder brackets floating on the tile.
 */
function tile(pad: number, radius: number): string {
  const SIZE = 512;
  const art = SIZE * (1 - pad * 2);
  const offset = (SIZE - art) / 2;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">` +
    `<rect width="${SIZE}" height="${SIZE}" rx="${radius}" fill="${COLORS.ground}"/>` +
    `<g transform="translate(${offset} ${offset}) scale(${art / MARK_WIDTH})">${inner(MARK_SVG)}</g>` +
    `</svg>\n`
  );
}

// ─── Drawing helpers for the cards ──────────────────────────────────────────

type Weight = 400 | 700;

interface TextStyle {
  size: number;
  fill: string;
  weight?: Weight;
  /** Letter spacing in em: display type is tightened, body type is not. */
  tracking?: number;
  anchor?: "start" | "middle" | "end";
}

const escapeXml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const svgDoc = (width: number, height: number, body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>\n`;

function text(
  x: number,
  y: number,
  value: string,
  { size, fill, weight = 400, tracking = 0, anchor = "start" }: TextStyle,
): string {
  const spacing = tracking ? ` letter-spacing="${(tracking * size).toFixed(2)}"` : "";
  return `<text x="${x}" y="${y}" font-family="${FONT_FAMILY}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}"${spacing} fill="${fill}">${escapeXml(value)}</text>`;
}

/** Ink width of one line, from the real font: chips and pills hug their words. */
function inkWidth(value: string, style: Omit<TextStyle, "fill">): number {
  const probe = svgDoc(900, 120, text(0, 80, value, { ...style, fill: "#000" }));
  const box = new Resvg(probe, { font: FONT }).getBBox();
  if (!box) throw new Error(`og card: cannot measure "${value}"`);
  return box.width;
}

const rect = (x: number, y: number, w: number, h: number, rx: number, fill: string): string =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"/>`;

/** One Lucide icon from @enarro/ui, drawn in `stroke`. */
const icon = (name: IconName, size: number, x: number, y: number, stroke: string): string =>
  `<g color="${stroke}" transform="translate(${x} ${y})">${iconSvg(name, size)}</g>`;

/** The viewfinder: the logo's four corners around a place where a video goes. */
function viewfinder(x: number, y: number, w: number, h: number, arm: number, r: number): string {
  const d =
    `M${x} ${y + arm}V${y + r}a${r} ${r} 0 0 1 ${r}-${r}H${x + arm}` +
    `M${x + w - arm} ${y}H${x + w - r}a${r} ${r} 0 0 1 ${r} ${r}V${y + arm}` +
    `M${x + w} ${y + h - arm}V${y + h - r}a${r} ${r} 0 0 1-${r} ${r}H${x + w - arm}` +
    `M${x + arm} ${y + h}H${x + r}a${r} ${r} 0 0 1-${r}-${r}V${y + h - arm}`;
  return `<path d="${d}" fill="none" stroke="${COLORS.line}" stroke-width="2" stroke-linecap="round"/>`;
}

/**
 * How each kind of card copy is set. The kit wraps from a character budget, so `advance` is
 * Schibsted Grotesk's widest average per character over every card's copy, rounded up: a generous
 * number only breaks a line early, a mean one would overflow the column. Measured at 0.474 em
 * (display, tracked -0.035em), 0.474 em (regular) and 0.566 em (bold, untracked). `weight` and
 * `tracking` are what the line is drawn with, so its real width can be measured afterwards.
 */
const FACES = {
  display: { advance: 0.48, weight: 700, tracking: -0.035 },
  regular: { advance: 0.5, weight: 400, tracking: 0 },
  bold: { advance: 0.58, weight: 700, tracking: 0 },
} as const satisfies Record<string, { advance: number; weight: Weight; tracking: number }>;

type Fit = (
  label: string,
  value: string,
  options: { width: number; size: number; maxLines: number; face: keyof typeof FACES },
) => string[];

/** Two lines read better about as long as each other than as one full line and a stub. Splits
 *  at the space that leaves the longer line shortest: `text-wrap: balance` for a picture. */
function balance(lines: readonly string[]): string[] {
  if (lines.length !== 2) return [...lines];
  const words = lines.join(" ").split(" ");
  let best = [...lines];
  let shortest = Infinity;
  for (let at = 1; at < words.length; at++) {
    const split = [words.slice(0, at).join(" "), words.slice(at).join(" ")];
    const longest = Math.max(...split.map((line) => line.length));
    if (longest < shortest) {
      shortest = longest;
      best = split;
    }
  }
  return best;
}

interface Drawn {
  svg: string;
  overflow: OgOverflow[];
}

/**
 * Draws one card. `fit` reports copy that does not fit instead of cutting it: first by the kit's
 * character budget, then by the real width of each wrapped line.
 */
function draw(label: string, size: readonly [number, number], build: (fit: Fit) => string): Drawn {
  const overflow: OgOverflow[] = [];
  const fit: Fit = (part, value, { face, ...options }) => {
    const { advance, weight, tracking } = FACES[face];
    const result = fitText(value, { label: `${label} ${part}`, advance, ...options });
    const lines = balance(result.lines);
    if (result.overflow) overflow.push(result.overflow);
    else
      for (const line of lines) {
        const ink = inkWidth(line, { size: options.size, weight, tracking });
        if (ink > options.width)
          overflow.push({
            label: `${label} ${part}`,
            text: line,
            maxLines: options.maxLines,
            maxChars: Math.floor((line.length * options.width) / ink),
            size: options.size,
          });
      }
    return lines;
  };
  return { svg: svgDoc(size[0], size[1], build(fit)), overflow };
}

// ─── Copy: the apps' own catalogs ───────────────────────────────────────────

const catalogs = new Map<string, unknown>();

/** One string from an app's locale file. A miss or an unfilled `{{placeholder}}` stops the run:
 *  neither belongs on a card. */
function catalogText(file: string, key: string, values: Record<string, string> = {}): string {
  let catalog = catalogs.get(file);
  if (catalog === undefined) {
    const parsed: unknown = JSON.parse(readFileSync(`${ROOT}/${file}`, "utf8"));
    catalogs.set(file, parsed);
    catalog = parsed;
  }
  const raw = resolveKey(catalog, key);
  const value = Object.entries(values).reduce(
    (copy, [name, replacement]) => copy.replaceAll(`{{${name}}}`, replacement),
    raw,
  );
  if (value === key || value.includes("{{"))
    throw new Error(`og card: ${file} "${key}" is missing or has a placeholder`);
  return value;
}

const extensionText = (language: Language, key: string): string =>
  catalogText(`apps/extension/src/i18n/locales/${language}.json`, key);

const flat = (value: string): string => value.replace(/\s+/g, " ");

/** The card's words are the site's own: the title is the home heading and the subtitle is a
 *  sentence of the home intro. Two copies are allowed only while they agree. A no-break space in
 *  the catalog is the same copy as a plain one: the card wraps by its own rules. */
function siteCopy(language: Language): { title: string; subtitle: string } {
  const { title, subtitle } = BRAND.cards[language];
  const file = `apps/site/src/locales/${language}.json`;
  const heading = catalogText(file, "home.heading");
  if (flat(heading) !== flat(title))
    throw new Error(
      `og card ${language}: brand/brand.config.ts title "${title}" differs from the site's home.heading "${heading}". Make them the same.`,
    );
  const intro = catalogText(file, "home.intro");
  if (!flat(intro).includes(flat(subtitle)))
    throw new Error(
      `og card ${language}: brand/brand.config.ts subtitle "${subtitle}" is not a sentence of the site's home.intro "${intro}". Make them agree.`,
    );
  return { title, subtitle };
}

// ─── The cards ──────────────────────────────────────────────────────────────

const OG = { width: 1200, height: 630, margin: 72, column: 640 } as const;
const PANEL_TOP = OG.margin;
const PANEL_HEIGHT = OG.height - OG.margin * 2;
const LOGO_SCALE = 1.5;
const TITLE = { y: 262, step: 62, size: 54 } as const;
const SUBTITLE = { gap: 62, step: 38, size: 28 } as const;

interface Copy {
  title: string;
  subtitle: string;
  domain: string;
  /** A word beside the lockup, for the app the card is about. */
  tag?: string;
}

/** The left column both cards share: lockup, title, subtitle and address. A title with two
 *  sentences gets a line each; one long sentence wraps. */
function leftColumn(fit: Fit, { title, subtitle, domain, tag }: Copy): string {
  const sentences = title.split(/(?<=[.!?])\s+/);
  const titleLines = sentences.flatMap((sentence) =>
    fit("title", sentence, {
      width: OG.column,
      size: TITLE.size,
      maxLines: Math.max(1, Math.floor(2 / sentences.length)),
      face: "display",
    }),
  );
  const subtitleLines = fit("subtitle", subtitle, {
    width: OG.column,
    size: SUBTITLE.size,
    maxLines: 3,
    face: "regular",
  });
  const lastTitleY = TITLE.y + (titleLines.length - 1) * TITLE.step;
  const lines = (rows: readonly string[], y: number, step: number, style: TextStyle) =>
    rows.map((row, i) => text(OG.margin, y + i * step, row, style)).join("");

  const lockupWidth = LOCKUP_WIDTH * LOGO_SCALE;
  const lockupMid = OG.margin + (40 * LOGO_SCALE) / 2;
  let pill = "";
  if (tag) {
    const width = Math.ceil(inkWidth(tag, { size: 20, weight: 700 }) + 32);
    const x = Math.round(OG.margin + lockupWidth + 20);
    pill =
      rect(x, lockupMid - 20, width, 40, 20, COLORS.band) +
      text(x + width / 2, lockupMid + 7, tag, {
        size: 20,
        weight: 700,
        fill: COLORS.muted,
        anchor: "middle",
      });
  }

  return (
    `<g transform="translate(${OG.margin} ${OG.margin}) scale(${LOGO_SCALE})">${inner(LOCKUP_SVG)}</g>` +
    pill +
    lines(titleLines, TITLE.y, TITLE.step, {
      size: TITLE.size,
      weight: 700,
      tracking: -0.035,
      fill: COLORS.ink,
    }) +
    lines(subtitleLines, lastTitleY + SUBTITLE.gap, SUBTITLE.step, {
      size: SUBTITLE.size,
      fill: COLORS.muted,
    }) +
    text(OG.margin, PANEL_TOP + PANEL_HEIGHT, domain, {
      size: 24,
      weight: 700,
      fill: COLORS.muted,
    })
  );
}

/** Four of the extension's kinds of video, in the card's language. */
const EXAMPLES = [
  { id: "tour", icon: "compass", dot: COLORS.dotGraphite },
  { id: "how-to", icon: "listChecks", dot: COLORS.dotBlue },
  { id: "google-oauth", icon: "lock", dot: COLORS.dotGold },
  { id: "release", icon: "play", dot: COLORS.dotRose },
] as const satisfies readonly { id: VideoTemplateId; icon: IconName; dot: string }[];

/** A drawn Enarro panel: the chat's first screen, with its question and four example videos. */
function examplePanel(fit: Fit, language: Language): string {
  const panel = { x: 752, y: PANEL_TOP, w: 376, h: PANEL_HEIGHT };
  const pad = 24;
  const inside = { x: panel.x + pad, w: panel.w - pad * 2 };

  const question = fit("panel heading", extensionText(language, "welcomeHeading"), {
    width: inside.w - 56,
    size: 22,
    maxLines: 2,
    face: "bold",
  });
  const frame = { y: panel.y + 66, h: 94 };
  const leading = 28;
  const firstLine = frame.y + (frame.h - question.length * leading) / 2 + 21;

  const cardTop = frame.y + frame.h + 24;
  const cardHeight = 62;
  const cards = EXAMPLES.map((example, i) => {
    const y = cardTop + i * (cardHeight + 10);
    const centre = y + cardHeight / 2;
    const [title] = fit("example title", videoTemplateText(example.id, language).name, {
      width: inside.w - 72 - 16,
      size: 18,
      maxLines: 1,
      face: "bold",
    });
    return (
      rect(inside.x, y, inside.w, cardHeight, 18, COLORS.surface) +
      `<circle cx="${inside.x + 36}" cy="${centre}" r="20" fill="${example.dot}"/>` +
      icon(example.icon, 20, inside.x + 26, centre - 10, COLORS.dotInk) +
      text(inside.x + 72, centre + 6.5, title ?? "", { size: 18, weight: 700, fill: COLORS.ink })
    );
  }).join("");

  return (
    rect(panel.x, panel.y, panel.w, panel.h, 28, COLORS.band) +
    text(inside.x + 4, panel.y + 40, BRAND.cards[language].example, {
      size: 15,
      weight: 700,
      fill: COLORS.muted,
    }) +
    viewfinder(inside.x, frame.y, inside.w, frame.h, 20, 6) +
    question
      .map((line, i) =>
        text(inside.x + inside.w / 2, firstLine + i * leading, line, {
          size: 22,
          weight: 700,
          tracking: -0.025,
          fill: COLORS.ink,
          anchor: "middle",
        }),
      )
      .join("") +
    cards
  );
}

function siteCard(language: Language): Drawn {
  const { title, subtitle } = siteCopy(language);
  return draw(
    `og ${language}`,
    [OG.width, OG.height],
    (fit) =>
      rect(0, 0, OG.width, OG.height, 0, COLORS.ground) +
      leftColumn(fit, { title, subtitle, domain: BRAND.domain }) +
      examplePanel(fit, language),
  );
}

/** The Chrome Web Store small promo tile (440×280). */
function promoTile(): Drawn {
  const copy = BRAND.cards.en;
  return draw("promo tile", [440, 280], (fit) => {
    const title = copy.title
      .split(/(?<=[.!?])\s+/)
      .flatMap((sentence) =>
        fit("title", sentence, { width: 364, size: 30, maxLines: 1, face: "display" }),
      );
    const subtitle = fit("subtitle", copy.subtitle, {
      width: 364,
      size: 15,
      maxLines: 3,
      face: "regular",
    });
    return (
      rect(0, 0, 440, 280, 0, COLORS.ground) +
      `<g transform="translate(38 42) scale(0.95)">${inner(LOCKUP_SVG)}</g>` +
      title
        .map((line, i) =>
          text(38, 138 + i * 36, line, {
            size: 30,
            weight: 700,
            tracking: -0.035,
            fill: COLORS.ink,
          }),
        )
        .join("") +
      subtitle
        .map((line, i) => text(38, 216 + i * 22, line, { size: 15, fill: COLORS.muted }))
        .join("")
    );
  });
}

interface Card {
  /** From the repo root. */
  path: string;
  width: number;
  draw: () => Drawn;
}

const siteCardPath = (language: Language): string => `apps/site/assets/og/home.${language}.png`;
const FALLBACK_LANGUAGE: Language = "en";
const SITE_FALLBACK = "apps/site/assets/og.png";

const CARDS: Card[] = [
  ...SUPPORTED_LANGUAGES.map((language) => ({
    path: siteCardPath(language),
    width: OG.width,
    draw: () => siteCard(language),
  })),
  { path: "docs/chrome-web-store/promo-440x280.png", width: 440, draw: promoTile },
];

/**
 * Every card, laid out before any file is written. The kit refuses the whole run when one line
 * does not fit, and one run names every bad card. It is called in its check mode because this
 * script does the writing: cards and icons then share one write and one stale check.
 */
async function cardFiles(): Promise<Map<string, Uint8Array>> {
  const laid = new Map<string, Uint8Array>();
  await writeOgCards({
    pages: CARDS,
    outDir: ROOT,
    check: true,
    file: (card) => card.path,
    card: (card) => {
      const { svg, overflow } = card.draw();
      const png = renderPng(svg, card.width);
      laid.set(card.path, png);
      return { png, overflow };
    },
  });
  const fallback = laid.get(siteCardPath(FALLBACK_LANGUAGE));
  if (!fallback) throw new Error(`og card: ${siteCardPath(FALLBACK_LANGUAGE)} was not drawn`);
  laid.set(SITE_FALLBACK, fallback);
  return laid;
}

// ─── The icon set ───────────────────────────────────────────────────────────

const SITE_ASSETS = "apps/site/assets";
const FAVICON = tile(0, 112);
const APPLE = tile(0.06, 0);
const MASKABLE = tile(0.14, 0);

type Scope = "all" | "cards" | "marks";

async function assets(scope: Scope): Promise<Record<string, string | Uint8Array>> {
  const productMarks = {
    "packages/ui/assets/mark-light.svg": productMark("light"),
    "packages/ui/assets/mark-dark.svg": productMark("dark"),
  };
  if (scope === "marks") return productMarks;

  // Cards first, so missing copy or overflowing lines cannot leave half a set.
  const files: Record<string, string | Uint8Array> = Object.fromEntries(await cardFiles());
  if (scope === "cards") return files;
  Object.assign(files, productMarks);

  // The site serves its own files under /assets/ (the build also puts favicon.ico at the root).
  for (const [name, data] of Object.entries(appIcons("/assets/")))
    files[`${SITE_ASSETS}/${name}`] = data;
  for (const size of [16, 32, 48, 128])
    files[`apps/extension/public/icons/${size}.png`] = renderPng(MARK_SVG, size);
  files["plugin/assets/logo.svg"] = FAVICON;
  files["plugin/assets/logo.png"] = renderPng(FAVICON, 512);
  files["brand/icon-1024.png"] = renderPng(FAVICON, 1024);
  return files;
}

/** The icons and manifest a browser or phone asks for, with the manifest's icons under `base`. */
function appIcons(base: string): Record<string, string | Uint8Array> {
  return {
    "favicon.ico": packIco([16, 32, 48].map((size) => renderPng(FAVICON, size))),
    "apple-touch-icon.png": renderPng(APPLE, 180),
    "web-app-manifest-192x192.png": renderPng(FAVICON, 192),
    "web-app-manifest-512x512.png": renderPng(FAVICON, 512),
    "web-app-manifest-maskable-512x512.png": renderPng(MASKABLE, 512),
    "site.webmanifest": webManifest({
      name: BRAND.name,
      shortName: BRAND.name,
      description: BRAND.tagline,
      startUrl: "/",
      display: "standalone",
      backgroundColor: COLORS.ground,
      themeColor: COLORS.ground,
      icons: [
        {
          src: `${base}web-app-manifest-192x192.png`,
          sizes: "192x192",
          type: "image/png",
          purpose: "any",
        },
        {
          src: `${base}web-app-manifest-512x512.png`,
          sizes: "512x512",
          type: "image/png",
          purpose: "any",
        },
        {
          src: `${base}web-app-manifest-maskable-512x512.png`,
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
    }),
  };
}

async function main(): Promise<void> {
  const check = process.argv.includes("--check");
  const scope: Scope = process.argv.includes("--marks")
    ? "marks"
    : process.argv.includes("--cards")
      ? "cards"
      : "all";
  let files: Record<string, string | Uint8Array>;
  try {
    files = await assets(scope);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
    return;
  }
  const problems: string[] = [];
  for (const [path, data] of Object.entries(files)) {
    const fullPath = `${ROOT}/${path}`;
    if (check) {
      if (!existsSync(fullPath)) problems.push(`${path} is missing`);
      else if (!readFileSync(fullPath).equals(typeof data === "string" ? Buffer.from(data) : data))
        problems.push(`${path} is stale`);
    } else {
      await Bun.write(fullPath, data);
      console.log(`Wrote ${path}`);
    }
  }
  if (problems.length) {
    console.error(`${problems.join("\n")}\nRun bun run icons, then commit the generated files.`);
    process.exitCode = 1;
  } else {
    console.log(
      check ? `${Object.keys(files).length} brand assets are up to date.` : "Brand assets written.",
    );
  }
}

if (import.meta.main) await main();
