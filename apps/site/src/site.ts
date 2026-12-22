import { readFileSync } from "node:fs";
import { bakeHead, escapeAttr, faqJsonLd, jsonLd, llmsTxt, type Alternate } from "@gusnips/vite";
import { THEME } from "@enarro/shared";
import { HELP } from "@enarro/ui/help";
import { iconSvg, type IconName } from "@enarro/ui/icons";
import { VIDEO_TEMPLATES, videoTemplateText, type VideoTemplateId } from "@enarro/shared/templates";
import { z } from "zod";
import en from "./locales/en.json";
import ptBR from "./locales/pt-BR.json";
import es from "./locales/es.json";

export const locales = ["en", "pt-BR", "es"] as const;
type Locale = (typeof locales)[number];
/** One page per review, for people who look up what that team asks for. */
export const videoPages = [
  "google-oauth",
  "meta-app-review",
  "tiktok-app-review",
  "slack-marketplace",
] as const satisfies readonly VideoTemplateId[];
type VideoPage = (typeof videoPages)[number];
export const pages = ["home", ...videoPages, "privacy", "terms"] as const;
type Page = (typeof pages)[number] | "notFound";
type Catalog = typeof en;
type FilmCopy = Catalog["home"]["film"];
export const catalogs: Record<Locale, Catalog> = { en, "pt-BR": ptBR, es };
export const origin = "https://enarro.app";
const languageNames = { en: "English", "pt-BR": "Português", es: "Español" };
const sourceUrl = "https://github.com/owe-br/enarro";
// The permanent extension ID's store page.
const storeUrl = "https://chromewebstore.google.com/detail/eaacffipoingejpojffdiifkkgffbaib";

// Chapter starts in ms, with the round icon each chapter button carries. `still` is the frame a
// chapter rests on in the reduced-motion slideshow when its last millisecond is not the clearest.
export const filmChapters = [
  { id: "describe", start: 0, icon: "messageCircle", dot: "graphite" },
  { id: "answer", start: 2400, icon: "circleHelp", dot: "blue" },
  { id: "plan", start: 4300, still: 7400, icon: "listChecks", dot: "gold" },
  { id: "watch", start: 7600, still: 9450, icon: "mousePointerClick", dot: "rose" },
  { id: "take-over", start: 10500, still: 12300, icon: "hand", dot: "graphite" },
  { id: "video", start: 13400, icon: "video", dot: "blue" },
] as const satisfies readonly {
  id: string;
  start: number;
  still?: number;
  icon: IconName;
  dot: string;
}[];
export const filmDuration = 20_500;

// The sample's own record: its size and length come from the recording, not from the copy.
const sampleMedia = z
  .object({
    media: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      durationSeconds: z.number().positive(),
    }),
  })
  .transform(({ media }) => ({
    width: media.width,
    height: media.height,
    seconds: Math.round(media.durationSeconds),
  }))
  .parse(
    JSON.parse(readFileSync(new URL("../assets/sample/source.json", import.meta.url), "utf8")),
  );

// The landing quotes the shipped captions file, so the excerpt can never drift from the download.
const sampleCues = readFileSync(
  new URL("../assets/sample/walkthrough.vtt", import.meta.url),
  "utf8",
)
  .split(/\n\n+/)
  .map((block) => block.split("\n"))
  .filter((lines) => lines[0]?.includes("-->"))
  .slice(0, 4)
  .map(([timing = "", ...text]) => ({
    start: timing.split(" --> ")[0] ?? "",
    text: text.join(" "),
  }));

export function isVideoPage(page: Page): page is VideoPage {
  return videoPages.some((id) => id === page);
}

export function route(locale: Locale, page: Page): string {
  if (page === "home") return `/${locale}`;
  if (isVideoPage(page)) return `/${locale}/videos/${page}`;
  return `/${locale}/${page === "notFound" ? "404" : page}`;
}

/** A page's share card, as a path inside dist. Every language has its own home card, and every page
 * of a language (the video and legal pages too) shows it. `assets/og.png` is the fallback for the 404s. */
export const ogFallback = "assets/og.png";
export const ogCard = (locale: Locale): string => `assets/og/home.${locale}.png`;

export function alternates(page: Page): Alternate[] {
  if (page === "notFound") return [];
  return [
    ...locales.map((locale) => ({ hreflang: locale, href: origin + route(locale, page) })),
    { hreflang: "x-default", href: origin + route("en", page) },
  ];
}

const template = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="${THEME.themeColor.light}">
  <title>Enarro</title>
  <meta name="description" content="Enarro">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="https://enarro.app/en">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Enarro">
  <meta property="og:title" content="Enarro">
  <meta property="og:description" content="Enarro">
  <meta property="og:url" content="https://enarro.app/en">
  <meta property="og:image" content="${origin}/${ogFallback}">
  <meta property="og:image:alt" content="${escapeAttr(en.home.heading)}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${origin}/${ogFallback}">
  <link rel="icon" href="/favicon.ico" sizes="32x32">
  <link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">
  <link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
  <link rel="manifest" href="/assets/site.webmanifest">
  <link rel="preload" href="/assets/ui/fonts/schibsted-grotesk-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/assets/style.css">
