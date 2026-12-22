import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import puppeteer, { type HTTPRequest, type Page } from "puppeteer-core";
import { THEME } from "@enarro/shared";
import type { ThemeMode } from "@gusnips/react/theme";
import {
  catalogs,
  filmChapters,
  filmDuration,
  locales,
  pageCopy,
  pages,
  route,
} from "../src/site.ts";
import { preview } from "./preview.ts";

declare global {
  interface Window {
    /** Every value `data-theme` took on this page load, in order. */
    enarroThemePaints?: (string | null)[];
  }
}

const cache = resolve(homedir(), ".cache/enarro/site/browser");
await mkdir(cache, { recursive: true });
function chrome(): string {
  const configured = process.env.ENARRO_TEST_CHROME;
  if (configured && existsSync(configured)) return configured;
  const directory = resolve(homedir(), ".cache/puppeteer/chrome");
  if (existsSync(directory)) {
    for (const version of readdirSync(directory).sort().reverse()) {
      const executable = resolve(
        directory,
        version,
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      );
      if (existsSync(executable)) return executable;
    }
  }
  throw new Error(
    "Set ENARRO_TEST_CHROME to an installed Chrome for Testing executable. No browser is downloaded by this check.",
  );
}

const server = preview(0);
const browser = await puppeteer
  .launch({
    executablePath: chrome(),
    headless: true,
    args: [
      // With the Mac's screen locked, drawing on the graphics card takes seconds per picture.
      "--disable-gpu",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  })
  .catch(async (error: unknown) => {
    await server.stop(true);
    throw error;
  });
// A chapter's finished frame: its own still, or its last millisecond. These are the six stills.
const stills = filmChapters.map((chapter, index) =>
  "still" in chapter ? chapter.still : (filmChapters[index + 1]?.start ?? filmDuration) - 1,
);
const screenshots: string[] = [];
const errors: string[] = [];
const folds: unknown[] = [];
const motion: unknown[] = [];
let checkedPages = 0;
// The slowest part is every page with no script. --script skips it while working on the film.
const scriptOnly = process.argv.includes("--script");
let nativeControlImages = 0;
const viewports = {
  wide: { width: 2000, height: 1160 },
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
};
try {
  const page = await browser.newPage();
  // A busy computer takes longer to load a page. That is not a broken page.
  page.setDefaultNavigationTimeout(120_000);
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.setRequestInterception(true);
  let blockFont = false;
  let blockVideo = false;
  const intercept = (request: HTTPRequest) => {
    const url = new URL(request.url());
    // Chrome's native media controls load their own data-URL SVGs. These do
    // not make a network request; the page itself may still load only self assets.
    if (url.protocol === "data:" && request.url().startsWith("data:image/svg+xml")) {
      nativeControlImages++;
      void request.continue();
    } else if (url.origin === server.url.origin) {
      if (
        (blockFont && request.resourceType() === "font") ||
        (blockVideo && url.pathname.endsWith(".mp4"))
      )
        void request.abort();
      else void request.continue();
    } else {
      errors.push(`Blocked external request: ${request.url()}`);
      void request.abort();
    }
  };
  page.on("request", intercept);
  const pause = async (ms = 35) => new Promise((done) => setTimeout(done, ms));
  const waitFor = async (check: () => boolean) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await page.evaluate(check)) return;
      await pause();
    }
    assert.fail(`Browser condition did not become true: ${check.toString()}`);
  };
  // For what takes time to happen (a smooth scroll, the film moving on), however busy the computer.
  const until = async (check: (time: number) => boolean, time = 0): Promise<boolean> =>
    page.waitForFunction(check, { timeout: 15_000 }, time).then(
      () => true,
      () => false,
    );
  const screenshot = async (name: string, fullPage = false) => {
    await pause(80);
    const file = resolve(cache, `${name}.png`);
    await page.screenshot({ path: file, fullPage });
    screenshots.push(file);
  };
  const noOverflow = async (name: string) =>
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      `${name}: no overflow`,
    );
  const open = async (target: Page, path: string) => {
    const response = await target.goto(new URL(path, server.url).href);
    // goto's own "networkidle0" is reported by Chrome only once the film stops drawing.
    await target.waitForNetworkIdle();
    await target.evaluate(() => document.fonts.ready);
    return response;
  };
  const filmTime = async () =>
    page.$eval(".film-scrubber", (input) => Number((input as HTMLInputElement).value));
  const filmState = async () => page.$eval(".film", (film) => film.getAttribute("data-state"));
  // The range rounds to its 100 ms step, and a film time is exact, so seeking lifts the step.
  const seek = async (time: number) =>
    page.$eval(
      ".film-scrubber",
      (input, value) => {
        const range = input as HTMLInputElement;
        range.step = "any";
        range.value = String(value);
        range.dispatchEvent(new Event("input"));
      },
      time,
    );
  // What the film shows right now: opacity, transform and the two counters of every element and
  // overlay. Two ways of reaching one film time must give the same string.
  const look = async (click?: string) =>
    page.evaluate((click) => {
      // A button press and the look that follows share one task, so a playing film cannot move.
      if (click) document.querySelector<HTMLElement>(click)?.click();
      const shown: string[] = [];
      for (const element of document.querySelectorAll(".film-frame, .film-frame *"))
        for (const pseudo of [null, "::before", "::after"]) {
          const style = getComputedStyle(element, pseudo);
          // The element's name leads, so a failure can say which one changed.
          const name = `${element.tagName.toLowerCase()}.${[...element.classList].join(".")}${pseudo ?? ""}`;
          shown.push(
            [
              name,
              style.opacity,
              style.translate,
              style.scale,
              style.rotate,
              style.getPropertyValue("--rec"),
              style.getPropertyValue("--play"),
            ].join(" "),
          );
        }
      return shown.join("|");
    }, click);

  // 1. Scripts off: every route, both themes, desktop and phone, reduced motion.
  await page.setJavaScriptEnabled(false);
  for (const locale of locales) {
    for (const kind of scriptOnly ? [] : pages) {
      for (const theme of ["light", "dark"]) {
        for (const name of ["desktop", "phone"] as const) {
          await page.setViewport(viewports[name]);
          await page.emulateMediaFeatures([
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ]);
          const response = await open(page, route(locale, kind));
          assert.equal(response?.status(), 200);
          assert.equal(await page.$eval("html", (element) => element.lang), locale);
          assert.equal(
            await page.$eval("h1", (element) => element.textContent),
            pageCopy(kind, catalogs[locale]).heading,
          );
          await noOverflow(`${locale}/${kind}/${theme}/${name}`);
          assert.equal(
            await page.$$eval("[data-theme-choice]", (choices) =>
              choices.every((choice) => !choice.checkVisibility()),
            ),
            true,
            `${locale}/${kind}: without the script there is no theme control to press`,
          );
          assert.equal(
            await page.$$eval("img", (images) =>
              images.every((image) => image.complete && image.naturalWidth > 0),
            ),
            true,
          );
          assert.equal(
            await page.evaluate(
              () =>
                getComputedStyle(document.body).fontFamily.includes("Schibsted Grotesk") &&
                document.fonts.check('16px "Schibsted Grotesk"'),
            ),
            true,
            "The bundled font is used",
          );
          if (kind === "home") {
            const still = await page.evaluate(() => {
              const opacity = (selector: string) =>
                Number(getComputedStyle(document.querySelector(selector) ?? document.body).opacity);
              return {
                files: opacity(".stage .chip-guide .file-chip"),
                connected: opacity(".stage .f-banner-c"),
                signIn: opacity(".stage .idp"),
                dock: opacity(".stage .dock"),
                bar: opacity(".stage .bar"),
                inkBrackets: opacity(".stage .take > .brackets"),
                controlsHidden: !!document.querySelector<HTMLElement>(".film-controls")?.hidden,
                animations: document.getAnimations().length,
              };
            });
            assert.deepEqual(
              still,
              {
                files: 1,
                connected: 1,
                signIn: 0,
                dock: 0,
                bar: 0,
                inkBrackets: 0,
                controlsHidden: true,
                animations: 0,
              },
              "Without the script the stage rests on chapter 6's finished frame and offers no dead controls",
            );
            const chapterBoxes = await page.$$eval(".chapter", (elements) =>
              elements.map((element) => {
                const r = element.getBoundingClientRect();
                return { top: Math.round(r.top), left: Math.round(r.left), height: r.height };
              }),
            );
            assert(
              chapterBoxes.every(
                (box, index) =>
                  box.height > 0 &&
                  (index === 0 ||
                    box.top > (chapterBoxes[index - 1]?.top ?? 0) ||
                    (box.top === chapterBoxes[index - 1]?.top &&
                      box.left !== chapterBoxes[index - 1]?.left)),
              ),
              "All six chapters read in order without the script",
            );
            assert.equal(
              await page.$eval(".cues ol", (element) =>
                element.closest("[lang]")?.getAttribute("lang"),
              ),
              "en",
              "The exact caption excerpt keeps its English language",
            );
            assert.equal(
              await page.$eval(".cues figcaption", (element) =>
                element.closest("[lang]")?.getAttribute("lang"),
              ),
              locale,
              "The excerpt label uses the page language",
            );
            await open(page, `/${locale}#watch`);
            const top = await page.$eval(
              "#watch",
              (element) => element.getBoundingClientRect().top,
            );
            assert(
              top >= 0 && top < viewports[name].height,
              "A chapter link lands without the script",
            );
          }
          checkedPages++;
          await screenshot(`${locale}-${kind}-${name}-${theme}-noscript`, true);
        }
      }
    }
  }

  // 2. First screens and the film with the script, normal motion.
  await page.setJavaScriptEnabled(true);
  for (const locale of locales) {
    for (const theme of ["light", "dark"]) {
      for (const [name, viewport] of Object.entries(viewports)) {
        await page.setViewport(viewport);
        await page.emulateMediaFeatures([
          { name: "prefers-color-scheme", value: theme },
          { name: "prefers-reduced-motion", value: "no-preference" },
        ]);
        await open(page, `/${locale}`);
        const fold = await page.evaluate(() => {
          const box = (selector: string) =>
            document.querySelector(selector)?.getBoundingClientRect();
          // One Add to Chrome per screen size: the hero's, or the header's on a wide window.
          const actions = [
            ...document.querySelectorAll(".hero-copy .button, .topbar .button.primary"),
          ].filter((button) => button.checkVisibility());
          return {
            locale: document.documentElement.lang,
            width: innerWidth,
            height: innerHeight,
            headingBottom: box("h1")?.bottom ?? 0,
            actions: actions.length,
            actionsBottom: Math.max(
              ...actions.map((button) => button.getBoundingClientRect().bottom),
            ),
            stageTop: box(".stage")?.top ?? 0,
            stageBottom: box(".stage")?.bottom ?? 0,
          };
        });
        assert(
          fold.actions >= 1 && fold.actionsBottom <= fold.height,
          `${locale}/${theme}/${name}: what, who and the main button fit the first screen`,
        );
        folds.push(fold);
        await seek(16_300);
        await noOverflow(`${locale}/${theme}/${name}/film`);
        await screenshot(`${locale}-home-${name}-${theme}-fold`);
        const ends = filmChapters.slice(1).map((next) => next.start);
        for (const [index, chapter] of filmChapters.entries()) {
          // Smooth page scrolling would move a button under the pointer, so bring the row in first.
          // On a phone a tap also scrolls up to the stage, so the row is brought back each time.
          await page.$eval(".chapters", (row) =>
            row.scrollIntoView({ block: "center", behavior: "instant" }),
          );
          // A locator clicks once the button has stopped moving: the page may still be scrolling.
          await page.locator(`#${chapter.id} .chapter-button`).click();
          const time = await filmTime();
          assert(
            time >= chapter.start && time < (ends[index] ?? filmDuration),
            `${locale}/${theme}/${name}/${chapter.id}: button jumps (at ${time} ms)`,
          );
          assert.equal(new URL(page.url()).hash, `#${chapter.id}`);
          assert.equal(
            await page.$eval(`#${chapter.id} .chapter-button`, (button) =>
              button.getAttribute("aria-current"),
            ),
            "step",
          );
          assert.equal(
            await page.$$eval(".chapters [aria-current]", (current) => current.length),
            1,
            `${locale}/${theme}/${name}/${chapter.id}: only the current chapter button is marked`,
          );
        }
      }
    }
  }

  // The first screen at 1440 x 900: the headline on one line, the film and its Pause row on
  // screen. At 1440 x 960 the first chapter's sentence is in view too.
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-motion", value: "no-preference" },
  ]);
  for (const height of [900, 960]) {
    await page.setViewport({ width: 1440, height });
    await open(page, "/en");
    const first = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      return {
        headingHeight: box("h1")?.height ?? 0,
        toggleBottom: box(".film-toggle")?.bottom ?? 0,
        stageTop: box(".stage")?.top ?? 0,
        sentenceTop: box("#describe p")?.top ?? 0,
      };
    });
    assert(first.headingHeight < 60, "The headline is one line at 1440");
    assert(first.stageTop <= 230, `The film starts high on the first screen (${first.stageTop})`);
    assert(
      first.toggleBottom <= 900,
      `Pause is on the first screen at 1440 x ${height} (${first.toggleBottom})`,
    );
    if (height === 960)
      assert(first.sentenceTop < 960, "The first chapter's sentence starts in view at 1440 x 960");
  }

  // Narrow laptop windows: the headline stays on one line from 1164 px, so Pause stays on the first
  // screen at 1180 x 800, and below 1164 px the tinted band hugs the phone-shaped stage (16 px of
  // tint each side) instead of tinting a wide strip around a thin column.
  for (const width of [1164, 1180, 1220]) {
    await page.setViewport({ width, height: 800 });
    await open(page, "/en");
    const strip = await page.evaluate(() => ({
      headingHeight: document.querySelector("h1")?.getBoundingClientRect().height ?? 0,
      toggleBottom: document.querySelector(".film-toggle")?.getBoundingClientRect().bottom ?? 0,
    }));
    assert(strip.headingHeight < 60, `The headline is one line at ${width} px`);
    assert(strip.toggleBottom <= 800, `Pause is on the first screen at ${width} x 800`);
  }
  for (const width of [1163, 1100, 960, 768]) {
    await page.setViewport({ width, height: 800 });
    await open(page, "/en");
    const band = await page.evaluate(() => ({
      frame: document.querySelector(".film-frame")?.getBoundingClientRect().width ?? 0,
      stage: document.querySelector(".stage")?.getBoundingClientRect().width ?? 0,
    }));
    assert(
      Math.abs(band.frame - band.stage - 32) < 1.5,
      `${width} px: the band hugs the stage (${band.frame} around ${band.stage})`,
    );
  }

  // The stage is drawn in design pixels, so in every language and layout each cursor anchor lies
  // inside the control it is aimed at, a sheet holds its rows and a chat frame ends above the
  // composer. This first pass looks at the finished frame (scripts off, so nothing is
  // mid-animation). The next one seeks to the six stills and checks that every box holds its words.
  await page.setJavaScriptEnabled(false);
  const geometry: { width: number; height: number }[] = [
    { width: 1440, height: 900 },
    { width: 1280, height: 720 },
    { width: 1264, height: 800 },
    { width: 1180, height: 800 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
    { width: 320, height: 640 },
  ];
  for (const locale of locales) {
    for (const viewport of geometry) {
      await page.setViewport(viewport);
      await open(page, `/${locale}`);
      const problems = await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>(".stage");
        if (!stage) return ["no stage"];
        // The finished frame has the page lifted; aim at the unlifted one.
        for (const [selector, property] of [
          [".take", "translate"],
          [".take", "scale"],
        ] as const) {
          const element = stage.querySelector<HTMLElement>(selector);
          if (element) element.style.setProperty(property, "none");
        }
        const wide = getComputedStyle(stage).getPropertyValue("--lift-y").trim() === "-65";
        const box = stage.getBoundingClientRect();
        const unit = box.width / (wide ? 1376 : 340);
        const found: string[] = [];
        for (const target of stage.querySelectorAll<HTMLElement>("[data-aim]")) {
          const name = target.dataset.aim ?? "";
          if (name === "friday" && !wide) continue;
          const style = getComputedStyle(stage);
          const x = Number.parseFloat(style.getPropertyValue(`--ax-${name}`));
          const y = Number.parseFloat(style.getPropertyValue(`--ay-${name}`));
          const rect = target.getBoundingClientRect();
          const slack = name === "nudge" ? 12 : 0;
          const inside =
            x >= (rect.left - box.left) / unit - slack &&
            x <= (rect.right - box.left) / unit + slack &&
            y >= (rect.top - box.top) / unit - slack &&
            y <= (rect.bottom - box.top) / unit + slack;
          if (!inside) found.push(`anchor ${name} misses its target`);
        }
        // A sheet holds its words, and a chat frame ends above the composer.
        for (const sheet of stage.querySelectorAll<HTMLElement>(".sheet"))
          if (sheet.scrollHeight > sheet.clientHeight + 1)
            found.push(`${sheet.className} holds more than its box`);
        const composer = stage.querySelector<HTMLElement>(".composer");
        if (composer) {
          const limit = composer.getBoundingClientRect().top;
          for (const frame of stage.querySelectorAll<HTMLElement>(".f-chat, .f-plan1, .f-plan2"))
            if (frame.getBoundingClientRect().bottom > limit + 1)
              found.push(`${frame.className} runs under the composer`);
        }
        return found;
      });
      assert.deepEqual(problems, [], `${locale} at ${viewport.width} px: stage geometry`);
    }
  }
  await page.setJavaScriptEnabled(true);

  // Cursor landing: at these film times each cursor's tip lies inside the control it is aimed at,
  // in every language and layout. The same pass seeks to the six stills and checks that every
  // box that cannot grow holds its words.
  const landings: [cursor: "you" | "agent", aim: string, at: number, slack?: number][] = [
    ["you", "composer", 850],
    ["you", "send", 1780],
    ["you", "chip-tab", 3600],
    ["you", "composer", 5350],
    ["you", "send", 5800],
    ["you", "start", 7450],
    ["agent", "connect", 8550],
    ["you", "email", 11250],
    ["you", "password", 11800],
    ["you", "continue", 12360],
    ["you", "give", 13020],
    ["you", "play", 16220],
    // The Enarro cursor rests in the empty Friday column, not on the card's time (wide stage only:
    // the tall stage rests it on the green banner and has no Friday column in view).
    ["agent", "friday", 13800],
    // The Enarro cursor stops just above the right end of the crooked chip, inside 12 u of it.
    ["agent", "nudge", 19880, 12],
  ];
  for (const locale of locales) {
    for (const viewport of geometry) {
      await page.setViewport(viewport);
      await open(page, `/${locale}`);
      const misses = await page.evaluate(
        (rows, stillTimes) => {
          const input = document.querySelector<HTMLInputElement>(".film-scrubber");
          if (!input) return ["no scrubber"];
          // Seek and measure in one task, so a playing film cannot move in between.
          input.step = "any";
          const stage = document.querySelector<HTMLElement>(".stage");
          const wide =
            stage && getComputedStyle(stage).getPropertyValue("--lift-y").trim() === "-65";
          const unit = (stage?.getBoundingClientRect().width ?? 0) / (wide ? 1376 : 340);
          const found: string[] = [];
          for (const [who, aim, at, slack = 0] of rows) {
            if (aim === "friday" && !wide) continue;
            input.value = String(at);
            input.dispatchEvent(new Event("input"));
            const tip = document
              .querySelector(`.cursor-${who} .cursor-body`)
              ?.getBoundingClientRect();
            const box = document.querySelector(`[data-aim="${aim}"]`)?.getBoundingClientRect();
            const margin = slack * unit;
            if (
              !tip ||
              !box ||
              tip.left < box.left - margin ||
              tip.left > box.right + margin ||
              tip.top < box.top - margin ||
              tip.top > box.bottom + margin
            )
              found.push(`${who} at ${at} ms misses ${aim}`);
          }
          for (const at of stillTimes) {
            input.value = String(at);
            input.dispatchEvent(new Event("input"));
            for (const element of stage?.querySelectorAll<HTMLElement>(".fit") ?? []) {
              const rect = element.getBoundingClientRect();
              if (rect.width === 0 && rect.height === 0) continue;
              // The words' own width is compared with the box (a rounded scrollWidth would hide an
              // ellipsis one pixel short), and a clamped paragraph's last line can round up by a few.
              const words = document.createRange();
              words.selectNodeContents(element);
              // Natural lines: the clamp hides a line only when the words need more than the class
              // allows, and a box a grid stretched to a taller neighbour still shows the hidden line,
              // which a scrollHeight check cannot see ("fit-2" for three lines of a placeholder).
              const allowed =
                Number.parseInt(getComputedStyle(element).getPropertyValue("-webkit-line-clamp")) ||
                1;
              const lines = new Set(
                [...words.getClientRects()].map((line) => Math.round(line.top)),
              );
              if (
                words.getBoundingClientRect().width > rect.width + 0.5 ||
                element.scrollHeight > element.clientHeight + 4 ||
                lines.size > allowed
              )
                found.push(`still ${at} ms: "${element.textContent.slice(0, 40)}" does not fit`);
            }
          }
          // The live bar's step line is a .clip (cut by design for the welcome cards), but a step's
          // own words must show whole: "Passo 2 de 2: Você faz login no Fen…" is a defect.
          for (const element of stage?.querySelectorAll<HTMLElement>(".live-step .clip") ?? []) {
            const words = document.createRange();
            words.selectNodeContents(element);
            if (words.getBoundingClientRect().width > element.getBoundingClientRect().width + 0.5)
              found.push(`live step "${element.textContent.slice(0, 40)}" is cut`);
          }
          return found;
        },
        landings,
        stills,
      );
      assert.deepEqual(
        misses,
        [],
        `${locale} at ${viewport.width} px: cursor tips land, text fits`,
      );
    }
  }

  // The lift at 14.95 s is the film's one big move. Seek across it in 5 ms steps: the only change
  // in what the page shows is the designed reset to Fennel's first state, a crossfade between 15.20
  // and 15.36 s (not a cut), and the page moves smoothly (no jump bigger than a few pixels between
  // two steps).
  for (const viewport of [viewports.desktop, viewports.phone]) {
    await page.setViewport(viewport);
    await open(page, "/en");
    const lift = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(".film-scrubber");
      const take = document.querySelector(".take");
      const parts = [...document.querySelectorAll(".take .page *")];
      if (!input || !take) throw new Error("Missing film");
      input.step = "any";
      const swaps: number[] = [];
      let before = "";
      let rect: DOMRect | undefined;
      let jump = 0;
      for (let time = 14_900; time <= 15_700; time += 5) {
        input.value = String(time);
        input.dispatchEvent(new Event("input"));
        const shown = parts
          .map((part) => (Number(getComputedStyle(part).opacity) > 0.5 ? "1" : "0"))
          .join("");
        if (before && shown !== before) swaps.push(time);
        before = shown;
        const next = take.getBoundingClientRect();
        if (rect)
          jump = Math.max(jump, Math.abs(next.top - rect.top), Math.abs(next.left - rect.left));
        rect = next;
      }
      return { swaps, jump };
    });
    assert(
      lift.swaps.length > 0 && lift.swaps.every((time) => time >= 15_200 && time <= 15_360),
      `${viewport.width} px: the lift changes content only in the 15.20 to 15.36 s crossfade (${lift.swaps.join(", ")})`,
    );
    assert(lift.jump < 10, `${viewport.width} px: the page peels up smoothly (${lift.jump} px)`);
    // Seeking is absolute: the same film time looks the same whether the reader comes from the
    // start, from the end or from a few ms before, and the chapter 6 button lands on its start.
    // The film must be paused for that. A press pauses a playing film but plays one that has
    // ended or was paused, so press until it says paused.
    for (let press = 0; press < 2 && (await filmState()) !== "paused"; press++)
      await page.click(".film-toggle");
    assert.equal(
      await filmState(),
      "paused",
      `${viewport.width} px: the film pauses before seeking`,
    );
    for (const at of [14_900, 14_950, 15_100, 15_200]) {
      await seek(0);
      await seek(at);
      const fromStart = await look();
      await seek(filmDuration);
      await seek(at);
      const fromEnd = await look();
      await seek(at - 5);
      await seek(at);
      const fromBefore = await look();
      const [start, end, before] = [fromStart, fromEnd, fromBefore].map((shown) =>
        shown.split("|"),
      );
      const differs = start?.findIndex(
        (line, index) => line !== end?.[index] || line !== before?.[index],
      );
      assert(
        fromStart === fromEnd && fromStart === fromBefore,
        `${viewport.width} px: ${at} ms looks the same however it is reached (first difference: ${start?.[differs ?? -1]} / ${end?.[differs ?? -1]} / ${before?.[differs ?? -1]})`,
      );
    }
    await seek(15_200);
    const viaButton = await look("#video .chapter-button");
    await page.click(".film-toggle");
    await seek(0);
    await seek(filmChapters[5].start);
    assert.equal(
      viaButton,
      await look(),
      `${viewport.width} px: the Get the video button shows the chapter's first frame`,
    );
  }

  // Playback, three beats. In each, the footage, the caption, the Captions row and the guide row
  // change within 50 ms of each other (one 1 ms step of slack), and the clock steps to the cue
  // times and never races.
  await page.setViewport(viewports.desktop);
  await open(page, "/en");
  const beats = await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>(".film-scrubber");
    const clock = document.querySelector(".clock");
    if (!input || !clock) throw new Error("Missing film");
    input.step = "any";
    const opacity = (selector: string, pseudo?: string) => {
      const element = document.querySelector(selector);
      return element ? Number(getComputedStyle(element, pseudo).opacity) : Number.NaN;
    };
    const first = (from: number, to: number, test: () => boolean) => {
      for (let time = from; time <= to; time++) {
        input.value = String(time);
        input.dispatchEvent(new Event("input"));
        if (test()) return time;
      }
      return -1;
    };
    const seek = (time: number) => {
      input.value = String(time);
      input.dispatchEvent(new Event("input"));
    };
    const beat1 = [
      first(16_300, 16_600, () => opacity(".cap-1") > 0.001),
      first(16_300, 16_600, () => opacity(".cue-1", "::after") > 0.001),
      first(16_300, 16_600, () => opacity(".guide-1 .guide-n .on") > 0.001),
    ];
    const beat2 = [
      first(17_050, 17_300, () => opacity(".idp") > 0.001),
      first(17_050, 17_300, () => opacity(".cap-2") > 0.001),
      first(17_050, 17_300, () => opacity(".cue-2", "::after") > 0.001),
      first(17_050, 17_300, () => opacity(".guide-2 .guide-n .on") > 0.001),
    ];
    const beat3 = [
      first(17_950, 18_200, () => opacity(".idp") < 0.001),
      first(17_950, 18_200, () => opacity(".caption") < 0.001),
      first(17_950, 18_200, () => opacity(".f-banner-c") > 0.5),
    ];
    const clockAt = (time: number) => {
      seek(time);
      return getComputedStyle(clock).getPropertyValue("--play").trim();
    };
    return {
      beats: [beat1, beat2, beat3],
      clock: [16_340, 16_360, 17_090, 17_110, 17_990, 18_010, 18_840, 18_860].map(clockAt),
    };
  });
  for (const beat of beats.beats)
    assert(
      !beat.includes(-1) && Math.max(...beat) - Math.min(...beat) <= 51,
      `A playback beat changes together (${beat.join(", ")})`,
    );
  assert.deepEqual(beats.clock, ["0", "5", "5", "19", "19", "35", "35", "41"], "The clock steps");

  // Contrast of the drawn film. check-contrast.ts knows the shared token pairs, not what the film
  // paints on its tints, washes and overlays, so this reads rendered pixels. Each text is shot
  // twice (as drawn, and with its colour made transparent). The pixel that changed most inside the
  // text's box is the text, and the same pixel in the second shot is its background.
  const decoder = await browser.newPage();
  const contrastStops = [...stills, 8_600, 16_800, 17_500];
  const unreadable: string[] = [];
  let measured = 0;
  for (const theme of ["light", "dark"]) {
    // A tab in the background gets no frames, so the page comes forward before it is driven.
    await page.bringToFront();
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: theme },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ]);
    await page.setViewport({ ...viewports.desktop, deviceScaleFactor: 2 });
    await open(page, "/en");
    await page.click(".film-toggle");
    await page.$eval(".film-frame", (frame) =>
      frame.scrollIntoView({ block: "center", behavior: "instant" }),
    );
    // One stop, measured from scratch. A screenshot the compositor had not finished re-rasterising
    // reads as text with no contrast, and that does not repeat; a real contrast failure does.
    const measureStop = async (at: number): Promise<string[]> => {
      const failed: string[] = [];
      await page.bringToFront();
      await seek(at);
      const texts = await page.evaluate(() => {
        const frame = document.querySelector(".film-frame")?.getBoundingClientRect();
        const stage = document.querySelector(".stage");
        if (!frame || !stage) throw new Error("Missing film");
        const arrows = [...stage.querySelectorAll(".cursor svg")].map((arrow) =>
          arrow.getBoundingClientRect(),
        );
        const opacity = (element: Element | null) => {
          let product = 1;
          for (let node = element; node; node = node.parentElement)
            product *= Number(getComputedStyle(node).opacity);
          return product;
        };
        const found: { name: string; x: number; y: number; w: number; h: number }[] = [];
        const add = (name: string, element: Element, box: DOMRect) => {
          // A text still fading in or out, or under a pointer arrow, is not what the frame shows.
          const covered = arrows.some(
            (arrow) =>
              box.left < arrow.right &&
              box.right > arrow.left &&
              box.top < arrow.bottom &&
              box.bottom > arrow.top,
          );
          if (box.width < 1 || box.height < 1 || covered || opacity(element) < 0.99) return;
          found.push({
            name,
            x: box.left - frame.left,
            y: box.top - frame.top,
            w: box.width,
            h: box.height,
          });
        };
        const walker = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const element = node.parentElement;
          const text = node.textContent?.trim();
          if (!element || !text || element.closest("svg")) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          add(text, element, range.getBoundingClientRect());
        }
        // Counters (the timer, the player clock, the step numbers) are generated text.
        for (const element of stage.querySelectorAll("*"))
          for (const pseudo of ["::before", "::after"]) {
            const content = getComputedStyle(element, pseudo).content;
            if (/counter|\d/.test(content))
              add(`${pseudo} ${content}`, element, element.getBoundingClientRect());
          }
        return found;
      });
      const frame = await page.$(".film-frame");
      if (!frame) throw new Error("Missing film frame");
      // A shot taken before the compositor has painted every tile again keeps some old pixels, which
      // reads as text with no contrast. The picture is done when two shots in a row are the same,
      // and no longer the one from before the change.
      const settledShot = async (before = "") => {
        let last = "";
        for (let attempt = 0; attempt < 20; attempt++) {
          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
          );
          await pause(120);
          const shot = await frame.screenshot({ encoding: "base64" });
          if (shot === last && shot !== before) return shot;
          last = shot;
        }
        return last;
      };
      const drawn = await settledShot();
      await page.evaluate(() => {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(
          ".stage, .stage *, .stage *::before, .stage *::after { color: transparent !important; -webkit-text-fill-color: transparent !important; }",
        );
        document.adoptedStyleSheets = [sheet];
      });
      const bare = await settledShot(drawn);
      await page.evaluate(() => {
        document.adoptedStyleSheets = [];
      });
      await decoder.bringToFront();
      const ratios = await decoder.evaluate(
        async (drawn, bare, texts) => {
          const load = (data: string) =>
            new Promise<ImageData>((done, fail) => {
              const image = new Image();
              image.onerror = () => fail(new Error("Screenshot did not decode"));
              image.onload = () => {
                const canvas = document.createElement("canvas");
                canvas.width = image.width;
                canvas.height = image.height;
                const context = canvas.getContext("2d", { willReadFrequently: true });
                if (!context) throw new Error("No canvas");
                context.drawImage(image, 0, 0);
                done(context.getImageData(0, 0, image.width, image.height));
              };
              image.src = `data:image/png;base64,${data}`;
            });
          const [a, b] = await Promise.all([load(drawn), load(bare)]);
          const light = (value: number) => {
            const unit = value / 255;
            return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
          };
          const luminance = (data: Uint8ClampedArray, at: number) =>
            0.2126 * light(data[at] ?? 0) +
            0.7152 * light(data[at + 1] ?? 0) +
            0.0722 * light(data[at + 2] ?? 0);
          const scale = 2;
          return texts.map((text) => {
            let most = 0;
            let ratio = 0;
            for (let y = Math.floor(text.y * scale); y < Math.ceil((text.y + text.h) * scale); y++)
              for (
                let x = Math.floor(text.x * scale);
                x < Math.ceil((text.x + text.w) * scale);
                x++
              ) {
                if (x < 0 || y < 0 || x >= a.width || y >= a.height) continue;
                const at = (y * a.width + x) * 4;
                const front = luminance(a.data, at);
                const back = luminance(b.data, at);
                if (Math.abs(front - back) > most) {
                  most = Math.abs(front - back);
                  ratio = (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
                }
              }
            // Under 2 percent of luminance nothing was drawn there: covered or clipped.
            return most < 0.02 ? 0 : ratio;
          });
        },
        drawn,
        bare,
        texts,
      );
      texts.forEach((text, index) => {
        const ratio = ratios[index] ?? 0;
        if (ratio === 0) return;
        measured++;
        if (ratio < 4.5)
          failed.push(`${theme} ${at} ms "${text.name.slice(0, 30)}" ${ratio.toFixed(2)}:1`);
      });
      return failed;
    };
    for (const at of contrastStops) {
      let failed = await measureStop(at);
      for (let attempt = 1; attempt < 3 && failed.length > 0; attempt++)
        failed = await measureStop(at);
      unreadable.push(...failed);
    }
  }
  await decoder.close();
  await page.bringToFront();
  assert.deepEqual(unreadable, [], "Every text the film shows has 4.5:1 against its background");
  assert(measured > 400, `The contrast check read the film's texts (${measured})`);

  // Chapter labels never break inside a word or spill out of their button, in any language.
  const labelLayouts: unknown[] = [];
  for (const locale of locales) {
    for (const width of [1440, 1380, 1280, 1180, 768, 390, 320]) {
      await page.setViewport({ width, height: 900 });
      await open(page, `/${locale}`);
      const layout = await page.evaluate(() => {
        const broken: string[] = [];
        for (const label of document.querySelectorAll(".chapter-button > span:last-child")) {
          const text = label.firstChild;
          if (!text?.textContent) continue;
          if (getComputedStyle(label).hyphens === "auto")
            broken.push(`${text.textContent}: auto hyphens`);
          if (label.scrollWidth > label.clientWidth + 1)
            broken.push(`${text.textContent}: overflows`);
          for (const match of text.textContent.matchAll(/\S+/g)) {
            const range = document.createRange();
            range.setStart(text, match.index);
            range.setEnd(text, match.index + match[0].length);
            if (range.getClientRects().length > 1) broken.push(`${match[0]}: split across lines`);
          }
        }
        const columns = getComputedStyle(
          document.querySelector(".chapters") ?? document.body,
        ).gridTemplateColumns.split(" ").length;
        // Every control of the film is at least 44 px each way (WCAG 2.2 target size).
        const small: string[] = [];
        for (const control of document.querySelectorAll<HTMLElement>(
          ".film-toggle, .film-scrubber, .chapter-button",
        )) {
          const box = control.getBoundingClientRect();
          if (box.width < 43.5 || box.height < 43.5)
            small.push(`${control.className} ${Math.round(box.width)} x ${Math.round(box.height)}`);
        }
        return { broken, columns, small };
      });
      assert.deepEqual(
        layout.broken,
        [],
        `${locale} at ${width} px: chapter labels stay whole words`,
      );
      assert.deepEqual(layout.small, [], `${locale} at ${width} px: film controls are 44 px`);
      labelLayouts.push({ locale, width, columns: layout.columns });
      if (width === 1280 || width === 390) {
        await page.$eval(".chapters", (row) =>
          row.scrollIntoView({ block: "center", behavior: "instant" }),
        );
        await screenshot(`${locale}-${width}-chapter-labels`);
      }
    }
  }

  // The header never overlaps itself: the wordmark ends before the language button starts, and the
  // language menu opens inside the screen, in every language from 320 to 430 px.
  for (const locale of locales) {
    for (const width of [320, 360, 375, 390, 393, 430]) {
      await page.setViewport({ width, height: 844 });
      await open(page, `/${locale}`);
      const header = await page.evaluate(() => {
        const brand = document.querySelector(".nav .brand")?.getBoundingClientRect();
        const word = document.querySelector(".nav .brand span");
        const wordBox =
          word && getComputedStyle(word).display !== "none" ? word.getBoundingClientRect() : null;
        const lang = document.querySelector(".lang summary")?.getBoundingClientRect();
        const details = document.querySelector<HTMLDetailsElement>(".lang");
        if (details) details.open = true;
        const menu = document.querySelector(".lang ul")?.getBoundingClientRect();
        if (details) details.open = false;
        const found: string[] = [];
        if (!brand || !lang || !menu) return ["missing header parts"];
        if (brand.right > lang.left + 0.5)
          found.push("the brand link runs under the language button");
        if (wordBox && wordBox.right > lang.left + 0.5)
          found.push("the wordmark runs under the language button");
        if (menu.left < 0 || menu.right > innerWidth)
          found.push("the language menu leaves the screen");
        if (lang.width < 43.5 || brand.width < 43.5)
          found.push("a header control is under 44 px wide");
        // Every control stays inside the header card's padding, the main button included (the
        // longest label, "Añadir a Chrome", used to touch the card's edge at 320 px).
        const nav = document.querySelector<HTMLElement>("nav.nav");
        if (nav) {
          const box = nav.getBoundingClientRect();
          const style = getComputedStyle(nav);
          const left = box.left + parseFloat(style.paddingLeft);
          const right = box.right - parseFloat(style.paddingRight);
          for (const control of nav.querySelectorAll(
            ":scope > a, :scope > details, :scope > button",
          )) {
            const item = control.getBoundingClientRect();
            if (item.width > 0 && (item.left < left - 0.5 || item.right > right + 0.5))
              found.push(`${control.textContent.trim().slice(0, 20)} leaves the header's padding`);
          }
        }
        return found;
      });
      assert.deepEqual(header, [], `${locale} at ${width} px: the header holds together`);
    }
  }

  // On a phone the chapter buttons sit under a stage taller than the screen. The film waits for its
  // panel, and a tap on a button brings the stage back so the film plays from that chapter (it used
  // to jump while only the buttons were on screen and stay frozen under a "Pause" label).
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 393, height: 700 },
    { width: 360, height: 740 },
    { width: 320, height: 640 },
  ]) {
    await page.setViewport(viewport);
    await open(page, "/en");
    await pause(1_200);
    assert.equal(
      await filmTime(),
      0,
      `${viewport.width} px: the film waits until its panel is in view`,
    );
    await page.click("#take-over .chapter-button");
    assert(
      await until(
        (time) =>
          Number(document.querySelector<HTMLInputElement>(".film-scrubber")?.value) > time &&
          (document.querySelector(".stage")?.getBoundingClientRect().top ?? -1e6) > -2,
        filmChapters[4].start + 300,
      ),
      `${viewport.width} px: a chapter button on a phone brings the stage back and plays from there`,
    );
    // Play from the controls with the picture off screen: the label must not lie. The page scrolls
    // the panel back, with its bottom edge at the bottom of the screen, and the film plays.
    await seek(1_000);
    await page.$eval(".film-toggle", (toggle) =>
      toggle.scrollIntoView({ block: "start", behavior: "instant" }),
    );
    await page.click(".film-toggle");
    assert.equal(await filmState(), "paused");
    await page.click(".film-toggle");
    const beforePlay = await filmTime();
    assert(
      await until(
        (time) => Number(document.querySelector<HTMLInputElement>(".film-scrubber")?.value) > time,
        beforePlay + 600,
      ),
      `${viewport.width} px: Play with the picture off screen plays it`,
    );
    assert(
      await until(() => {
        const box = document.querySelector(".dock")?.getBoundingClientRect();
        return box !== undefined && box.top >= -2 && box.bottom <= innerHeight + 2;
      }),
      `${viewport.width} px: Play brings the whole panel into view`,
    );
  }

  // 3. Playback, pause, scrubber, end state and visibility, at 1440 x 900.
  await page.setViewport(viewports.desktop);
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-motion", value: "no-preference" },
  ]);
  await open(page, "/en");
  await waitFor(() => document.querySelector(".film")?.getAttribute("data-state") === "playing");
  const started = await filmTime();
  await pause(900);
  assert((await filmTime()) > started + 400, "The film plays while it is on screen");
  await page.click(".film-toggle");
  assert.equal(await filmState(), "paused");
  const pausedAt = await filmTime();
  await pause(500);
  assert.equal(await filmTime(), pausedAt, "Pause holds the frame");
  await seek(9_450);
  const watching = await page.evaluate(() => ({
    current: document.querySelector(".chapter.is-current")?.id,
    valueText: document.querySelector(".film-scrubber")?.getAttribute("aria-valuetext"),
  }));
  assert.deepEqual(watching, {
    current: "watch",
    valueText: "Chapter 4 of 6: Watch it record",
  });
  await screenshot("film-watch-1440");
  const opacityOf = async (selector: string) =>
    page.$eval(selector, (element) => Number(getComputedStyle(element).opacity));
  await seek(filmDuration - 300);
  await page.click(".film-toggle");
  await waitFor(() => document.querySelector(".film")?.getAttribute("data-state") === "ended");
  assert.equal(
    await page.$eval(".film-toggle-label", (label) => label.textContent),
    catalogs.en.home.film.again,
  );
  assert.equal(
    await opacityOf(".stage .chip-guide .file-chip"),
    1,
    "The film ends on its finished frame, not in a loop",
  );
  assert.equal(
    await page.$eval(".film-toggle", (toggle) => getComputedStyle(toggle).animationName),
    "pulse",
    "Watch again pulses once when the film ends",
  );
  await page.click(".film-toggle");
  await pause(200);
  assert((await filmTime()) < 1500, "Watch again starts over");
  await page.$eval("#faq", (element) =>
    element.scrollIntoView({ block: "start", behavior: "instant" }),
  );
  await pause(300);
  const hiddenAt = await filmTime();
  await pause(600);
  assert.equal(await filmTime(), hiddenAt, "The film waits while it is off screen");
  assert.equal(await filmState(), "playing", "and resumes when the reader comes back");
  await open(page, "/en#take-over");
  const direct = await filmTime();
  assert(
    direct >= filmChapters[4].start && direct < filmChapters[5].start,
    "A direct chapter link seeks the film",
  );
  assert(
    (await page.$eval(".film", (film) => film.getBoundingClientRect().top)) < 200,
    "A direct chapter link shows the film",
  );

  // A resize reads the animation list again. A finished animation with no fill is left out of
  // that list, so seeking back after a late resize must still show the early frames.
  await open(page, "/en");
  await page.click(".film-toggle");
  await seek(15_000);
  await page.setViewport({ width: 1400, height: 900 });
  await pause(150);
  await seek(1_000);
  assert.equal(
    await opacityOf(".stage .f-empty"),
    1,
    "Seeking back after a resize shows the first chapter's welcome cards",
  );
  await page.setViewport(viewports.desktop);

  // Where the motion plays: every animation between 5% and 95% done, sampled every 100 ms.
  for (const name of ["desktop", "phone"] as const) {
    await page.setViewport(viewports[name]);
    await open(page, "/en");
    await page.click(".film-toggle");
    if (name === "phone")
      await page.$eval(".stage", (stage) =>
        stage.scrollIntoView({ block: "start", behavior: "instant" }),
      );
    const samples = await page.evaluate((total) => {
      const input = document.querySelector<HTMLInputElement>(".film-scrubber");
      const stage = document.querySelector(".stage");
      if (!input || !stage) throw new Error("Missing film");
      const found: { time: number; target: string; top: number; bottom: number }[] = [];
      for (let time = 0; time <= total; time += 100) {
        input.value = String(time);
        input.dispatchEvent(new Event("input"));
        for (const animation of stage.getAnimations({ subtree: true })) {
          const progress = animation.effect?.getComputedTiming().progress;
          const target = (animation.effect as KeyframeEffect | null)?.target;
          if (typeof progress !== "number" || progress < 0.05 || progress > 0.95 || !target)
            continue;
          if ((animation as CSSAnimation).animationName === "wave") continue;
          const r = target.getBoundingClientRect();
          found.push({
            time,
            target: target.className,
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
          });
        }
      }
      return found;
    }, filmDuration);
    const height = viewports[name].height;
    const visible = samples.filter((sample) => sample.bottom > 0 && sample.top < height).length;
    const bottomFifth = samples.filter((sample) => sample.top > height * 0.8).length;
    motion.push({ viewport: name, samples: samples.length, visible, bottomFifth });
    if (name === "desktop")
      assert.equal(
        visible,
        samples.length,
        "At 1440 x 900 the whole film plays in the first screen",
      );
  }
  await page.setViewport(viewports.desktop);
  await open(page, "/en");
  await page.click(".film-toggle");
  await seek(15_000);
  await screenshot("film-lift-midpoint-1440");

  // 4. Reduced motion: no autoplay, finished chapter frames only.
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  await open(page, "/en");
  await pause(600);
  assert.equal(await filmState(), "paused", "Reduced motion never starts the film by itself");
  // The range input rounds to its 100 ms step; the frame shown is the chapter's last millisecond.
  const currentChapter = async () => page.$eval(".chapter.is-current", (chapter) => chapter.id);
  assert.equal(await filmTime(), filmChapters[1].start, "It opens on chapter 1's last frame");
  assert.equal(await currentChapter(), "describe");
  await page.click("#plan .chapter-button");
  assert.equal(await filmTime(), filmChapters[2].still, "A chapter with a still rests on it");
  assert.equal(await currentChapter(), "plan");
  await screenshot("reduced-motion-plan-1440");
  // The scrubber also lands on finished chapter frames: a drag into the lift or into the live
  // recording shows the chapter's own still, never a frame caught halfway through a move.
  const lastFrame = await look("#video .chapter-button");
  await seek(15_000);
  assert.equal(await look(), lastFrame, "Reduced motion: a scrub into the lift shows chapter 6");
  const watchFrame = await look("#watch .chapter-button");
  await seek(7_700);
  assert.equal(await look(), watchFrame, "Reduced motion: a scrub into chapter 4 shows its still");
  await seek(filmDuration);
  assert.equal(await filmState(), "ended");
  assert.equal(
    await page.$eval(".film-toggle", (toggle) => getComputedStyle(toggle).animationName),
    "none",
    "Reduced motion: Watch again does not pulse",
  );
  // Play advances one finished chapter frame every 3.5 s, and nothing in between.
  await open(page, "/en");
  await page.click(".film-toggle");
  const slideshowStart = Date.now();
  const slides: { value: number; at: number }[] = [];
  while (Date.now() - slideshowStart < 8_000) {
    const value = await filmTime();
    if (slides.at(-1)?.value !== value) slides.push({ value, at: Date.now() - slideshowStart });
    await pause(100);
  }
  assert.deepEqual(
    slides.map((slide) => slide.value),
    [filmChapters[1].start, 4_300, 7_400],
    "The slideshow shows chapter 1, 2 and 3 as finished frames, one after the other",
  );
  assert(
    slides.every((slide, index) => {
      const previous = slides[index - 1];
      return !previous || Math.abs(slide.at - previous.at - 3_500) < 700;
    }),
    `The slideshow steps about every 3.5 s (${slides.map((slide) => slide.at).join(", ")} ms)`,
  );
  await page.setViewport(viewports.phone);
  await open(page, "/es#video");
  await screenshot("reduced-motion-video-phone");
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "no-preference" }]);

  // 5. Keyboard.
  await page.setViewport(viewports.desktop);
  await open(page, "/en");
  await page.keyboard.press("Tab");
  assert.equal(await page.$eval(".skip", (element) => document.activeElement === element), true);
  await page.keyboard.press("Enter");
  assert.equal(new URL(page.url()).hash, "#main");
  await page.focus(".film-toggle");
  await page.keyboard.press("Enter");
  assert.equal(await filmState(), "paused", "The film toggle works by keyboard");
  await page.focus("#answer .chapter-button");
  await page.keyboard.press("Enter");
  assert.equal(new URL(page.url()).hash, "#answer");
  await page.focus(".film-scrubber");
  const beforeKey = await filmTime();
  await page.keyboard.press("ArrowRight");
  assert((await filmTime()) > beforeKey, "The scrubber is a real range input");
  await screenshot("keyboard-chapter-focus");
  // The stage is a picture: nothing in it takes focus and the film announces nothing. After the
  // main button, Tab reaches the toggle, the scrubber and the six chapter buttons in DOM order,
  // each with a focus ring of at least 3 px.
  assert.equal(
    await page.$$eval(
      ".stage :is(a[href], button, input, select, textarea, summary, [tabindex], [contenteditable])",
      (focusable) => focusable.length,
    ),
    0,
    "Nothing inside the stage can take focus",
  );
  assert.equal(
    await page.$$eval(
      ".film [aria-live], .film [role=status], .film [role=alert]",
      (live) => live.length,
    ),
    0,
    "The film has no live region",
  );
  // Start from the main button just before the film: the hero's, or the header's on a wide window.
  await page.evaluate(() => {
    const hero = document.querySelector<HTMLElement>(".hero-copy .button");
    (hero?.checkVisibility()
      ? hero
      : document.querySelector<HTMLElement>(".topbar .button.primary")
    )?.focus();
  });
  const tabOrder: string[] = [];
  for (let step = 0; step < 8; step++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element) return { name: "none", ring: 0 };
      const style = getComputedStyle(element);
      return {
        name: element.closest(".chapter")?.id ?? element.className,
        ring: style.outlineStyle === "none" ? 0 : Number.parseFloat(style.outlineWidth),
      };
    });
    assert(stop.ring >= 3, `Tab stop ${stop.name} shows a focus ring of at least 3 px`);
    tabOrder.push(stop.name);
  }
  assert.deepEqual(
    tabOrder,
    ["film-toggle", "film-scrubber", ...filmChapters.map((chapter) => chapter.id)],
    "Focus moves through the film controls in DOM order",
  );
  await page.click(".lang summary");
  await page.click('.lang a[hreflang="pt-BR"]');
  await page.waitForSelector('html[lang="pt-BR"]');
  await page.click('footer a[href="/pt-BR/privacy"]');
  await page.waitForSelector('link[rel="canonical"][href="https://enarro.app/pt-BR/privacy"]');
  await page.click(".lang summary");
  await page.click('.lang a[hreflang="es"]');
  await page.waitForSelector('link[rel="canonical"][href="https://enarro.app/es/privacy"]');

  // 5b. Theme: Light, Dark or System, in the nav (the footer on a phone). A choice survives a reload
  // with no frame in the other theme, beats the system, flips the product mark and the toolbar
  // color, and System follows the system live. Each copy of the control stays in step with the
  // other, and every rule that is dark follows the choice, not the system.
  const themeState = () =>
    page.evaluate(
      (key, attribute) => ({
        attribute: document.documentElement.getAttribute(attribute),
        stored: localStorage.getItem(key),
        toolbar: [...document.querySelectorAll('meta[name="theme-color"]')].map((meta) =>
          meta.getAttribute("content"),
        ),
        marks: [...document.querySelectorAll<HTMLImageElement>(".nav .brand img")]
          .filter((image) => image.checkVisibility())
          .map((image) => /mark-(light|dark)/.exec(image.src)?.[1]),
        checked: [
          ...document.querySelectorAll<HTMLInputElement>("[data-theme-choice] input:checked"),
        ].map((input) => input.value),
      }),
      THEME.key,
      THEME.attribute,
    );
  const chooseTheme = async (value: ThemeMode, where: "nav" | "footer" = "nav") => {
    if (where === "nav" && !(await page.$(".nav .theme[open]")))
      await page.click(".nav .theme summary");
    await page.click(
      `${where === "nav" ? ".nav .theme" : ".footer-theme"} .theme-option:has(input[value="${value}"])`,
    );
  };
  const expectTheme = async (expected: "light" | "dark", stored: ThemeMode | null, why: string) => {
    assert.deepEqual(
      await themeState(),
      {
        attribute: expected,
        stored,
        toolbar: [THEME.themeColor[expected]],
        marks: [expected],
        checked: [stored ?? "system", stored ?? "system"],
      },
      why,
    );
    // The rules written for the dark theme follow the theme on screen, not the system's: the deep
    // blocks are the primary green in light and a lifted surface in dark, and the film's stage
    // lifts Fennel's blue in dark.
    assert.deepEqual(
      await page.evaluate((dark) => {
        const root = getComputedStyle(document.documentElement);
        const stage = document.querySelector(".stage");
        return {
          deep:
            root.getPropertyValue("--deep").trim() ===
            root.getPropertyValue(dark ? "--surface-hover" : "--primary").trim(),
          fennel: stage
            ? getComputedStyle(stage).getPropertyValue("--fennel").includes("color-mix") === dark
            : true,
        };
      }, expected === "dark"),
      { deep: true, fennel: true },
      `${why}: the stylesheet's dark rules follow the theme on screen`,
    );
  };
  // The nav control in each language: a native radio group with its words.
  for (const locale of locales) {
    await page.setViewport(viewports.desktop);
    await open(page, `/${locale}`);
    const common = catalogs[locale].common;
    await page.click(".nav .theme summary");
    assert.deepEqual(
      await page.$$eval(".nav .theme-option", (options) =>
        options.map((option) => {
          const input = option.querySelector("input");
          return [
            Math.round(option.getBoundingClientRect().height) >= 44,
            input?.type,
            input?.name,
            option.querySelector("svg") !== null,
            option.textContent,
          ];
        }),
      ),
      (["light", "dark", "system"] as const).map((mode) => [
        true,
        "radio",
        "theme-nav",
        true,
        common.themes[mode],
      ]),
      `${locale}: each theme is a native radio in one group, at least 44 px tall, with an icon and its word`,
    );
    assert.equal(
      await page.$eval(".nav .theme legend", (legend) => legend.textContent),
      common.theme,
    );
    assert.equal(
      await page.$eval(".nav .theme summary .sr-only", (name) => name.textContent),
      `${common.theme}: ${common.themes.system}`,
      `${locale}: the nav button names the current choice`,
    );
    assert.equal(
      await page.$eval(".footer-theme", (footer) => footer.checkVisibility()),
      false,
      `${locale}: the footer copy stays out of the way where the nav holds the control`,
    );
    // The two menus share one group: opening the language menu closes this one.
    await page.click(".nav .lang summary");
    assert.equal(await page.$(".nav .theme[open]"), null, "Only one nav menu is open at a time");
    await page.click(".nav .lang summary");
  }
  // A menu is a native <details>, which stays open until someone closes it. Escape, a click outside
  // and Tab out of it each close it; Escape also puts focus back on its button.
  const menuIsOpen = async (menu: ".theme" | ".lang") =>
    (await page.$(`.nav ${menu}[open]`)) !== null;
  for (const menu of [".theme", ".lang"] as const) {
    await page.click(`.nav ${menu} summary`);
    assert.equal(await menuIsOpen(menu), true, `${menu}: the button opens its menu`);
    await page.keyboard.press("Escape");
    assert.equal(await menuIsOpen(menu), false, `${menu}: Escape closes the menu`);
    assert.equal(
      await page.evaluate(
        (selector) => document.activeElement === document.querySelector(selector),
        `.nav ${menu} summary`,
      ),
      true,
      `${menu}: Escape returns focus to the menu button`,
    );
    await page.click(`.nav ${menu} summary`);
    await page.click("#hero-title");
    assert.equal(await menuIsOpen(menu), false, `${menu}: a click outside closes the menu`);
    await page.click(`.nav ${menu} summary`);
    for (let tabs = 0; tabs < 12 && (await menuIsOpen(menu)); tabs++)
      await page.keyboard.press("Tab");
    assert.equal(await menuIsOpen(menu), false, `${menu}: Tab out of the menu closes it`);
  }
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-motion", value: "no-preference" },
  ]);
  await open(page, "/en");
  await page.click(".nav .theme summary");
  await expectTheme("light", null, "A first visit follows the system (light) and marks System");
  await chooseTheme("dark");
  await expectTheme("dark", "dark", "Dark paints at once and moves the product mark and toolbar");
  await screenshot("theme-dark-chosen-light-system");
  const paints = await page.evaluateOnNewDocument((attribute) => {
    const seen: (string | null)[] = [];
    window.enarroThemePaints = seen;
    // <html> does not exist yet when this runs, so watch the document and everything under it.
    new MutationObserver(() => seen.push(document.documentElement.getAttribute(attribute))).observe(
      document,
      { attributes: true, attributeFilter: [attribute], subtree: true },
    );
  }, THEME.attribute);
  await open(page, "/en");
  await expectTheme("dark", "dark", "Dark survives a reload");
  assert.deepEqual(
    await page.evaluate(() => window.enarroThemePaints),
    ["dark"],
    "A reload paints dark first and never shows light",
  );
  assert.deepEqual(
    await page.$$eval("head script:not([type])", (scripts) =>
      scripts.map((script) => script.getAttribute("src")),
    ),
    ["/assets/theme.js"],
    "The theme script is a classic file, not inline and not a module",
  );
  // The choice reaches the other pages and the other languages through storage.
  await open(page, "/pt-BR/privacy");
  await expectTheme("dark", "dark", "Dark follows the person to another page and language");
  assert.deepEqual(await page.evaluate(() => window.enarroThemePaints), ["dark"]);
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-reduced-motion", value: "no-preference" },
  ]);
  await chooseTheme("light");
  await expectTheme("light", "light", "Light replaces Dark, and beats a dark system");
  await screenshot("theme-light-chosen-dark-system");
  await open(page, "/en");
  await expectTheme("light", "light", "Light survives a reload while the system is dark");
  assert.deepEqual(await page.evaluate(() => window.enarroThemePaints), ["light"]);
  await chooseTheme("system");
  await expectTheme("dark", "system", "System follows the dark system");
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-motion", value: "no-preference" },
  ]);
  // The browser tells the page about a system change a moment later, without a reload.
  await page.waitForFunction(
    (attribute) => document.documentElement.getAttribute(attribute) === "light",
    {},
    THEME.attribute,
  );
  await expectTheme("light", "system", "System follows a system change without a reload");
  // Keyboard: arrows move through the radio group and choose, like any native radio.
  await page.focus('.nav .theme input[value="system"]');
  await page.keyboard.press("ArrowUp");
  await expectTheme("dark", "dark", "Arrow keys change the theme");
  assert.equal(
    await page.$eval(
      '.nav .theme-option:has(input[value="dark"])',
      (option) => getComputedStyle(option).outlineStyle,
    ),
    "solid",
    "The focused theme row shows a focus ring",
  );
  await screenshot("theme-keyboard-focus");
  // On a phone the footer holds the control, and the nav copy follows it.
  await page.setViewport(viewports.phone);
  assert.equal(await page.$eval(".nav .theme", (menu) => menu.checkVisibility()), false);
  await chooseTheme("light", "footer");
  await expectTheme(
    "light",
    "light",
    "The footer control sets the theme, and the nav copy follows",
  );
  await page.$eval(".footer-theme", (footer) => footer.scrollIntoView({ block: "center" }));
  await screenshot("theme-footer-phone");
  // Forced colors: the choice stays readable, and the radios stay native.
  await page.setViewport(viewports.desktop);
  const forced = await page.createCDPSession();
  await forced.send("Emulation.setEmulatedMedia", {
    features: [{ name: "forced-colors", value: "active" }],
  });
  if (!(await page.$(".nav .theme[open]"))) await page.click(".nav .theme summary");
  assert.equal(
    await page.$eval('.nav .theme input[value="light"]', (input) => input.checkVisibility()),
    true,
  );
  await screenshot("theme-forced-colors");
  await forced.send("Emulation.setEmulatedMedia", { features: [] });
  await forced.detach();
  await page.removeScriptToEvaluateOnNewDocument(paints.identifier);
  await page.evaluate((key) => {
    localStorage.removeItem(key);
  }, THEME.key);
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);

  // 6. The real sample with scripts off: play, pause, seek, and a download when media fails.
  await page.setJavaScriptEnabled(false);
  await open(page, "/en#sample");
  await page.$eval("video", (video) => {
    video.muted = true;
    void video.play();
  });
  await waitFor(() => {
    const video = document.querySelector("video");
    return !!video && !video.paused && video.currentTime > 0.05 && video.videoWidth > 0;
  });
  await page.$eval("video", (video) => {
    video.pause();
    video.currentTime = video.duration * 0.98;
  });
  await waitFor(() => {
    const video = document.querySelector("video");
    return !!video && video.paused && !video.seeking && video.readyState >= 2;
  });
  const video = await page.$eval("video", (video) => ({
    width: video.videoWidth,
    height: video.videoHeight,
    durationSeconds: video.duration,
    nativeControls: video.controls,
    autoplay: video.autoplay,
  }));
  assert.equal(video.nativeControls, true);
  assert.equal(video.autoplay, false);
  await screenshot("actual-video-seeked");
  const downloads = await page.$$eval(".files a", (links) =>
    links.map((link) => ({
      href: link.getAttribute("href"),
      download: link.hasAttribute("download"),
    })),
  );
  assert.equal(downloads.length, 4);
  assert(downloads.every((link) => link.download));
  blockVideo = true;
  await page.setCacheEnabled(false);
  await open(page, "/en#sample");
  await page.$eval("video", (video) => {
    video.src = "/assets/sample/walkthrough.mp4?failure-check";
    video.load();
    void video.play().catch(() => undefined);
  });
  await waitFor(() => !!document.querySelector("video")?.error);
  assert.equal(
    await page.$$eval('.files a[href$=".mp4"]', (links) => links.length),
    1,
    "Media failure keeps a direct video download",
  );
  await screenshot("video-load-error-with-download");
  blockVideo = false;
  await page.setCacheEnabled(true);

  // 7. Forced colors, zoom, font fallback, narrow phones and print.
  const cdp = await page.createCDPSession();
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "forced-colors", value: "active" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  });
  await open(page, "/en");
  await screenshot("forced-colors");
  await noOverflow("forced colors");
  // Forced colors drop every fill, so each drawn card, chip and bracket keeps a CanvasText edge.
  assert.deepEqual(
    await page.evaluate(() => {
      const text = getComputedStyle(document.body).color;
      const missing: string[] = [];
      for (const selector of [
        ".film-frame",
        ".stage .player",
        ".stage .page",
        ".stage .sheet",
        ".stage .file-chip",
        ".stage .cursor-label",
      ]) {
        const style = getComputedStyle(document.querySelector(selector) ?? document.body);
        if (style.outlineStyle !== "solid" || style.outlineColor !== text) missing.push(selector);
      }
      for (const corner of document.querySelectorAll(".stage .brackets i")) {
        const style = getComputedStyle(corner);
        if (style.borderTopColor !== text && style.borderBottomColor !== text)
          missing.push("a bracket corner");
      }
      return missing;
    }),
    [],
    "Forced colors: drawn cards, chips and brackets keep a CanvasText edge",
  );
  await cdp.send("Emulation.setEmulatedMedia", { features: [] });
  await page.setViewport({ width: 720, height: 450, deviceScaleFactor: 2 });
  await open(page, "/pt-BR#watch");
  await noOverflow("200 percent desktop zoom equivalent");
  await screenshot("zoom-200-percent");
  blockFont = true;
  await page.setCacheEnabled(false);
  await page.setViewport(viewports.phone);
  await open(page, "/es");
  await noOverflow("font fallback");
  await screenshot("font-fallback-es-phone");
  blockFont = false;
  await page.setJavaScriptEnabled(true);
  for (const locale of locales) {
    await page.setViewport({ width: 320, height: 844 });
    await open(page, `/${locale}`);
    await page.click(".film-toggle");
    await seek(16_300);
    await noOverflow(`${locale} at 320 px`);
    await page.$eval(".stage", (stage) =>
      stage.scrollIntoView({ block: "start", behavior: "instant" }),
    );
    await screenshot(`${locale}-320-player`);
  }
  await page.setCacheEnabled(true);
  // A fresh page isolates print from the earlier low-level forced-color emulation.
  const printPage = await browser.newPage();
  await printPage.setRequestInterception(true);
  printPage.on("request", intercept);
  await printPage.setViewport(viewports.phone);
  await printPage.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await printPage.emulateMediaType("print");
  await open(printPage, "/en");
  assert.equal(await printPage.evaluate(() => matchMedia("print").matches), true);
  // Paper is always light: browsers print no backgrounds, so dark's pale ink would land on white.
  // Checked for a system that is dark, a page set to Dark, and a page with no script that follows
  // the system. The light --ink is #1d1d20.
  const paperInk = () =>
    printPage.evaluate(() => ({
      theme: document.documentElement.dataset.theme ?? null,
      ink: getComputedStyle(document.documentElement).getPropertyValue("--ink").trim(),
      text: getComputedStyle(document.querySelector("h1") ?? document.body).color,
      scheme: getComputedStyle(document.documentElement).colorScheme,
      marks: [
        ...new Set(
          [...document.querySelectorAll<HTMLImageElement>(".avatar img")]
            .filter((image) => image.checkVisibility())
            .map((image) => /mark-(light|dark)/.exec(image.src)?.[1]),
        ),
      ],
    }));
  const lightPaper = (theme: string | null) => ({
    theme,
    ink: "#1d1d20",
    text: "rgb(29, 29, 32)",
    scheme: "light",
    marks: ["light"],
  });
  assert.deepEqual(await paperInk(), lightPaper("dark"), "Print: a dark system still prints light");
  await printPage.evaluate((key) => localStorage.setItem(key, "dark"), THEME.key);
  await open(printPage, "/en");
  assert.deepEqual(await paperInk(), lightPaper("dark"), "Print: a page set to Dark prints light");
  await printPage.evaluate(() => localStorage.clear());
  await printPage.setJavaScriptEnabled(false);
  await open(printPage, "/en");
  assert.deepEqual(await paperInk(), lightPaper(null), "Print: a page without the script is light");
  await printPage.setJavaScriptEnabled(true);
  await open(printPage, "/en");
  assert.deepEqual(
    await printPage.evaluate(() => ({
      files: Number(
        getComputedStyle(document.querySelector(".stage .chip-guide .file-chip") ?? document.body)
          .opacity,
      ),
      controls: getComputedStyle(document.querySelector(".film-controls") ?? document.body).display,
      // The paper has no current chapter: every sentence prints.
      sentences: [...document.querySelectorAll(".chapter p")].every(
        (sentence) => getComputedStyle(sentence).visibility === "visible",
      ),
    })),
    { files: 1, controls: "none", sentences: true },
    "Print shows the final frame without film controls, and all six chapter sentences",
  );
  const printScreenshot = resolve(cache, "print.png");
  await printPage.screenshot({ path: printScreenshot, fullPage: true });
  screenshots.push(printScreenshot);
  await printPage.close();

  // 8. Real localized 404s.
  await page.setJavaScriptEnabled(false);
  for (const locale of locales) {
    const response = await open(page, `/${locale}/no-such-page`);
    assert.equal(response?.status(), 404);
    assert.equal(
      await page.$eval("h1", (element) => element.textContent),
      catalogs[locale].notFound.heading,
    );
    assert.equal(await page.$('link[rel="canonical"]'), null);
    assert.equal(await page.$eval('meta[name="robots"]', (element) => element.content), "noindex");
    await screenshot(`${locale}-404-phone`, true);
  }
  assert.deepEqual(errors, []);
  const evidence = {
    at: new Date().toISOString(),
    browser: await browser.version(),
    origin: server.url.origin,
    externalNetworkBlocked: true,
    checkedPages,
    nativeControlImages,
    checks: [
      scriptOnly
        ? "pages with scripts off were skipped (--script)"
        : "every page with scripts off, both themes, desktop and phone, final-frame stage",
      "chapter words in order and chapter fragments without the script",
      "first screen holds what, who and the main button at 2000, 1440 and 390 in every locale and theme",
      "every chapter button seeks the film and updates the URL and aria-current",
      "chapter labels never split inside a word at 1440, 1380, 1280, 1180, 768, 390 and 320 px",
      "film controls are 44 px at the same widths; one chapter button is aria-current at a time",
      "cursor tips land in their targets and every clamped text box holds its words at the six stills, at 7 viewports in 3 languages",
      "the lift changes content only in its 160 ms crossfade, and any film time looks the same however it is reached",
      "the three playback beats change within 51 ms and the clock steps to the cue times",
      "play, pause, scrubber, end state, watch again (it pulses once) and off-screen waiting",
      "direct chapter fragments seek the film",
      "where each animation plays while it is 5 to 95 percent done",
      "reduced motion: no autoplay, the scrubber and the slideshow land on finished chapter frames, no pulse",
      "keyboard skip, toggle, chapter button and scrubber; focus order, 3 px rings, nothing focusable in the stage, no live region",
      "language menu keeps the legal page",
      "theme: Light, Dark and System from the nav and the footer set data-theme, survive a reload with no frame in the other theme, beat the system, flip the mark and toolbar color, and System follows the system live; no control without the script",
      "native sample play/pause/seek and exact export links",
      "video failure keeps the download",
      "forced colors keep CanvasText edges; 200 percent zoom, font fallback, 320 px and print",
      "real localized 404s",
      "no overflow or external network",
    ],
    folds,
    labelLayouts,
    motion,
    video,
    errors,
    screenshots,
  };
  await writeFile(resolve(cache, "browser-evidence.json"), JSON.stringify(evidence, null, 2));
  console.log(
    JSON.stringify(
      {
        checkedPages,
        screenshots: screenshots.length,
        motion,
        evidence: resolve(cache, "browser-evidence.json"),
        errors,
      },
      null,
      2,
    ),
  );
} catch (error) {
  const tabs = await browser.pages();
  const last = tabs[tabs.length - 1];
  if (last) await last.screenshot({ path: resolve(cache, "failure.png"), fullPage: true });
  throw error;
} finally {
  await browser.close();
  await server.stop(true);
}