</head>
<body><div id="root"></div></body>
</html>`;

// The theme pre-paint file is a classic script at the end of <head> so the saved theme is on
// <html> before the first frame. The other three are modules: the theme control (every page), the
// film (the landing) and the help panel (Portuguese pages).
const prePaintScript = '<script src="/assets/theme.js"></script>';
const themeControlScript = '<script type="module" src="/assets/theme-control.js"></script>';
const filmScript = '<script type="module" src="/assets/film.js"></script>';
const helpScript = '<script type="module" src="/assets/help.js"></script>';

function icon(name: IconName, size = 20): string {
  return iconSvg(name, size);
}

/** The logo mark. `onDeep` keeps the light brackets on deep graphite blocks in both themes. */
function mark(size: number, onDeep = false): string {
  const image = (tone: "light" | "dark", className?: string) =>
    `<img${className ? ` class="${className}"` : ""} src="/assets/ui/mark-${tone}.svg" width="${size}" height="${size}" alt="">`;
  if (onDeep) return image("dark");
  return image("light", "theme-light-only") + image("dark", "theme-dark-only");
}

function paragraphs(items: string[]): string {
  return items
    .map(
      (text) =>
        `<p>${escapeAttr(text).replaceAll("contato@openwings.com.br", '<a href="mailto:contato@openwings.com.br">contato@openwings.com.br</a>')}</p>`,
    )
    .join("");
}

const themeModes = [
  ["light", "sun"],
  ["dark", "moon"],
  ["system", "monitor"],
] as const satisfies readonly (readonly [string, IconName])[];

/** Light, dark or the system's, as three radios. Each copy of the control is hidden until
 * theme-control.ts runs, because only that script can set a theme. */
function themeChoice(copy: Catalog, where: "nav" | "footer"): string {
  const c = copy.common;
  const options = themeModes
    .map(
      ([mode, iconName]) =>
        `<label class="theme-option">${icon(iconName)}<span>${escapeAttr(c.themes[mode])}</span><input type="radio" autocomplete="off" name="theme-${where}" value="${mode}"></label>`,
    )
    .join("");
  return `<fieldset class="theme-choice"><legend>${escapeAttr(c.theme)}</legend>${options}</fieldset>`;
}

function themeMenu(copy: Catalog): string {
  const icons = themeModes
    .map(
      ([mode, iconName]) => `<span class="theme-icon theme-icon-${mode}">${icon(iconName)}</span>`,
    )
    .join("");
  return `<details class="menu theme" name="nav-menu" data-theme-choice hidden><summary>${icons}<span class="sr-only">${escapeAttr(copy.common.theme)}: <span class="theme-name"></span></span></summary><div class="menu-panel">${themeChoice(copy, "nav")}</div></details>`;
}

/** Help, for people reading in Portuguese: the help pages exist in no other language. */
function helpLink(locale: Locale, copy: Catalog): string {
  if (locale !== HELP.locale) return "";
  const label = escapeAttr(copy.common.help);
  return `<a class="help" href="${HELP.url}" data-featury-open="search" aria-label="${label}" title="${label}">${icon("circleHelp", 18)}<span>${label}</span></a>`;
}

function header(locale: Locale, page: Page, copy: Catalog): string {
  const c = copy.common;
  const languagePage = page === "notFound" ? "home" : page;
  const sections =
    page === "home"
      ? `<ul class="nav-links">${(["how", "jobs", "ai", "faq"] as const)
          .map((id) => `<li><a href="#${id}">${escapeAttr(copy.home.nav[id])}</a></li>`)
          .join("")}</ul>`
      : "";
  return `<a class="skip" href="#main">${escapeAttr(c.skip)}</a>
  <header class="topbar${page === "home" ? " home" : ""}"><nav class="nav" aria-label="${escapeAttr(c.navLabel)}">
    <a class="brand" href="/${locale}" aria-label="Enarro: ${escapeAttr(c.home)}">${mark(30)}<span>Enarro</span></a>
    ${sections}
    ${helpLink(locale, copy)}
    <details class="menu lang" name="nav-menu"><summary>${icon("globe", 18)}<span class="sr-only">${escapeAttr(c.language)}: </span><span>${languageNames[locale]}</span>${icon("chevronDown", 16)}</summary><ul class="menu-panel">${locales.map((language) => `<li><a href="${route(language, languagePage)}" lang="${language}" hreflang="${language}"${language === locale ? ' aria-current="page"' : ""}>${languageNames[language]}</a></li>`).join("")}</ul></details>
    ${themeMenu(copy)}
    <a class="button primary" href="${storeUrl}">${escapeAttr(c.addToChrome)}</a>
  </nav></header>`;
}

function videoLinks(locale: Locale): [href: string, name: string][] {
  return videoPages.map((id) => [route(locale, id), videoTemplateText(id, locale).name]);
}

function footer(locale: Locale, copy: Catalog): string {
  const c = copy.common;
  const f = c.footer;
  const home = `/${locale}`;
  const links = (items: [string, string][]) =>
    `<ul>${items.map(([href, label]) => `<li><a href="${href}">${escapeAttr(label)}</a></li>`).join("")}</ul>`;
  return `<footer class="footer"><div class="footer-inner">
    <div class="footer-brand"><a class="brand" href="${home}" aria-label="Enarro: ${escapeAttr(c.home)}">${mark(32, true)}<span>Enarro</span></a><p>${escapeAttr(f.tagline)}</p></div>
    <nav class="footer-links" aria-label="${escapeAttr(f.label)}">
      <div><h2 class="footer-title">Enarro</h2>${links([
        [`${home}#how`, copy.home.nav.how],
        [`${home}#jobs`, copy.home.nav.jobs],
        [`${home}#faq`, copy.home.nav.faq],
        [sourceUrl, f.source],
      ])}</div>
      <div><h2 class="footer-title">${escapeAttr(f.videos)}</h2>${links(videoLinks(locale))}</div>
      <div><h2 class="footer-title">${escapeAttr(f.legal)}</h2>${links([
        [`${home}/privacy`, c.privacy],
        [`${home}/terms`, c.terms],
      ])}</div>
    </nav>
    <div class="footer-theme" data-theme-choice hidden>${themeChoice(copy, "footer")}</div>
    <p class="footer-operator">${escapeAttr(f.operator)} <!--email_off--><a href="mailto:contato@openwings.com.br">contato@openwings.com.br</a><!--email_on--></p>
  </div></footer>`;
}

function brackets(): string {
  return '<span class="brackets" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
}

function cursor(kind: "agent" | "you", label: string): string {
  return `<span class="cursor cursor-${kind}"><span class="cursor-body"><svg viewBox="0 0 24 24" width="26" height="26"><path d="M4.04 4.69a.5.5 0 0 1 .65-.65l16 6.5a.5.5 0 0 1-.06.95l-6.13 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.12a.5.5 0 0 1-.95.07z"/></svg><b class="cursor-label">${escapeAttr(label)}</b></span></span>`;
}

function agentMessage(className: string, body: string): string {
  return `<div class="msg agent ${className}"><span class="avatar">${mark(20)}</span><div class="bubble">${body}</div></div>`;
}

function dots(): string {
  return '<span class="dots"><i></i><i></i><i></i></span>';
}

function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match));
}

/** One span per word, so the typing can reveal a word at a time and every language still wraps. */
function words(text: string): string {
  return text
    .split(" ")
    .map((word) => `<span>${escapeAttr(word)}</span>`)
    .join(" ");
}

// The example's own clock: the recording's seconds, not the film's. The click is logged at 0:13,
// the agent names step 1 at 0:05 and step 2 (the hand-over) at 0:19. The film replays it sped up.
const stepOneAt = "0:05";
const clickedAt = "0:13";
const stepTwoAt = "0:19";
const appHost = "app.fennel.example";
const idHost = "id.fennel.example";

/** "Step 2 of 2: You sign in at Fennel ID", as the live bar and the folded plan show it. */
function progress(f: FilmCopy, step: number): string {
  const p = f.panel;
  return `${fill(p.progress, { current: step, total: p.planSteps.length })}: ${p.planSteps[step - 1] ?? ""}`;
}

function segmented(tab: string, screen: string, selected: "tab" | "screen"): string {
  return `<span class="segmented"><span${selected === "tab" ? ' class="on"' : ""}>${icon("appWindow", 16)}<span class="fit fit-2">${escapeAttr(tab)}</span></span><span${selected === "screen" ? ' class="on"' : ""}>${icon("monitor", 16)}<span class="fit fit-2">${escapeAttr(screen)}</span></span></span>`;
}

function resultCard(f: FilmCopy, title: string, meta: string, thumb: string): string {
  const p = f.panel;
  return `<div class="result">
    <span class="thumb"><span class="thumb-frame">${thumb}</span>${brackets()}</span>
    <span class="result-text"><b>${escapeAttr(title)}</b><span>${escapeAttr(meta)}</span></span>
    <span class="result-actions"><span class="fake-button primary small">${icon("play", 14)}${escapeAttr(p.play)}</span><span class="fake-button quiet small">${icon("download", 14)}${escapeAttr(p.download)}</span><span class="fake-button quiet small">${icon("externalLink", 14)}${escapeAttr(p.open)}</span></span>
  </div>`;
}

/** The made-up planner, with every state in the markup: the animations show the one that fits.
 * Event titles are at most 11 characters in every language, so they fit a 127 u column. */
function fennel(f: FilmCopy): string {
  const a = f.app;
  const person = (initials: string, tone: string) =>
    `<i class="avatar-dot tone-${tone}">${initials}</i>`;
  const people = [
    ["MA", "sage"],
    ["NO", "sky"],
    ["TH", "butter"],
    ["AN", "rose"],
  ] as const;
  const [standup = "", sprint = "", retro = ""] = a.native;
  const [design = "", lunch = "", call = "", dentist = "", demo = ""] = a.imported;
  const event = (title: string, time: string, tone: string, imported = false) =>
    `<p class="f-event tone-${tone}${imported ? " f-import" : ""}"><b class="fit">${escapeAttr(title)}</b><span class="f-time"><span>${time}</span>${imported ? icon("link", 16) : ""}</span></p>`;
  const week = [
    [event(standup, "9:30", "sage"), event(design, "11:00", "butter", true)],
    [event(sprint, "10:00", "sky"), event(lunch, "12:30", "butter", true)],
    [event(call, "14:00", "butter", true)],
    [event(retro, "15:00", "rose"), event(dentist, "17:30", "butter", true)],
    [event(demo, "15:00", "butter", true)],
  ];
  const nav: [IconName, string][] = [
    ["clock", a.nav[0] ?? ""],
    ["layoutGrid", a.nav[1] ?? ""],
    ["users", a.nav[2] ?? ""],
    ["settings", a.nav[3] ?? ""],
  ];
  return `<div class="fennel">
    <div class="f-side">
      <p class="f-brand"><i class="f-logo">F</i><b>${escapeAttr(a.name)}</b></p>
      <ul class="f-nav">${nav.map(([name, label], index) => `<li${index === 0 ? ' class="on"' : ""}>${icon(name, 20)}<span class="fit">${escapeAttr(label)}</span></li>`).join("")}</ul>
      <p class="f-user">${person("MA", "sage")}<span class="fit">${escapeAttr(a.user)}</span></p>
    </div>
    <div class="f-appbar"><i class="f-logo">F</i><b>${escapeAttr(a.name)}</b><span class="f-stack">${people
      .slice(0, 3)
      .map(([initials, tone]) => person(initials, tone))
      .join("")}</span></div>
    <div class="f-main">
      <div class="f-head"><p><b class="f-title fit">${escapeAttr(a.title)}</b><span class="f-sub fit">${escapeAttr(a.sub)}</span></p><span class="f-stack">${people.map(([initials, tone]) => person(initials, tone)).join("")}</span></div>
      <div class="f-banner f-banner-a"><span class="f-circle dot-blue">${icon("link", 24)}</span><span class="f-banner-text"><b class="fit">${escapeAttr(a.bannerTitle)}</b><span class="fit fit-2">${escapeAttr(a.bannerText)}</span></span><span class="f-connect" data-aim="connect"><span class="fit">${escapeAttr(a.connect)}</span></span></div>
      <div class="f-banner f-banner-c"><span class="f-circle dot-graphite">${icon("check", 24)}</span><span class="f-banner-text"><b class="fit">${escapeAttr(a.connectedTitle)}</b><span class="fit fit-2">${escapeAttr(a.connectedText)}</span></span><span class="f-pill"><span class="fit">${escapeAttr(a.connected)}</span></span></div>
      <div class="f-week">${a.days
        .map(
          (day, index) =>
            `<div class="f-day"${index === 4 ? ' data-aim="friday"' : ""}><p class="f-dayhead"><span class="fit">${escapeAttr(day)}</span><b class="f-date${index === 0 ? " today" : ""}">${index + 2}</b></p><div class="f-cards">${week[index]?.join("") ?? ""}</div></div>`,
        )
        .join("")}</div>
    </div>
  </div>`;
}

function fennelId(f: FilmCopy): string {
  const a = f.app;
  return `<div class="idp"><div class="idp-card">
    <p class="idp-brand"><span class="dot dot-graphite">${icon("lock", 22)}</span><b class="fit">${escapeAttr(a.idName)}</b></p>
    <p class="idp-title fit">${escapeAttr(a.signIn)}</p>
    <p class="idp-sub fit">${escapeAttr(a.idText)}</p>
    <p class="idp-label fit">${escapeAttr(a.email)}</p>
    <p class="idp-field" data-aim="email"><span class="idp-email">${escapeAttr(a.emailValue)}</span></p>
    <p class="idp-label fit">${escapeAttr(a.password)}</p>
    <p class="idp-field" data-aim="password"><span class="idp-secret">${"•".repeat(9)}</span></p>
    <p class="idp-go" data-aim="continue"><span class="fit">${escapeAttr(a.continue)}</span></p>
  </div></div>`;
}

function fileChip(name: IconName, label: string, className: string, aim = ""): string {
  return `<span class="chip-slot ${className}" data-label="${escapeAttr(label)}"><span class="file-chip"${aim ? ` data-aim="${aim}"` : ""}>${icon(name, 18)}<span class="fit">${escapeAttr(label)}</span></span></span>`;
}

function bar(f: FilmCopy): string {
  return `<div class="bar"><span class="bar-dots"><i></i><i></i><i></i></span><span class="bar-tab"><i class="bar-fav"></i><span class="fit">${escapeAttr(f.app.name)}</span></span><span class="bar-address">${icon("lock", 16)}<span class="url"><span class="url-app">${appHost}/week</span><span class="url-id">${idHost}/sign-in</span></span></span></div>`;
}

/** The player's dark matte, control bar and light brackets. The caption and the big Play button
 * sit in `.player-over`, above the footage, which is the lifted page itself and not a copy. */
function player(video: string): string {
  return `<div class="player">${brackets()}<div class="player-bar"><span class="pp">${icon("play", 20)}${icon("pause", 20)}</span><span class="clock"></span><span class="seek"><i></i></span><span class="cc">${icon("captions", 24)}</span>${fileChip("video", video, "chip-video")}</div></div>`;
}

function playerOver(f: FilmCopy): string {
  const [one = "", two = ""] = f.panel.planSteps;
  return `<div class="player-over"><p class="caption"><span class="cap-1">${escapeAttr(one)}</span><span class="cap-2">${escapeAttr(two)}</span></p><span class="big-play" data-aim="play">${icon("play", 34)}</span></div>`;
}

function runPlan(f: FilmCopy, step: 0 | 1 | 2, late = false): string {
  const hint = step
    ? `<span class="run-hint fit fit-2${late ? " late" : ""}">${escapeAttr(progress(f, step))}</span>`
    : "";
  return `<p class="run-plan">${icon("chevronRight", 18)}<span class="run-lines"><span class="run-title fit fit-2">${escapeAttr(fill(f.panel.planSummary, { title: f.panel.planTitle }))}</span>${hint}</span></p>`;
}

function row(time: string, step: string, className = ""): string {
  return `<li${className ? ` class="${className}"` : ""}><span class="j-time">${time}</span><span class="j-step">${step}</span></li>`;
}

/** The click's logged row. `settling` first shows it as the agent's live "Clicking ..." line. */
function clickRow(f: FilmCopy, settling = false): string {
  const control = { control: f.app.connect };
  const done = escapeAttr(fill(f.panel.clicked, control));
  if (!settling) return row(clickedAt, `<span class="fit fit-2">${done}</span>`);
  return row(
    clickedAt,
    `<span class="slot"><span class="step-live fit fit-2">${escapeAttr(fill(f.panel.clicking, control))}</span><span class="step-done fit fit-2">${done}</span></span>`,
    "row-click",
  );
}

function liveRow(f: FilmCopy): string {
  return row("", `<span class="fit fit-2">${escapeAttr(f.panel.choosing)}</span>`, "choosing");
}

function takeoverCard(f: FilmCopy): string {
  const p = f.panel;
  return `<div class="takeover">
    <div class="card-head"><span class="dot dot-gold">${icon("hand", 22)}</span><b class="fit">${escapeAttr(p.inControl)}</b></div>
    <p class="help fit fit-4">${escapeAttr(p.takeoverHelp)}</p>
    <p class="quote"><span class="fit fit-3">${escapeAttr(p.handoff)}</span></p>
  </div>`;
}

/** The plan is two cards, as in the extension: the steps, then what to record, the sites, Start
 * recording and the pencil that focuses the composer. The extension also prints `tabHint`, the
 * password row and the tab line. The film leaves them out so the cards fit the thread, and the
 * promise line says what it promises. The pencil has no label here (the stage is decorative and
 * the panel is too narrow for two labelled buttons). */
function planCard(f: FilmCopy, steps: readonly string[], version: "v1" | "v2"): string {
  const p = f.panel;
  return `<div class="plan plan-${version}">
    <div class="plan-card">
      <div class="plan-head"><span class="dot dot-graphite">${icon("listChecks", 20)}</span><span class="plan-titles"><b class="fit fit-2">${escapeAttr(p.planTitle)}</b><span class="fit">${escapeAttr(p.planMeta)}</span></span></div>
      <ol class="plan-steps">${steps.map((step, index) => `<li${version === "v2" && index === 1 ? ' class="edited"' : ""}><span class="fit fit-2">${escapeAttr(step)}</span></li>`).join("")}</ol>
    </div>
    <div class="plan-start">
      <div class="plan-block"><p class="label fit">${escapeAttr(p.whatToRecord)}</p>${segmented(p.thisTab, p.screenOrWindow, "tab")}</div>
      <div class="plan-block"><p class="label fit">${escapeAttr(p.sites)}</p><p class="plan-sites"><span class="site">${appHost}</span><span class="site">${idHost}</span></p></div>
      <div class="plan-actions"><span class="btn record"${version === "v2" ? ' data-aim="start"' : ""}><i class="rec-mark"></i><span class="fit fit-2">${escapeAttr(p.start)}</span></span><span class="btn quiet edit">${icon("pencil", 18)}</span></div>
      <p class="plan-promise fit fit-3">${escapeAttr(version === "v2" ? p.yourSteps : p.promise)}</p>
    </div>
  </div>`;
}

/** Four of the kinds of video the extension opens on. */
const welcomeCards = [
  ["google-oauth", "graphite"],
  ["meta-app-review", "blue"],
  ["tour", "gold"],
  ["how-to", "rose"],
] as const satisfies readonly (readonly [VideoTemplateId, string])[];

/** The thread is a set of finished frames in one place. Each repeats what stays where it was and
 * switches in a millisecond, so only what is new moves. A card that gives way to a row has its own
 * frame, because opacity cannot free the space. The welcome cards clamp to one line (the extension
 * clamps to three). */
function frames(f: FilmCopy, locale: Locale): string {
  const p = f.panel;
  const folded = `<p class="folded">${icon("chevronRight", 18)}<span class="fit fit-2">${escapeAttr(fill(p.earlierPlan, { title: p.planTitle }))}</span></p>`;
  const reply = `<p class="msg person m-reply"><span class="bubble"><span class="fit fit-2">${escapeAttr(p.reply)}</span></span></p>`;
  return `
    <div class="frame f-empty">
      <p class="welcome">${brackets()}<b class="fit fit-2">${escapeAttr(p.heading)}</b></p>
      <p class="site-chip">${icon("globe", 18)}<span class="mono">${appHost}</span></p>
      <ul class="cards">${welcomeCards
        .map(([id, dot]) => {
          const { name, summary } = videoTemplateText(id, locale);
          return `<li class="welcome-card"><span class="dot dot-${dot}">${icon(VIDEO_TEMPLATES[id].icon, 20)}</span><span class="card-text"><b class="fit">${escapeAttr(name)}</b><span class="clip">${escapeAttr(summary)}</span></span></li>`;
        })
        .join("")}</ul>
      <span class="btn quiet record-free">${icon("video", 18)}<span class="fit">${escapeAttr(p.recordWithoutAi)}</span></span>
    </div>
    <div class="frame f-chat">
      <p class="msg person m-prompt"><span class="bubble"><span class="fit fit-3">${escapeAttr(p.prompt)}</span></span></p>
      <div class="slot m-ask">${agentMessage("m-wait", dots())}${agentMessage("m-question", `<p class="fit fit-5">${escapeAttr(p.question)}</p>`)}</div>
      <div class="slot m-answer-slot">
        <div class="choices"><p class="chips"><span class="chip" data-aim="chip-tab">${icon("appWindow", 18)}<span class="fit">${escapeAttr(p.thisTab)}</span></span><span class="chip">${icon("monitor", 18)}<span class="fit">${escapeAttr(p.screenOrWindow)}</span></span></p><p class="hint fit">${escapeAttr(p.hint)}</p></div>
        <p class="msg person m-answer"><span class="bubble"><span class="fit">${escapeAttr(p.thisTab)}</span></span></p>
      </div>
      ${agentMessage("m-thinking", dots())}
    </div>
    <div class="frame f-plan1">${planCard(f, p.planStepsV1, "v1")}</div>
    <div class="frame f-reply">${folded}${reply}${agentMessage("m-dots", dots())}</div>
    <div class="frame f-plan2">${folded}${reply}${planCard(f, p.planSteps, "v2")}</div>
    <div class="frame f-run f-run1">${runPlan(f, 1, true)}<ol class="journal">${liveRow(f)}</ol></div>
    <div class="frame f-run f-run2">${runPlan(f, 1)}<ol class="journal">${clickRow(f, true)}${liveRow(f)}</ol></div>
    <div class="frame f-run f-run3">${runPlan(f, 2)}<ol class="journal">${clickRow(f)}</ol>${takeoverCard(f)}</div>
    <div class="frame f-run f-run4">${runPlan(f, 2)}<ol class="journal">${clickRow(f)}${row(stepTwoAt, `<span class="fit fit-2">${escapeAttr(p.handedOver)}</span><small class="fit">${escapeAttr(p.controlTime)}</small>`, "row-handoff")}${liveRow(f)}</ol></div>
    <div class="frame f-done">
      ${runPlan(f, 0)}
      <p class="summary">${icon("chevronRight", 18)}<span class="fit">${escapeAttr(p.finished)}</span></p>
      <div class="report"><p class="label fit">${escapeAttr(p.reportLabel)}</p>${agentMessage("m-report", `<p class="fit fit-3">${escapeAttr(p.report)}</p>`)}<p class="report-help fit fit-2">${escapeAttr(p.reportHelp)}</p></div>
    </div>`;
}

function liveBar(f: FilmCopy): string {
  const p = f.panel;
  return `<div class="live">
    <p class="live-top"><span class="rec"><i class="rec-dot"></i><b>${escapeAttr(p.recording)}</b></span><span class="timer"></span></p>
    <p class="live-step"><span class="hint-s1 clip">${escapeAttr(progress(f, 1))}</span><span class="hint-control clip">${escapeAttr(p.inControl)}</span><span class="hint-s2 clip">${escapeAttr(progress(f, 2))}</span></p>
    <p class="live-actions"><span class="slot"><span class="btn quiet take-over">${icon("hand", 18)}<span class="fit">${escapeAttr(p.takeOver)}</span></span><span class="btn primary give" data-aim="give"><span class="fit">${escapeAttr(p.giveBack)}</span></span></span><span class="btn stop">${icon("square", 16)}<span class="fit">${escapeAttr(p.stop)}</span></span></p>
  </div>`;
}

/** The extension's composer: a field with the placeholder or the typed words, then the model chip
 * and, after the first message only, New recording. */
function composer(f: FilmCopy): string {
  const p = f.panel;
  return `<div class="composer">
    <div class="field" data-aim="composer"><span class="field-text"><span class="placeholder ph-empty fit fit-3">${escapeAttr(p.placeholder)}</span><span class="placeholder ph-changes fit fit-2">${escapeAttr(p.changesPlaceholder)}</span><span class="typed typed-prompt">${words(p.prompt)}</span><span class="typed typed-reply">${words(p.reply)}</span></span><span class="send" data-aim="send">${icon("arrowUp", 22)}<span class="send-armed">${icon("arrowUp", 22)}</span></span></div>
    <div class="tools"><span class="model">${icon("messageCircle", 18)}<span class="fit">${escapeAttr(p.model)}</span>${icon("chevronDown", 16)}</span><span class="new-recording">${icon("squarePen", 18)}<span class="fit">${escapeAttr(p.newRecording)}</span></span></div>
  </div>`;
}

function dock(f: FilmCopy, locale: Locale): string {
  return `<div class="dock">
    <div class="dock-head">${mark(24)}<b>Enarro</b><span class="dock-icons"><span class="round">${icon("squarePen", 20)}</span><span class="round">${icon("layoutGrid", 20)}</span><span class="round">${icon("settings", 20)}</span></span></div>
    ${liveBar(f)}
    <div class="thread">${frames(f, locale)}</div>
    ${composer(f)}
  </div>`;
}

/** The two files the page becomes, written from the same two steps. */
function sheets(f: FilmCopy): string {
  const p = f.panel;
  const [one = "", two = ""] = p.planSteps;
  const cue = (time: string, text: string, n: number) =>
    `<li class="cue-row cue-${n}"><span class="cue-at">${time}</span><span class="fit fit-2">${escapeAttr(text)}</span></li>`;
  const line = (n: number, time: string, text: string) =>
    `<li class="guide-row guide-${n}"><span class="guide-n"><b>${n}</b><b class="on">${n}</b></span><span class="guide-at">${time}</span><span class="fit fit-2">${escapeAttr(text)}</span></li>`;
  return `<div class="sheets">
    <section class="sheet sheet-captions">${fileChip("captions", p.captionsFile, "chip-captions")}<ol class="cue-rows">${cue(stepOneAt, one, 1)}${cue(stepTwoAt, two, 2)}</ol></section>
    <section class="sheet sheet-guide">${fileChip("fileText", p.guideFile, "chip-guide", "nudge")}<p class="guide-title fit fit-2">${escapeAttr(p.planTitle)}</p><p class="guide-plan fit">${escapeAttr(p.guidePlan)}</p><p class="guide-note fit fit-3">${escapeAttr(p.guideNote)}</p><ol class="guide-rows">${line(1, stepOneAt, one)}${line(2, stepTwoAt, two)}</ol><p class="guide-footer fit fit-3">${escapeAttr(p.guideFooter)}</p></section>
  </div>`;
}

function stage(f: FilmCopy, locale: Locale, video: string): string {
  return `<div class="stage" aria-hidden="true">
    ${bar(f)}
    ${player(video)}
    <div class="take"><div class="page">${fennel(f)}${fennelId(f)}</div>${brackets()}</div>
    ${playerOver(f)}
    ${dock(f, locale)}
    ${sheets(f)}
    ${cursor("agent", "Enarro")}
    ${cursor("you", f.panel.you)}
  </div>`;
}

function film(locale: Locale, copy: Catalog): string {
  const f = copy.home.film;
  const chapterCount = String(filmChapters.length);
  return `<section class="film" id="how" aria-labelledby="film-title" data-film data-duration="${filmDuration}">
    <h2 class="sr-only" id="film-title">${escapeAttr(copy.home.nav.how)}</h2>
    <div class="film-frame">
      <div class="tints" aria-hidden="true"><i class="tint-sky"></i><i class="tint-butter"></i><i class="tint-rose"></i><i class="tint-stone"></i></div>
      ${stage(f, locale, copy.home.jobs.help.files.video)}
    </div>
    <div class="film-bar">
      <div class="film-controls" hidden>
        <button type="button" class="film-toggle" data-play="${escapeAttr(f.play)}" data-pause="${escapeAttr(f.pause)}" data-again="${escapeAttr(f.again)}">${icon("pause", 16)}${icon("play", 16)}${icon("rotateCcw", 16)}<span class="film-toggle-label">${escapeAttr(f.play)}</span></button>
        <input class="film-scrubber" type="range" min="0" max="${filmDuration}" step="100" value="0" aria-label="${escapeAttr(f.position)}" data-value-text="${escapeAttr(f.valueText.replace("{count}", chapterCount))}">
      </div>
      <p class="film-label">${icon("info", 16)}<span>${escapeAttr(f.label)}</span></p>
    </div>
    <ol class="chapters">${filmChapters
      .map((chapter, index) => {
        const entry = f.chapters[index];
        if (!entry) throw new Error(`Missing film chapter ${chapter.id}`);
        const still = "still" in chapter ? ` data-still="${chapter.still}"` : "";
        return `<li class="chapter" id="${chapter.id}" data-start="${chapter.start}"${still}><h3 class="chapter-title"><span class="chapter-icon dot dot-${chapter.dot}">${icon(chapter.icon, 18)}</span><span>${escapeAttr(entry.title)}</span></h3><p>${escapeAttr(entry.body)}</p></li>`;
      })
      .join("")}</ol>
  </section>`;
}

function hero(locale: Locale, copy: Catalog): string {
  const h = copy.home;
  return `<section class="hero" aria-labelledby="hero-title">
    <div class="hero-copy">
      <h1 id="hero-title">${escapeAttr(h.heading)}</h1>
      <p class="lede">${escapeAttr(h.intro)}</p>
      <a class="button primary large" href="${storeUrl}">${escapeAttr(copy.common.addToChrome)}</a>
      <p class="availability">${icon("info", 18)}<span>${escapeAttr(h.availability)}</span></p>
    </div>
    ${film(locale, copy)}
  </section>`;
}

function sample(copy: Catalog): string {
  const s = copy.home.sample;
  const files = [
    ["walkthrough.mp4", s.video, ".mp4", "video"],
    ["walkthrough.vtt", s.captions, ".vtt", "captions"],
    ["walkthrough.md", s.guide, ".md", "fileText"],
    ["walkthrough.json", s.log, ".json", "scrollText"],
  ] as const;
  return `<section class="section sample" id="sample" aria-labelledby="sample-title">
    <div class="split sample-grid">
      <div class="split-head sample-head"><h2 id="sample-title">${escapeAttr(s.heading)}</h2><p>${escapeAttr(s.body)}</p><p class="facts">${escapeAttr(s.facts.replace("{seconds}", String(sampleMedia.seconds)))}</p></div>
      <div class="sample-files">
        <ul class="files">${files.map(([name, label, extension, iconName]) => `<li><a href="/assets/sample/${name}" download>${icon(iconName, 18)}<span>${escapeAttr(label)}</span><span class="extension">${extension}</span>${icon("download", 16)}</a></li>`).join("")}</ul>
        <figure class="cues"><figcaption>${escapeAttr(s.excerpt)}</figcaption><ol lang="en">${sampleCues.map((cue) => `<li><span class="cue-time">${escapeAttr(cue.start)}</span><span>${escapeAttr(cue.text)}</span></li>`).join("")}</ol></figure>
      </div>
      <div class="sample-media">
        <div class="sample-player">${brackets()}<video controls playsinline preload="none" width="${sampleMedia.width}" height="${sampleMedia.height}" poster="/assets/sample/poster.webp" aria-label="${escapeAttr(s.player)}"><source src="/assets/sample/walkthrough.mp4" type="video/mp4"><track kind="captions" src="/assets/sample/walkthrough.vtt" srclang="en" label="English" default><a href="/assets/sample/walkthrough.mp4">${escapeAttr(s.video)}</a></video></div>
        <p class="note">${escapeAttr(s.fallback)}</p>
      </div>
    </div>
  </section>`;
}

function personBubble(text: string, label: string): string {
  return `<div class="example"><span class="example-label">${escapeAttr(label)}</span><p class="msg person">${escapeAttr(text)}</p></div>`;
}

function jobs(locale: Locale, copy: Catalog): string {
  const j = copy.home.jobs;
  const f = copy.home.film;
  const fileRow = (
    [
      ["video", j.help.files.video],
      ["captions", j.help.files.captions],
      ["fileText", j.help.files.guide],
    ] as const
  )
    .map(([iconName, label]) => `<li>${icon(iconName, 18)}<span>${escapeAttr(label)}</span></li>`)
    .join("");
  const reviewLinks = videoLinks(locale)
    .map(([href, name]) => `<li><a href="${href}">${escapeAttr(name)}</a></li>`)
    .join("");
  const items: {
    id: string;
    tint: string;
    dot: string;
    icon: IconName;
    words: { title: string; body: string; prompt: string };
    extra?: string;
    art: string;
  }[] = [
    {
      id: "demo",
      tint: "butter",
      dot: "gold",
      icon: "clapperboard",
      words: j.demo,
      art: `<div class="plan plan-mini"><p class="plan-title">${icon("listChecks", 18)}${escapeAttr(j.demo.planTitle)}</p><ol class="plan-steps">${j.demo.steps.map((step) => `<li>${escapeAttr(step)}</li>`).join("")}</ol></div>`,
    },
    {
      id: "help",
      tint: "sky",
      dot: "blue",
      icon: "circleHelp",
      words: j.help,
      art: `<ul class="file-row">${fileRow}</ul>`,
    },
    {
      id: "release",
      tint: "rose",
      dot: "rose",
      icon: "film",
      words: j.release,
      art: resultCard(
        f,
        j.release.resultTitle,
        j.release.resultMeta,
        '<span class="dark-thumb"><i></i><i></i><i></i></span>',
      ),
    },
    {
      id: "review",
      tint: "band",
      dot: "graphite",
      icon: "monitor",
      words: j.review,
      extra: `<p class="job-links-label" id="review-links">${escapeAttr(j.review.linksLabel)}</p><ul class="job-links" aria-labelledby="review-links">${reviewLinks}</ul>`,
      art: `<div class="review-fragment"><p class="plan-source"><span class="plan-label">${escapeAttr(f.panel.source)}</span>${segmented(f.panel.tab, f.panel.screen, "screen")}</p><div class="status-control">${icon("hand", 18)}<span>${escapeAttr(f.panel.control)}</span></div></div>`,
    },
  ];
  return `<section class="section jobs" id="jobs" aria-labelledby="jobs-title">
    <div class="section-head"><h2 id="jobs-title">${escapeAttr(j.heading)}</h2><p>${escapeAttr(j.intro)}</p></div>
    <div class="job-list">${items
      .map(
        (
          item,
        ) => `<article class="job tint-${item.tint}" id="job-${item.id}" aria-labelledby="job-${item.id}-title">
          <div class="job-copy"><span class="dot dot-${item.dot}">${icon(item.icon, 24)}</span><h3 id="job-${item.id}-title">${escapeAttr(item.words.title)}</h3><p>${escapeAttr(item.words.body)}</p>${item.extra ?? ""}</div>
          <div class="job-art">${personBubble(item.words.prompt, j.exampleLabel)}<div class="job-fragment" aria-hidden="true">${item.art}</div></div>
        </article>`,
      )
      .join("")}</div>
  </section>`;
}

function ai(copy: Catalog): string {
  const a = copy.home.ai;
  return `<section class="section ai" id="ai" aria-labelledby="ai-title">
    <div class="section-head"><h2 id="ai-title">${escapeAttr(a.heading)}</h2><p>${escapeAttr(a.intro)}</p></div>
    <div class="ai-options">
      <div class="ai-stack">
        <article class="ai-option"><span class="dot dot-graphite">${icon("keyRound", 24)}</span><h3>${escapeAttr(a.google.title)}</h3><p>${escapeAttr(a.google.body)}</p></article>
        <div class="manual"><span class="dot dot-gold">${icon("hand", 24)}</span><div><h3>${escapeAttr(copy.home.manual.heading)}</h3><p>${escapeAttr(copy.home.manual.body)}</p></div></div>
      </div>
      <article class="ai-option"><span class="dot dot-blue">${icon("messageCircle", 24)}</span><h3>${escapeAttr(a.own.title)}</h3><p>${escapeAttr(a.own.body)}</p><p class="providers-label" id="providers-label">${escapeAttr(a.own.providersLabel)}</p><ul class="providers" aria-labelledby="providers-label">${a.own.providers.map((name) => `<li>${escapeAttr(name)}</li>`).join("")}</ul></article>
    </div>
  </section>`;
}

function after(copy: Catalog): string {
  const a = copy.home.after;
  const icons: IconName[] = ["mic", "captions", "download"];
  const dots = ["rose", "blue", "gold"];
  return `<section class="section after" id="after" aria-labelledby="after-title">
    <div class="split">
      <div class="split-head"><h2 id="after-title">${escapeAttr(a.heading)}</h2><p>${escapeAttr(a.intro)}</p></div>
      <ul class="rows">${a.items.map((item, index) => `<li><span class="dot dot-${dots[index] ?? "graphite"}">${icon(icons[index] ?? "video", 22)}</span><div><h3>${escapeAttr(item.title)}</h3><p>${escapeAttr(item.body)}</p></div></li>`).join("")}</ul>
    </div>
  </section>`;
}

function mcp(copy: Catalog): string {
  const m = copy.home.mcp;
  return `<section class="section coding" id="mcp" aria-labelledby="mcp-title">
    <div class="split">
      <div class="split-head"><span class="dot dot-blue">${icon("plug", 24)}</span><h2 id="mcp-title">${escapeAttr(m.heading)}</h2></div>
      <div><p>${escapeAttr(m.body)}</p></div>
    </div>
  </section>`;
}

function faq(copy: Catalog): string {
  const q = copy.home.faq;
  return `<section class="faq" id="faq" aria-labelledby="faq-title">
    <div class="faq-inner">
      <h2 id="faq-title">${escapeAttr(q.heading)}</h2>
      <div class="faq-list">${q.items.map((item) => `<details><summary><span>${escapeAttr(item.q)}</span>${icon("plus", 18)}</summary><p>${escapeAttr(item.a)}</p></details>`).join("")}</div>
    </div>
  </section>`;
}

function closing(copy: Catalog): string {
  const c = copy.home.close;
  return `<section class="closing" aria-labelledby="close-title">
    <div class="closing-panel">
      ${brackets()}
      <h2 id="close-title">${escapeAttr(c.heading)}</h2>
      <p>${escapeAttr(c.body)}</p>
      <div class="actions"><a class="button inverse large" href="${storeUrl}">${escapeAttr(copy.common.addToChrome)}</a><a class="button on-deep large" href="${sourceUrl}">${escapeAttr(copy.common.footer.source)}</a></div>
    </div>
  </section>`;
}

function home(locale: Locale, copy: Catalog): string {
  return `<main id="main" class="landing">
    ${hero(locale, copy)}
    ${sample(copy)}
    ${jobs(locale, copy)}
    ${ai(copy)}
    ${after(copy)}
    ${mcp(copy)}
    ${faq(copy)}
    ${closing(copy)}
  </main>`;
}

/** What one review team asks to see, then how to record it. The lists are the extension's own. */
function video(locale: Locale, id: VideoPage, copy: Catalog): string {
  const v = copy.videos;
  const page = v.items[id];
  const { name, starter, before, after } = videoTemplateText(id, locale);
  const { icon: iconName, source } = VIDEO_TEMPLATES[id];
  if (!source) throw new Error(`Missing the reviewer's page for ${id}`);
  const checks = (heading: string, items: string[]) =>
    `<section><h2>${escapeAttr(heading)}</h2><ul class="checks">${items.map((item) => `<li>${icon("check", 18)}<span>${escapeAttr(item)}</span></li>`).join("")}</ul></section>`;
  return `<main id="main" class="video-page">
    <header class="video-head">
      <a class="back" href="/${locale}">${icon("arrowLeft", 18)}${escapeAttr(copy.common.back)}</a>
      <span class="dot dot-graphite">${icon(iconName, 24)}</span>
      <h1>${escapeAttr(page.heading)}</h1>
      <p class="lede">${escapeAttr(page.intro)}</p>
    </header>
    <section class="shots" aria-labelledby="shots-title">
      ${brackets()}
      <h2 id="shots-title">${escapeAttr(v.shows)}</h2>
      <ol>${page.shows.map((shot) => `<li>${escapeAttr(shot)}</li>`).join("")}</ol>
      <p class="note"><a href="${escapeAttr(source)}" hreflang="en">${escapeAttr(fill(v.source, { site: new URL(source).host }))}${icon("externalLink", 14)}</a> ${escapeAttr(v.checked)}</p>
    </section>
    <div class="video-checks">${checks(v.before, before)}${checks(v.after, after)}</div>
    <section class="video-record" aria-labelledby="record-title">
      <div><h2 id="record-title">${escapeAttr(v.record)}</h2><ol class="record-steps">${v.steps.map((step) => `<li>${escapeAttr(fill(step, { name }))}</li>`).join("")}</ol></div>
      <div class="video-start">${personBubble(starter + page.example, v.example)}<a class="button primary large" href="${storeUrl}">${escapeAttr(copy.common.addToChrome)}</a></div>
    </section>
  </main>`;
}

function legal(locale: Locale, page: "privacy" | "terms", copy: Catalog): string {
  const content = copy[page];
  return `<main id="main" class="reading">
    <a class="back" href="/${locale}">${icon("arrowLeft", 18)}${escapeAttr(copy.common.back)}</a>
    <h1>${escapeAttr(content.heading)}</h1>
    <p class="lede">${escapeAttr(content.intro)}</p>
    <p class="legal-notice">${escapeAttr(content.notice)}</p>
    <nav class="contents" aria-label="${escapeAttr(copy.common.contents)}"><p>${escapeAttr(copy.common.contents)}</p><ol>${content.sections.map((section, index) => `<li><a href="#section-${index + 1}">${escapeAttr(section.heading)}</a></li>`).join("")}</ol></nav>
    ${content.sections.map((section, index) => `<section class="legal-section" id="section-${index + 1}"><h2>${escapeAttr(section.heading)}</h2>${paragraphs(section.paragraphs)}</section>`).join("")}
  </main>`;
}

function notFound(locale: Locale, copy: Catalog): string {
  return `<main id="main" class="lost">
    <div class="lost-frame">${brackets()}<p class="lost-code">404</p></div>
    <h1>${escapeAttr(copy.notFound.heading)}</h1>
    <p class="lede">${escapeAttr(copy.notFound.body)}</p>
    <div class="actions"><a class="button primary large" href="/${locale}">${escapeAttr(copy.common.back)}</a><a class="button quiet large" href="${storeUrl}">${escapeAttr(copy.common.addToChrome)}</a></div>
  </main>`;
}

/** The landing's structured data: the app, and the questions the page already shows. No rating,
 * review or user count, because none exist. */
function structuredData(locale: Locale, copy: Catalog): string {
  const questions = copy.home.faq.items.map((item) => ({ question: item.q, answer: item.a }));
  return [
    jsonLd({
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name: "Enarro",
      description: copy.home.description,
      url: origin + route(locale, "home"),
      applicationCategory: "MultimediaApplication",
      softwareRequirements: "Desktop Chrome or another Chromium browser",
      isAccessibleForFree: true,
      license: "https://opensource.org/license/mit",
    }),
    faqJsonLd(questions),
  ].join("\n    ");
}

/** /llms.txt: what Enarro is in plain English, then the pages that say more. */
const llmsSummary =
  "Enarro is a browser extension that makes product videos from a description. You say what the video should show. Its AI agent plans the steps, you approve them once, and it drives your browser and records the tab or screen.";
const llmsBody =
  "You get a video file, captions (.vtt) and a written guide (.md). You can also record a tab or your screen by hand, without AI. Enarro is made for developers, founders, product managers, and support and docs writers. It works in desktop Chrome and other Chromium browsers.\n\nIt knows what Google OAuth verification, Meta App Review, TikTok and the Slack Marketplace ask to see in a video, and plans those scenes.\n\nEnarro is free and open source under the MIT license, with no account. It runs on the user's own AI and voice keys, a ChatGPT, Claude or Google Antigravity plan, or a local model. This site is in English, Brazilian Portuguese and Spanish.";
/** Where llms.txt points for the whole home page as text. Not a page, so not in the sitemap. */
export const llmsFullUrl = `${origin}/llms-full.txt`;

function legalLinks(): { title: string; url: string }[] {
  const legalPages = [
    ["privacy", "Privacy policy"],
    ["terms", "Terms of use"],
  ] as const;
  return legalPages.flatMap(([page, name]) =>
    locales.map((locale) => ({
      title: `${name}, ${languageNames[locale]}`,
      url: origin + route(locale, page),
    })),
  );
}

export function llmsText(): string {
  return llmsTxt({
    title: "Enarro",
    summary: llmsSummary,
    body: llmsBody,
    sections: [
      {
        title: "Pages",
        links: locales.map((locale) => ({
          title: `Home, ${languageNames[locale]}`,
          url: origin + route(locale, "home"),
          description: catalogs[locale].home.heading,
        })),
      },
      {
        title: "What each review asks to see",
        links: videoPages.flatMap((id) =>
          locales.map((locale) => ({
            title: `${videoTemplateText(id, locale).name}, ${languageNames[locale]}`,
            url: origin + route(locale, id),
            description: catalogs[locale].videos.items[id].heading,
          })),
        ),
      },
      { title: "Legal", links: legalLinks() },
      {
        title: "Optional",
        links: [
          {
            title: "The home page as text",
            url: llmsFullUrl,
            description: "Every section of the home page in English, Portuguese and Spanish.",
          },
        ],
      },
    ],
  });
}

/** The home page's words in its three languages, as Markdown. Every sentence is the catalog's own,
 *  so this file changes when the page does. The film's drawn screens and the sample are left out. */
export function llmsFullText(): string {
  const list = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n");
  const homes = locales.map((locale) => {
    const h = catalogs[locale].home;
    const jobs = (["demo", "help", "release", "review"] as const).map((job) => h.jobs[job]);
    return [
      `## ${h.heading} (${languageNames[locale]})`,
      origin + route(locale, "home"),
      `${h.intro} ${h.availability}`,
      `### ${h.nav.how}`,
      list(h.film.chapters.map((chapter) => `**${chapter.title}**: ${chapter.body}`)),
      `### ${h.jobs.heading}`,
      list(jobs.map((job) => `**${job.title}**: ${job.body}`)),
      `### ${h.ai.heading}`,
      h.ai.intro,
      list([
        `**${h.ai.google.title}**: ${h.ai.google.body}`,
        `**${h.ai.own.title}**: ${h.ai.own.body}`,
      ]),
      `${h.ai.own.providersLabel}: ${h.ai.own.providers.join(", ")}.`,
      `### ${h.manual.heading}`,
      h.manual.body,
      `### ${h.after.heading}`,
      h.after.intro,
      list(h.after.items.map((item) => `**${item.title}**: ${item.body}`)),
      `### ${h.mcp.heading}`,
      h.mcp.body,
      `### ${h.faq.heading}`,
      ...h.faq.items.map((item) => `**${item.q}**\n${item.a}`),
    ].join("\n\n");
  });
  return llmsTxt({
    title: "Enarro",
    summary: llmsSummary,
    body: [llmsBody, ...homes].join("\n\n"),
    sections: [{ title: "Legal", links: legalLinks() }],
  });
}

/** A page's own title, description and heading. */
export function pageCopy(page: Page, copy: Catalog) {
  return isVideoPage(page) ? copy.videos.items[page] : copy[page];
}

function main(locale: Locale, page: Page, copy: Catalog): string {
  if (isVideoPage(page)) return video(locale, page, copy);
  switch (page) {
    case "home":
      return home(locale, copy);
    case "notFound":
      return notFound(locale, copy);
    case "privacy":
    case "terms":
      return legal(locale, page, copy);
  }
}

export function renderPage(locale: Locale, page: Page, copy = catalogs[locale]): string {
  const content = pageCopy(page, copy);
  const baked = bakeHead(template, {
    title: content.title,
    description: content.description,
    canonical: page === "notFound" ? null : origin + route(locale, page),
    // The 404 keeps the template's fallback card: it has no page of its own in the card set.
    image: page === "notFound" ? undefined : `${origin}/${ogCard(locale)}`,
    headExtra: page === "home" ? structuredData(locale, copy) : undefined,
    lang: locale,
    noindex: page === "notFound",
    alternates: alternates(page),
    body: {
      route: route(locale, page),
      html: `${header(locale, page, copy)}${main(locale, page, copy)}${footer(locale, copy)}`,
    },
  });
  // Every card shows its language's home headline, so that is what its alt text says. The 404s keep
  // the template's English fallback card and its English alt.
  const html =
    page === "notFound"
      ? baked
      : baked.replace(
          /(<meta property="og:image:alt" content=")[^"]*(")/,
          (_tag, before: string, after: string) => before + escapeAttr(copy.home.heading) + after,
        );
  const scripts = [
    prePaintScript,
    themeControlScript,
    ...(page === "home" ? [filmScript] : []),
    ...(locale === HELP.locale ? [helpScript] : []),
  ];
  return html.replace("</head>", () => `${scripts.join("\n  ")}\n</head>`);
}
