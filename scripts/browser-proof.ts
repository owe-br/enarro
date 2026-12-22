import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import puppeteer, { TargetType, type Page, type Target, type WebWorker } from "puppeteer-core";
import { z } from "zod";
import { JournalEntrySchema, RecordingSchema } from "../apps/extension/src/shared/protocol.ts";
import { RunSchema, type AgentRun } from "../apps/extension/src/shared/agent.ts";
import { PROOF_ORIGIN } from "../apps/extension/src/shared/fixture.ts";
import { SIGN_IN_PROVIDER_IDS } from "../apps/extension/src/shared/providers.ts";
import en from "../apps/extension/src/i18n/locales/en.json";
import es from "../apps/extension/src/i18n/locales/es.json";
import ptBR from "../apps/extension/src/i18n/locales/pt-BR.json";
import mcpEn from "../apps/extension/src/i18n/mcp/en.json";
import providersEn from "../apps/extension/src/i18n/providers/en.json";
import { timecode } from "../apps/extension/src/ui/format.ts";
import {
  EXTENSION_ID,
  SETUP_DONE,
  SETUP_STAGE_RULE,
  SnapshotSchema,
  THEME,
  type Language,
} from "@enarro/shared";
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from "mediabunny";
import { createProofServer } from "./proof-server.ts";
import { startMcpBrowserProof } from "./mcp-browser-proof.ts";
import {
  approvalPlan,
  assertFinishedPlan,
  filled,
  HttpRequestSchema,
  savePreferences,
} from "./proof-helpers.ts";

// Drives the built extension in a disposable Chrome for Testing profile against the local
// fixture, with fake model streams in the extension's worker.
// Evidence goes to ~/.cache/enarro/extension. No screen-sharing prompt or
// debugger notice is bypassed, so monitor capture stays a human check.
const root = resolve(import.meta.dirname, "..");
const cache = resolve(
  homedir(),
  ".cache/enarro/extension",
  `browser-${new Date().toISOString().replaceAll(":", "-")}-${crypto.randomUUID()}`,
);
await mkdir(cache, { recursive: true, mode: 0o700 });

// Headless Chrome never answers Chrome's site access prompt: chrome.permissions.request does not
// resolve. The two-tab case needs real scripting in a tab the toolbar was never clicked on, so a
// copy of the build grants 127.0.0.1 at install, in place of the person's yes. The main fixture
// stays on localhost, which still works only through the toolbar's activeTab grant.
const TABS_ORIGIN = `http://127.0.0.1:${new URL(PROOF_ORIGIN).port}`;
const extensionDirectory = resolve(cache, "extension");
await cp(resolve(root, "apps/extension/dist/chrome-mv3"), extensionDirectory, { recursive: true });
const manifestPath = resolve(extensionDirectory, "manifest.json");
const manifest = z
  .looseObject({ host_permissions: z.array(z.string()).optional() })
  .parse(JSON.parse(await readFile(manifestPath, "utf8")));
assert(
  !z.array(z.string()).parse(manifest.permissions).includes("webNavigation"),
  "The proof must use the existing manifest permissions",
);
await writeFile(
  manifestPath,
  JSON.stringify({
    ...manifest,
    host_permissions: [...(manifest.host_permissions ?? []), "http://127.0.0.1/*"],
  }),
);
console.log(`Browser proof evidence: ${cache}`);

/** Read the actual encoded video, not the settings we asked the recorder for. */
async function measureVideo(bytes: Buffer) {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    assert(track, "No video track");
    let packets = 0;
    let seconds = 0;
    for await (const packet of new EncodedPacketSink(track).packets()) {
      packets++;
      seconds = packet.timestamp + packet.duration;
    }
    return {
      codec: await track.getCodec(),
      width: await track.getCodedWidth(),
      height: await track.getCodedHeight(),
      audio: (await input.getPrimaryAudioTrack()) !== null,
      packets,
      seconds,
      fps: Number((packets / seconds).toFixed(1)),
    };
  } finally {
    input.dispose();
  }
}

function testChrome(): string {
  const override = process.env.ENARRO_TEST_CHROME;
  if (override && existsSync(override)) return override;
  const directory = resolve(homedir(), ".cache/puppeteer/chrome");
  if (existsSync(directory)) {
    for (const version of readdirSync(directory).sort().reverse()) {
      const path = resolve(
        directory,
        version,
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      );
      if (existsSync(path)) return path;
    }
  }
  throw new Error(
    "Chrome for Testing is missing. Set ENARRO_TEST_CHROME to its executable path. Branded Chrome ignores unpacked test extensions.",
  );
}

const server = createProofServer();
/** How long a page may take to show something. Long, so a busy computer is not a broken page. */
const WAIT_MS = 60_000;
const browser = await puppeteer.launch({
  executablePath: testChrome(),
  headless: true,
  enableExtensions: true,
  // A shared, busy machine can stall a long page for a while; a real hang still fails.
  protocolTimeout: 120_000,
  defaultViewport: { width: 1440, height: 900 },
  args: [
    "--lang=en-US",
    "--window-size=1440,900",
    // With the Mac's screen locked, drawing on the graphics card takes seconds per picture.
    "--disable-gpu",
    // No provider request can leave this disposable browser, even if a mock is lost on restart.
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ],
});
const errors: string[] = [];
let mcp: Awaited<ReturnType<typeof startMcpBrowserProof>> | undefined;
const report: Record<string, unknown> = {
  at: new Date().toISOString(),
  evidenceDirectory: cache,
  browser: await browser.version(),
};

const StoredSchema = z.object({
  recordings: RecordingSchema.array(),
  journal: JournalEntrySchema.array(),
  raw: z.string(),
});
const FONT = "Schibsted Grotesk";

try {
  const installedId = await browser.installExtension(extensionDirectory);
  const extension = [...(await browser.extensions()).values()].find(
    (item) => item.id === installedId,
  );
  if (!extension) throw new Error("The Enarro extension did not load in Chrome for Testing.");
  report.extensionId = extension.id;
  if (extension.id !== EXTENSION_ID)
    throw new Error("The packaged extension has the wrong store identity.");
  const extensionUrl = (path: string) => `chrome-extension://${extension.id}/${path}`;

  /** Every extension page this proof opens reports its uncaught errors here. */
  function watchErrors(target: Page): Page {
    target.setDefaultTimeout(WAIT_MS);
    target.on("pageerror", (error) => {
      errors.push(`${target.url()}: ${String(error)}`);
    });
    return target;
  }

  const fixture = await browser.newPage();
  await fixture.goto(`${PROOF_ORIGIN}/start`, { waitUntil: "load" });
  await fixture.evaluate(() => {
    document.title =
      "Example software walkthrough with a deliberately long page title to check the recording list layout, inline playback and narrow side panel without repeating the full heading";
  });
  const page = watchErrors(await browser.newPage());
  await page.goto(extensionUrl("library.html"), { waitUntil: "load" });
  await page.waitForSelector(".empty", { timeout: WAIT_MS });

  // The toolbar action is what grants tab capture. Chrome treats it like a real click.
  await fixture.bringToFront();
  await extension.triggerAction(fixture);
  await page.bringToFront();
  await page.waitForSelector(".empty", { timeout: WAIT_MS });
  // Keep the native panel out of library screenshots in the disposable test profile.
  await page.evaluate("chrome.sidePanel.setOptions({ enabled: false })");

  /** Fonts loaded, entrance animations finished, two frames painted, each wait bounded. */
  async function settle(target: Page): Promise<void> {
    await target.evaluate(async () => {
      // A paused animation or a hidden page's frames must not hold the check forever.
      const bounded = (work: Promise<unknown>, ms: number) =>
        Promise.race([work, new Promise((done) => setTimeout(done, ms))]);
      await document.fonts.ready;
      const finite = document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined));
      await bounded(Promise.all(finite), 2_000);
      await bounded(
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
        1_000,
      );
    });
  }

  /**
   * The whole page at its own height. A screenshot past the viewport would paint the sticky
   * header and composer where the scroll happened to be, on top of the content.
   */
  async function shoot(target: Page, file: string): Promise<void> {
    const viewport = target.viewport();
    const height = await target.evaluate(() => document.documentElement.scrollHeight);
    const grow = viewport !== null && height > viewport.height;
    if (grow) await target.setViewport({ ...viewport, height });
    try {
      await settle(target);
      await target.screenshot({ path: resolve(cache, file) });
    } finally {
      if (grow) await target.setViewport(viewport);
    }
  }

  async function screenshotUi(file: string, target: Page = page): Promise<void> {
    await settle(target);
    await shoot(target, file);
  }

  /**
   * Click like a person who scrolled the thing into the middle of the view first. The sticky
   * composer and live bar would otherwise sit on top of a control at the edge.
   */
  async function tap(selector: string, target: Page = page): Promise<void> {
    await target.$eval(selector, (element) => {
      element.scrollIntoView({ block: "center" });
    });
    await target.click(selector);
  }

  /** Presses Start recording and waits for the panel's answer: the live bar, or its own error.
   * An error fails here with the panel's words, not two minutes later when no model request
   * arrives. Enarro itself tries a start Chrome cancelled once more, so the proof presses once. */
  async function startRecording(): Promise<void> {
    await tap('[data-action="start-recording"]');
    const failure = ".start-panel .feedback.error, .chat .feedback.error:has(.error-details)";
    await page.waitForSelector(`.live-bar, ${failure}`, { timeout: WAIT_MS });
    const error = await page.$(failure);
    if (!error) return;
    const words = await error.evaluate((element) => element.textContent);
    assert.fail(`Start recording failed: ${words}`);
  }

  /** The newest control is on screen and nothing (the sticky composer) covers its middle. */
  async function assertInView(selector: string): Promise<void> {
    await page.waitForFunction(
      (selector) => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const box = element.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        if (y < 0 || y > innerHeight) return false;
        return element.contains(document.elementFromPoint(x, y));
      },
      { polling: 100, timeout: WAIT_MS },
      selector,
    );
  }

  async function setLanguage(language: Language): Promise<void> {
    await savePreferences(page, { language });
    await page.waitForFunction(
      (language) => document.documentElement.lang === language,
      { polling: 100 },
      language,
    );
  }

  /** Buttons are found by their visible words, the way a person finds them. */
  async function clickButton(label: string, target: Page = page): Promise<void> {
    await target.waitForFunction(
      (text) =>
        [...document.querySelectorAll("button")].some(
          (item) =>
            !item.disabled &&
            (item.textContent.trim() === text ||
              item.querySelector("strong")?.textContent === text),
        ),
      { polling: 100, timeout: WAIT_MS },
      label,
    );
    await target.evaluate((text) => {
      const button = [...document.querySelectorAll("button")].find(
        (item) =>
          !item.disabled &&
          (item.textContent.trim() === text || item.querySelector("strong")?.textContent === text),
      );
      if (!button) throw new Error(`Button "${text}" is missing or disabled.`);
      button.click();
    }, label);
  }

  async function waitForText(text: string, target: Page = page, timeout = WAIT_MS): Promise<void> {
    await target.waitForFunction(
      (text) => document.body.innerText.includes(text),
      { polling: 100, timeout },
      text,
    );
  }

  async function replaceText(selector: string, value: string, target: Page = page) {
    await target.$eval(selector, (field) => {
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement))
        throw new Error("The text field is missing");
      field.focus();
      field.select();
    });
    await target.keyboard.press("Backspace");
    await target.type(selector, value);
  }

  async function agentRun(target: Page = page): Promise<AgentRun | null> {
    const raw: unknown = await target.evaluate(() =>
      chrome.runtime.sendMessage({ target: "agent", type: "status" }),
    );
    return z.object({ ok: z.literal(true), data: RunSchema.nullable() }).parse(raw).data;
  }

  async function waitForRun(status: AgentRun["status"], timeout = 15_000): Promise<AgentRun> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const run = await agentRun();
      if (run?.status === status) return run;
      if (Date.now() > deadline)
        throw new Error(`The run did not reach ${status}: ${run?.status ?? "none"}`);
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  async function recordingRows() {
    const raw: unknown = await page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open("enarro-recordings");
          open.onerror = () => reject(new Error("Test database could not open"));
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("recordings", "readonly");
            const rows = tx.objectStore("recordings").getAll();
            tx.oncomplete = () => {
              resolve(rows.result);
              db.close();
            };
            tx.onabort = () => {
              db.close();
              reject(new Error("Test database read failed"));
            };
          };
        }),
    );
    return RecordingSchema.array().parse(raw);
  }

  /** One recording's logged steps, read straight from IndexedDB. */
  async function journalRows(recordingId: string) {
    const raw: unknown = await page.evaluate(
      (recordingId) =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open("enarro-recordings");
          open.onerror = () => reject(new Error("Test database could not open"));
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("journal", "readonly");
            const rows = tx.objectStore("journal").index("recordingId").getAll(recordingId);
            tx.oncomplete = () => {
              resolve(rows.result);
              db.close();
            };
            tx.onabort = () => {
              db.close();
              reject(new Error("Test journal read failed"));
            };
          };
        }),
      recordingId,
    );
    return JournalEntrySchema.array().parse(raw);
  }

  async function textDownload(targetPage: Page, action: "captions" | "guide" | "journal") {
    await targetPage.evaluate(() => {
      Reflect.set(window, "enarroTextExport", null);
      if (Reflect.get(window, "enarroTextDownloadInstalled")) return;
      Reflect.set(window, "enarroTextDownloadInstalled", true);
      const click: unknown = Reflect.get(HTMLAnchorElement.prototype, "click");
      if (typeof click !== "function") throw new Error("The browser download method is missing");
      HTMLAnchorElement.prototype.click = function () {
        if (!/\.(vtt|md|json)$/.test(this.download)) {
          Reflect.apply(click, this, []);
          return;
        }
        const name = this.download;
        void fetch(this.href)
          .then((response) => response.text())
          .then((text) => {
            Reflect.set(window, "enarroTextExport", { name, text });
          });
      };
    });
    await targetPage.$eval(".more-exports", (details) => details.setAttribute("open", ""));
    await targetPage.waitForSelector(`.more-exports [data-action="${action}"]:not(:disabled)`);
    await targetPage.click(`.more-exports [data-action="${action}"]`);
    await targetPage.waitForFunction(() => Reflect.get(window, "enarroTextExport") !== null);
    return z
      .object({ name: z.string(), text: z.string() })
      .parse(await targetPage.evaluate((): unknown => Reflect.get(window, "enarroTextExport")));
  }

  const visualChecks: {
    state: string;
    locale: string;
    width: number;
    theme: string;
    font: string;
    overflow: number;
    answerMs: number;
  }[] = [];
  /** Each state in three languages, light and dark (dark also reduces motion), at each width. */
  async function captureMatrix(state: string, widths: number[], targetPage = page): Promise<void> {
    const previousViewport = targetPage.viewport();
    for (const language of ["en", "pt-BR", "es"] as const) {
      await savePreferences(page, { language });
      await targetPage.bringToFront();
      await targetPage.waitForFunction(
        (language) => document.documentElement.lang === language,
        {},
        language,
      );
      for (const width of widths)
        for (const theme of ["light", "dark"]) {
          await targetPage.setViewport({ width, height: width >= 1000 ? 900 : 844 });
          await targetPage.emulateMediaFeatures([
            { name: "prefers-color-scheme", value: theme },
            {
              name: "prefers-reduced-motion",
              value: theme === "dark" ? "reduce" : "no-preference",
            },
          ]);
          await settle(targetPage);
          await targetPage.evaluate(() => {
            for (const video of document.querySelectorAll("video"))
              if (video.currentTime === 0 && Number.isFinite(video.duration) && video.duration > 0)
                video.currentTime = video.duration / 2;
          });
          await targetPage.waitForFunction(
            () =>
              [...document.querySelectorAll("video")].every(
                (video) => !video.seeking && (video.readyState >= 2 || video.error !== null),
              ),
            { timeout: WAIT_MS },
          );
          const measuredAt = Date.now();
          const metrics = await targetPage.evaluate(
            (font) => ({
              overflow: document.documentElement.scrollWidth - innerWidth,
              // The widest elements past the right edge name the cause of an overflow.
              wide: [...document.querySelectorAll("body *")]
                .filter((element) => element.getBoundingClientRect().right > innerWidth + 0.5)
                .slice(-4)
                .map(
                  (element) =>
                    `${element.tagName.toLowerCase()}.${[...element.classList].join(".")}:${Math.round(element.getBoundingClientRect().right)}`,
                ),
              font: getComputedStyle(document.body).fontFamily,
              bodySize: getComputedStyle(document.body).fontSize,
              fontLoaded: document.fonts.check(`16px "${font}"`),
              smallButtons: [...document.querySelectorAll<HTMLButtonElement>("button")]
                .filter((button) => {
                  if (!button.getClientRects().length) return false;
                  let min = 44;
                  if (matchMedia("(pointer: fine) and (not (any-pointer: coarse))").matches) {
                    if (button.closest(".panel-app .live-bar")) min = 24;
                    else if (button.closest(".panel-app .chat")) min = 32;
                  }
                  const { width, height } = button.getBoundingClientRect();
                  return width < min || height < min;
                })
                .map((button) => button.textContent.trim() || button.getAttribute("aria-label")),
              // A theme option is a touch target too, and its word stays on one line.
              smallOptions: [...document.querySelectorAll<HTMLElement>(".segmented label")]
                .filter(
                  (label) =>
                    label.getBoundingClientRect().height < 44 ||
                    label.getBoundingClientRect().width < 44,
                )
                .map((label) => label.textContent.trim()),
              brokenOptions: [...document.querySelectorAll<HTMLElement>(".segmented.stacked label")]
                .filter((label) => {
                  const words = document.createRange();
                  words.selectNodeContents(label.lastChild ?? label);
                  return words.getClientRects().length > 1;
                })
                .map((label) => label.textContent.trim()),
              pressScale: getComputedStyle(document.documentElement)
                .getPropertyValue("--press-scale")
                .trim(),
            }),
            FONT,
          );
          await shoot(targetPage, `${state}-${language}-${width}-${theme}.png`);
          assert(
            metrics.overflow <= 0,
            `${state}/${language}/${width}/${theme} has horizontal overflow: ${metrics.wide.join(", ")}`,
          );
          assert.equal(metrics.bodySize, "16px");
          assert.equal(metrics.fontLoaded, true);
          assert(metrics.font.includes(FONT));
          assert.deepEqual(
            metrics.smallButtons,
            [],
            `${state}/${language}/${width}/${theme} has buttons below their minimum size`,
          );
          assert.deepEqual(
            metrics.smallOptions,
            [],
            `${state}/${language}/${width}/${theme} has options under 44 px`,
          );
          assert.deepEqual(
            metrics.brokenOptions,
            [],
            `${state}/${language}/${width}/${theme} has an option word on two lines`,
          );
          if (theme === "dark") assert.equal(metrics.pressScale, "1");
          visualChecks.push({
            state,
            locale: language,
            width,
            theme,
            font: metrics.font,
            overflow: metrics.overflow,
            // How long the page took to answer: a slow answer points at a busy main thread.
            answerMs: Date.now() - measuredAt,
          });
        }
    }
    await savePreferences(page, { language: "en" });
    if (previousViewport) await targetPage.setViewport(previousViewport);
    await targetPage.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ]);
    await page.bringToFront();
    await page.waitForFunction(() => document.documentElement.lang === "en");
    await targetPage.bringToFront();
    report.visualChecks = visualChecks;
  }

  await screenshotUi("library-desktop.png");
  await captureMatrix("library-empty", [390, 1440]);
  await page.setViewport({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelectorAll(".app").length === 1);
  await screenshotUi("library-phone.png");
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-reduced-motion", value: "reduce" },
  ]);
  await screenshotUi("library-dark-reduced.png");
  await page.goto(extensionUrl("library.html#settings/language"));
  await page.select(".language-control select", "pt-BR");
  await page.waitForFunction(() => document.documentElement.lang === "pt-BR");
  await screenshotUi("library-portuguese.png");
  await page.select(".language-control select", "en");
  await page.emulateMediaFeatures([
    { name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-motion", value: "no-preference" },
  ]);
  await page.setViewport({ width: 1440, height: 900 });

  await page.waitForFunction(() => document.documentElement.lang === "en");
  await page.waitForSelector(".language-control select:not(:disabled)");
  await page.type("#format-locale", "en-GB");
  await page.select("#time-zone", "UTC");
  assert(
    (await page.$eval(".regional-settings output", (output) => output.textContent)).includes(
      "(UTC)",
    ),
  );
  await page.select("#time-zone", "America/Sao_Paulo");
  await clickButton(en.saveSettings);
  await page.waitForFunction(
    (saved) =>
      [...document.querySelectorAll('[role="status"]')].some((element) =>
        element.textContent.includes(saved),
      ),
    {},
    en.settingsSaved,
  );

  const otherPage = watchErrors(await browser.newPage());
  await otherPage.goto(extensionUrl("library.html#settings/language"), { waitUntil: "load" });
  report.regionalPhase = "second-page-initial-settings";
  // Poll data rather than animation frames: Chrome can suspend frames in a background tab.
  await otherPage.waitForFunction(
    () =>
      document.documentElement.lang === "en" &&
      document.querySelector<HTMLInputElement>("#format-locale")?.value === "en-GB" &&
      document.querySelector<HTMLSelectElement>("#time-zone")?.value === "America/Sao_Paulo",
    { polling: 100 },
  );
  await page.bringToFront();
  await page.select(".language-control select", "es");
  report.regionalPhase = "second-page-spanish";
  await otherPage.waitForFunction(() => document.documentElement.lang === "es", { polling: 100 });
  await page.waitForSelector(".language-control select:not(:disabled)");
  await page.select(".language-control select", "en");
  report.regionalPhase = "second-page-english";
  await otherPage.waitForFunction(() => document.documentElement.lang === "en", { polling: 100 });
  await page.bringToFront();
  report.regionalPhase = "settings-reload";
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(
    () =>
      document.documentElement.lang === "en" &&
      document.querySelector<HTMLInputElement>("#format-locale")?.value === "en-GB" &&
      document.querySelector<HTMLSelectElement>("#time-zone")?.value === "America/Sao_Paulo",
  );
  report.regionalPreferences = {
    persistedAfterReload: true,
    synchronizedAcrossPages: true,
    formatLocale: "en-GB",
    timeZone: "America/Sao_Paulo",
  };
  await screenshotUi("regional-settings.png");
  await captureMatrix("settings-local", [390, 1440]);
  await otherPage.close();
  await page.bringToFront();

  // ---------- Theme ----------
  // The choice is remembered, painted before the first frame, shared by every extension page,
  // and System follows the device live. The device stays light, so a dark panel is the choice.
  report.themePhase = "appearance";
  const toRgb = (hex: string) =>
    `rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;
  async function themeState(target: Page = page) {
    await target.waitForSelector('input[name="enarro-theme"]');
    return target.evaluate((key) => {
      const shown = (selector: string) =>
        (document.querySelector(selector)?.getClientRects().length ?? 0) > 0;
      return {
        attribute: document.documentElement.getAttribute("data-theme"),
        stored: localStorage.getItem(key),
        ground: getComputedStyle(document.documentElement).backgroundColor,
        lightMark: shown(".wordmark img.theme-light-only"),
        darkMark: shown(".wordmark img.theme-dark-only"),
        checked:
          document.querySelector<HTMLInputElement>('input[name="enarro-theme"]:checked')?.value ??
          null,
      };
    }, THEME.key);
  }
  async function chooseTheme(mode: "light" | "dark" | "system"): Promise<void> {
    await tap(`label:has(input[name="enarro-theme"][value="${mode}"])`);
  }
  async function waitForTheme(attribute: "light" | "dark", target: Page = page): Promise<void> {
    await target.waitForFunction(
      (attribute) => document.documentElement.getAttribute("data-theme") === attribute,
      { polling: 100, timeout: WAIT_MS },
      attribute,
    );
  }
  const themeIs = (mode: "light" | "dark" | "system", shown: "light" | "dark") => ({
    attribute: shown,
    stored: mode,
    ground: toRgb(THEME.themeColor[shown]),
    lightMark: shown === "light",
    darkMark: shown === "dark",
    checked: mode,
  });

  await page.setViewport({ width: 390, height: 844 });
  await page.goto(extensionUrl("sidepanel.html#settings/appearance"), { waitUntil: "load" });
  await page.waitForSelector('input[name="enarro-theme"]');
  assert.deepEqual(await themeState(), { ...themeIs("system", "light"), stored: null });

  await chooseTheme("dark");
  await waitForTheme("dark");
  assert.deepEqual(await themeState(), themeIs("dark", "dark"));
  await screenshotUi("theme-dark-chosen-device-light.png");

  // Reload: the script file sets the theme before the first paint, so the page never shows light.
  const recorder = await page.evaluateOnNewDocument(() => {
    const marks = { themeAt: -1, paintAt: -1 };
    Reflect.set(window, "enarroThemeMarks", marks);
    new MutationObserver(() => {
      if (marks.themeAt < 0) marks.themeAt = performance.now();
    }).observe(document, { attributes: true, attributeFilter: ["data-theme"], subtree: true });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        if (entry.name === "first-paint") marks.paintAt = entry.startTime;
    }).observe({ type: "paint", buffered: true });
  });
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(
    () => {
      const marks: unknown = Reflect.get(window, "enarroThemeMarks");
      return typeof marks === "object" && marks !== null && Reflect.get(marks, "paintAt") !== -1;
    },
    { timeout: WAIT_MS },
  );
  const marks = z
    .object({ themeAt: z.number(), paintAt: z.number() })
    .parse(await page.evaluate((): unknown => Reflect.get(window, "enarroThemeMarks")));
  await page.removeScriptToEvaluateOnNewDocument(recorder.identifier);
  assert(
    marks.themeAt >= 0 && marks.themeAt < marks.paintAt,
    `The theme must be set before the first paint: ${JSON.stringify(marks)}`,
  );
  assert.deepEqual(await themeState(), themeIs("dark", "dark"));
  await screenshotUi("theme-dark-after-reload.png");
  report.themePrePaint = marks;

  // Another extension page opened later is dark too, and the panel and page agree.
  const themedPage = watchErrors(await browser.newPage());
  await themedPage.goto(extensionUrl("library.html#settings/appearance"), { waitUntil: "load" });
  assert.deepEqual(await themeState(themedPage), themeIs("dark", "dark"));
  await themedPage.close();
  await page.bringToFront();

  // Light stays light on a dark device, and the keyboard changes the choice.
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
  await chooseTheme("light");
  await waitForTheme("light");
  assert.deepEqual(await themeState(), themeIs("light", "light"));
  await page.focus('input[name="enarro-theme"][value="light"]');
  await page.keyboard.press("ArrowRight");
  await waitForTheme("dark");
  assert.deepEqual(await themeState(), themeIs("dark", "dark"));
  assert.equal(
    await page.$eval(
      'label:has(input[name="enarro-theme"]:focus-visible)',
      (label) => getComputedStyle(label).outlineStyle,
    ),
    "solid",
    "The focused theme option needs a visible ring.",
  );

  // System follows the device while the page is open.
  await chooseTheme("system");
  assert.deepEqual(await themeState(), themeIs("system", "dark"));
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  await waitForTheme("light");
  assert.deepEqual(await themeState(), themeIs("system", "light"));
  report.themeChecks = {
    storedChoiceSurvivesReload: true,
    paintedBeforeFirstPaint: true,
    sharedByExtensionPages: true,
    followsDeviceLive: true,
    markFollowsTheme: true,
    keyboardChanges: true,
  };
  await captureMatrix("settings-appearance", [320, 390]);
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluate("chrome.sidePanel.setOptions({ enabled: true })");

  // ---------- Recording without AI ----------
  report.manualPhase = "panel-record";
  await page.goto(extensionUrl("sidepanel.html#record"));
  await page.waitForSelector(".source-options .source-option:not(:disabled)");
  await captureMatrix("panel-record", [320, 390, 700]);
  /** A 320 px panel at 200% zoom leaves 160 CSS px. Nothing may need sideways scrolling. */
  async function assertReflow(file: string): Promise<void> {
    await page.setViewport({ width: 160, height: 422 });
    const zoom = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      wide: [...document.querySelectorAll("body *")]
        .filter((element) => element.getBoundingClientRect().right > innerWidth + 0.5)
        .map((element) => `${element.tagName.toLowerCase()}.${[...element.classList].join(".")}`),
    }));
    await screenshotUi(file);
    assert.equal(
      zoom.overflow,
      0,
      `The panel must reflow at the effective width of 320 px at 200% zoom: ${zoom.wide.join(", ")}`,
    );
    await page.setViewport({ width: 1440, height: 900 });
  }
  await assertReflow("panel-200-percent-reflow.png");
  await clickButton(en.recordTab);
  await page.waitForFunction(
    () =>
      !!document.querySelector(".live-bar .state.recording") ||
      !!document.querySelector('[role="alert"]'),
    { timeout: WAIT_MS },
  );
  const failure = await page.$eval(
    "body",
    (body) => body.querySelector('[role="alert"]')?.textContent ?? "",
  );
  if (failure) throw new Error(`Tab capture did not start: ${failure}`);

  report.manualPhase = "developer-test-steps";
  await page.goto(extensionUrl("library.html#settings/developer"));
  await clickButton(en.runTest);
  // Stop would cancel a walkthrough that is still running, so wait for its own finish message.
  await page.waitForFunction(
    (done) =>
      [...document.querySelectorAll('[role="status"]')].some((element) =>
        element.textContent.includes(done),
      ),
    { timeout: WAIT_MS },
    en.testDone,
  );
  await page.waitForSelector('.live-bar [data-action="stop-run"]:not(:disabled)', {
    timeout: WAIT_MS,
  });
  await page.goto(extensionUrl("sidepanel.html"));
  await page.waitForSelector('.live-bar [data-action="stop-run"]:not(:disabled)');
  // A delayed or failed optional MCP read must not hide the live bar or its Stop.
  report.manualPhase = "optional-mcp-read";
  const degraded = watchErrors(await browser.newPage());
  await degraded.evaluateOnNewDocument(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    Object.defineProperty(chrome.runtime, "sendMessage", {
      configurable: true,
      value: (message: unknown) => {
        if (
          message &&
          typeof message === "object" &&
          "target" in message &&
          message.target === "mcp" &&
          "type" in message &&
          message.type === "status"
        ) {
          if (sessionStorage.getItem("enarro-proof-mcp-read") === "failed")
            return Promise.resolve({ ok: false, error: "mcp-storage-unavailable" });
          return new Promise((resolve) => {
            Reflect.set(window, "enarroRejectMcpRead", () => {
              sessionStorage.setItem("enarro-proof-mcp-read", "failed");
              resolve({ ok: false, error: "mcp-storage-unavailable" });
            });
          });
        }
        return send(message);
      },
    });
  });
  await degraded.goto(extensionUrl("sidepanel.html"));
  await degraded.waitForSelector('.live-bar [data-action="stop-run"]:not(:disabled)', {
    timeout: WAIT_MS,
  });
  await degraded.evaluate("enarroRejectMcpRead()");
  await degraded.reload({ waitUntil: "load" });
  await degraded.waitForSelector('.live-bar [data-action="stop-run"]:not(:disabled)');
  assert.equal(
    await degraded.$(".app-alerts .feedback.error"),
    null,
    "An optional MCP read must not show as a failed recordings read",
  );
  await captureMatrix("mcp-read-error-recording", [320, 390, 700], degraded);
  await degraded.click('.live-bar [data-action="stop-run"]');
  await degraded.waitForSelector(".recording-result .state.complete", { timeout: WAIT_MS });
  report.optionalMcpRead = {
    pendingReadDidNotBlockStop: true,
    failedReadKeptLiveBar: true,
    stopFromAnotherPanelSavedRecording: true,
  };
  await degraded.close();
  await page.bringToFront();
  await page.waitForSelector(".recording-result .state.complete", { timeout: WAIT_MS });
  await screenshotUi("recording-complete.png");

  await tap('.recording-result [data-action="preview"]');
  await page.waitForFunction(
    () => {
      const video = document.querySelector<HTMLVideoElement>(".recording-result video[controls]");
      return !!video && video.readyState >= 1 && video.videoWidth > 0;
    },
    { timeout: WAIT_MS },
  );
  const rawMedia: unknown = await page.$eval(".recording-result video[controls]", async (video) => {
    if (!(video instanceof HTMLVideoElement)) throw new Error("The preview is missing");
    const response = await fetch(video.currentSrc || video.src);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return {
      base64: btoa(binary),
      width: video.videoWidth,
      height: video.videoHeight,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      mimeType: response.headers.get("content-type"),
    };
  });
  const media = z
    .object({
      base64: z.string(),
      width: z.number(),
      height: z.number(),
      duration: z.number().nullable(),
      mimeType: z.string().nullable(),
    })
    .parse(rawMedia);
  const suffix = media.mimeType?.startsWith("video/mp4") ? "mp4" : "webm";
  await writeFile(resolve(cache, `browser-proof.${suffix}`), Buffer.from(media.base64, "base64"));
  // The tab the extension recorded, as Chrome sizes it (the window minus its own toolbar).
  const recordedTab = z.object({ width: z.number(), height: z.number() }).parse(
    await page.evaluate(async () => {
      const saved: unknown = (await chrome.storage.session.get("target")).target;
      if (typeof saved !== "object" || saved === null || !("id" in saved))
        throw new Error("The recorded tab is missing");
      const tab = await chrome.tabs.get(Number(saved.id));
      return { width: tab.width, height: tab.height };
    }),
  );
  // The shape alone cannot see bars: a tab that got shorter after the size was read (Chrome's
  // debugging bar) is letterboxed inside a frame of the right shape. The fixture's page is light,
  // so the top and bottom rows of a decoded frame must be light too, not black.
  const edges = z.object({ top: z.number(), bottom: z.number() }).parse(
    await page.$eval(".recording-result video[controls]", async (video) => {
      if (!(video instanceof HTMLVideoElement)) throw new Error("The preview is missing");
      video.currentTime = video.duration / 2;
      await new Promise((done) => video.addEventListener("seeked", done, { once: true }));
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("No canvas to read the frame");
      context.drawImage(video, 0, 0);
      const row = (y: number) => {
        const pixels = context.getImageData(0, y, canvas.width, 1).data;
        let sum = 0;
        for (let i = 0; i < pixels.length; i += 4)
          sum +=
            0.2126 * (pixels[i] ?? 0) +
            0.7152 * (pixels[i + 1] ?? 0) +
            0.0722 * (pixels[i + 2] ?? 0);
        return sum / (pixels.length / 4);
      };
      return { top: row(2), bottom: row(canvas.height - 3) };
    }),
  );

  // Read the stored rows straight from IndexedDB, the way a later session would find them.
  const rawStored: unknown = await page.evaluate(
    () =>
      new Promise((done, fail) => {
        const open = indexedDB.open("enarro-recordings");
        open.onerror = () => {
          fail(new Error("storage-unavailable"));
        };
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(["recordings", "journal"], "readonly");
          const recordings = tx.objectStore("recordings").getAll();
          const journal = tx.objectStore("journal").getAll();
          tx.oncomplete = () => {
            done({
              recordings: recordings.result,
              journal: journal.result,
              raw: JSON.stringify([recordings.result, journal.result]),
            });
            db.close();
          };
          tx.onerror = () => {
            fail(new Error("storage-request-failed"));
          };
        };
      }),
  );
  const stored = StoredSchema.parse(rawStored);
  const saved = stored.recordings[0];
  const steps = [...stored.journal]
    .sort((a, b) => a.atMs - b.atMs)
    .map((entry) => `${entry.kind}:${entry.outcome}`);
  const checks = {
    oneRecording: stored.recordings.length === 1,
    complete: saved?.status === "complete" && saved.bytes > 0,
    avc: saved?.mimeType.startsWith("video/mp4") ?? false,
    // Chrome's default is a fixed 800×600 frame with the tab letterboxed inside it.
    tabShape: Math.abs(media.width / media.height - recordedTab.width / recordedTab.height) < 0.01,
    noBars: edges.top > 128 && edges.bottom > 128,
    elevenSteps: stored.journal.length === 11,
    allSucceeded: stored.journal.every((entry) => entry.outcome === "ok"),
    threeNavigations: stored.journal.filter((entry) => entry.kind === "navigate").length === 3,
    credentialStepRecorded: stored.journal.some((entry) => entry.kind === "credential"),
    noSecretStored: !stored.raw.includes("not-a-real-password"),
    noUiErrors: errors.length === 0,
  };
  Object.assign(report, {
    media: {
      width: media.width,
      height: media.height,
      recordedTab,
      edgeBrightness: edges,
      duration: media.duration,
      mimeType: media.mimeType,
    },
    recording: saved && {
      status: saved.status,
      bytes: saved.bytes,
      chunks: saved.chunks,
      durationMs: saved.durationMs,
    },
    steps,
    checks,
    notAutomated: [
      "monitor capture (needs a real source picker and OS screen permission)",
      "address-bar and popup capture",
      "Chrome's debugging notice in a window recording",
      "service worker restart while the agent drives the page (only waiting runs are checked)",
      "low disk",
    ],
  });
  await page.$eval(".recording-result video[controls]", (video) => {
    if (!(video instanceof HTMLVideoElement)) throw new Error("The preview is missing");
    video.currentTime = Math.max(0.01, video.duration / 2);
  });
  await page.waitForFunction(
    () => {
      const video = document.querySelector<HTMLVideoElement>(".recording-result video[controls]");
      return !!video && !video.seeking && video.readyState >= 2;
    },
    { timeout: WAIT_MS },
  );
  await screenshotUi("inline-preview.png");
  report.inlinePreview = await page.$eval(
    ".recording-result video[controls]",
    (video) => !!video.closest(".recording-row"),
  );

  const tabCaptureBytes = await page.$eval(".recording-result video[controls]", async (video) => {
    if (!(video instanceof HTMLVideoElement)) throw new Error("The preview is missing");
    const blob = await fetch(video.currentSrc || video.src).then((response) => response.blob());
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("The preview has no video data"));
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
    return data.split(",")[1] ?? "";
  });
  const nativeTabMedia = await measureVideo(Buffer.from(tabCaptureBytes, "base64"));
  report.nativeTabMedia = nativeTabMedia;
  assert(saved);
  assert.equal(
    saved.language,
    "en",
    "Manual tab capture must save the background-resolved language",
  );
  await setLanguage("es");
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".recording-row .state.complete");
  const frozenCaptions = await textDownload(page, "captions");
  const frozenGuide = await textDownload(page, "guide");
  const rawJournal: unknown = JSON.parse((await textDownload(page, "journal")).text);
  assert(frozenCaptions.text.includes(en.agentFillPassword));
  assert(!frozenCaptions.text.includes(es.agentFillPassword));
  assert(frozenGuide.text.includes(`${en.exportRecording}: ${en.complete}`));
  assert(frozenGuide.text.includes(`## ${en.exportObserved}`));
  assert(frozenGuide.text.includes("Send the test note"));
  assert.deepEqual(
    z.object({ entries: JournalEntrySchema.array() }).parse(rawJournal).entries,
    [...stored.journal].sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id)),
  );
  await writeFile(resolve(cache, "frozen-manual-captions.vtt"), frozenCaptions.text);
  await writeFile(resolve(cache, "frozen-manual-guide.md"), frozenGuide.text);
  report.recordingLanguage = {
    manualTab: "en",
    interfaceAtExport: "es",
    survivedReload: true,
    captionsAndGuideUseRecordingLanguage: true,
    rawJournalUnchanged: true,
  };
  await setLanguage("en");

  // ---------- Screen recording page ----------
  report.manualPhase = "display-picker-retry";
  const openCapturePage = async (): Promise<Page> => {
    await page.goto(extensionUrl("sidepanel.html#record"));
    await clickButton(en.recordScreen);
    const target = await browser.waitForTarget((item) =>
      item.url().startsWith(extensionUrl("capture.html?recording=")),
    );
    const opened = await target.page();
    if (!opened) throw new Error("The screen recording page did not open.");
    watchErrors(opened);
    await opened.waitForSelector('.display-status [data-action="start"]');
    return opened;
  };
  const cancellationPage = await openCapturePage();
  await cancellationPage.evaluate(() => {
    let attempts = 0;
    Object.defineProperty(window, "enarroCaptureAttempts", { get: () => attempts });
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable: true,
      value: () => {
        attempts += 1;
        return Promise.reject(
          new DOMException("Test source selection canceled", "NotAllowedError"),
        );
      },
    });
  });
  await cancellationPage.bringToFront();
  await cancellationPage.click('.display-status [data-action="start"]');
  await cancellationPage.waitForSelector('[role="alert"]');
  // The control that failed stays right under its error, so it is the retry.
  await cancellationPage.waitForSelector('.display-status [data-action="start"]:not(:disabled)');
  await cancellationPage.click('.display-status [data-action="start"]');
  await cancellationPage.waitForFunction(() => Reflect.get(window, "enarroCaptureAttempts") === 2);
  report.sourcePickerRetry = { mockCanceledRequests: 2, nativeScreenCapture: false };
  await cancellationPage.screenshot({ path: resolve(cache, "capture-retry.png"), fullPage: true });
  await captureMatrix("capture-retry", [390, 1440], cancellationPage);

  function installSyntheticDisplay(): void {
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable: true,
      value: () => {
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 360;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Missing canvas context");
        let frame = 0;
        setInterval(() => {
          context.fillStyle = "#f7f8fa";
          context.fillRect(0, 0, 640, 360);
          context.fillStyle = "#242831";
          context.font = "24px sans-serif";
          context.fillText(`Synthetic recorder test ${frame++}`, 24, 80);
        }, 50);
        return Promise.resolve(canvas.captureStream(30));
      },
    });
  }
  function holdDisplayPicker(): void {
    const source = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable: true,
      value: () => {
        Reflect.set(window, "enarroPickerCalled", true);
        return new Promise<MediaStream>((resolve) => {
          Reflect.set(window, "enarroResolveLanguagePicker", () => {
            void source().then(resolve);
          });
        });
      },
    });
  }
  // A canvas source tests recorder ownership and page routing, not native screen permissions.
  report.manualPhase = "display-language-and-cross-page-stop";
  await cancellationPage.evaluate(installSyntheticDisplay);
  await cancellationPage.evaluate(holdDisplayPicker);
  await cancellationPage.click('.display-status [data-action="start"]');
  assert.equal(
    await cancellationPage.evaluate((): unknown => Reflect.get(window, "enarroPickerCalled")),
    true,
  );
  await setLanguage("es");
  await cancellationPage.waitForFunction(() => document.documentElement.lang === "es");
  await cancellationPage.evaluate("enarroResolveLanguagePicker()");
  await cancellationPage.waitForSelector('.display-status [data-action="stop"]');
  await setLanguage("en");
  await cancellationPage.waitForFunction(
    (heading) => document.querySelector("h1")?.textContent === heading,
    {},
    en.screenRecording,
  );
  await captureMatrix("capture-running", [390, 1440], cancellationPage);
  await extension.triggerAction(cancellationPage);
  await cancellationPage.click('.display-status button[data-action="panel"]');
  await cancellationPage.waitForFunction(
    () => !document.querySelector('.display-status button[data-action="panel"]:disabled'),
    { polling: 100, timeout: WAIT_MS },
  );
  const panelFailure = await cancellationPage.$('[role="alert"]');
  if (panelFailure) throw new Error("Back to Enarro failed in the test browser.");
  await page.bringToFront();
  await page.waitForSelector(".live-bar .state.recording");
  await page.click('.live-bar [data-action="stop-run"]');
  // The panel opens the finished video by itself. Wait for that before going anywhere else.
  await page.waitForSelector(".recording-result .state.complete");
  await cancellationPage.waitForFunction(
    () =>
      !document.querySelector('.display-status [data-action="stop"]') &&
      !!document.querySelector(".display-status .actions"),
    { polling: 100, timeout: WAIT_MS },
  );
  report.drawerCaptureControls = {
    returnToPanel: true,
    stopFromAnotherPage: true,
    result: await cancellationPage.$eval(".display-status", (element) => element.textContent),
    source: "synthetic canvas, not native screen capture",
  };
  await captureMatrix("capture-result", [390, 1440], cancellationPage);
  const manualDisplayId = z
    .uuid()
    .parse(new URL(cancellationPage.url()).searchParams.get("recording"));
  await cancellationPage.close();

  // Hold the native encoder's last stop event, not the UI or its recording status.
  function delayEncoderStop(): void {
    const stop: unknown = Reflect.get(MediaRecorder.prototype, "stop");
    if (typeof stop !== "function") throw new Error("The native recorder stop method is missing");
    MediaRecorder.prototype.stop = function () {
      Reflect.set(window, "enarroFinishEncoderStop", () => {
        Reflect.apply(stop, this, []);
      });
    };
    window.setTimeout = new Proxy(window.setTimeout.bind(window), {
      apply(timer, receiver, args: unknown[]) {
        if (args[1] === 5000) args[1] = 120_000;
        const id: unknown = Reflect.apply(timer, receiver, args);
        if (typeof id !== "number") throw new Error("The capture timer did not return an ID");
        return id;
      },
    });
  }
  report.manualPhase = "display-keyboard";
  const keyboardCapture = await openCapturePage();
  await keyboardCapture.evaluate(installSyntheticDisplay);
  await keyboardCapture.evaluate(delayEncoderStop);
  await keyboardCapture.bringToFront();
  await keyboardCapture.$eval('.display-status [data-action="start"]', (button) => {
    if (button instanceof HTMLElement) button.focus();
  });
  await keyboardCapture.keyboard.press("Enter");
  await keyboardCapture.waitForFunction(
    (heading) => document.querySelector("h1")?.textContent === heading,
    {},
    en.screenRecording,
  );
  await keyboardCapture.evaluate(() => {
    const live = document.querySelector(".sr-only[role='status']");
    if (!live) throw new Error("The capture announcement is missing");
    Reflect.set(window, "enarroCaptureLiveNode", live);
    const changes: string[] = [];
    Reflect.set(window, "enarroCaptureAnnouncements", changes);
    new MutationObserver(() => changes.push(live.textContent)).observe(live, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  await keyboardCapture.$eval('.display-status [data-action="stop"]', (button) => {
    if (button instanceof HTMLElement) button.focus();
  });
  await keyboardCapture.keyboard.press("Enter");
  await keyboardCapture.waitForFunction(
    (heading) => document.querySelector("h1")?.textContent === heading,
    {},
    en.savingRecording,
  );
  assert.equal(
    await keyboardCapture.$eval(".sr-only[role='status']", (node) => node.textContent),
    en.savingRecording,
  );
  await captureMatrix("capture-saving", [390, 1440], keyboardCapture);
  await keyboardCapture.evaluate("enarroFinishEncoderStop()");
  await keyboardCapture.waitForFunction(
    (heading) => document.querySelector("h1")?.textContent === heading,
    {},
    en.recordingSaved,
  );
  await keyboardCapture.waitForFunction(() => document.activeElement?.tagName === "H1");
  const captureAnnouncements = await keyboardCapture.evaluate(() => {
    const changes: unknown = Reflect.get(window, "enarroCaptureAnnouncements");
    return {
      stableRegion:
        Reflect.get(window, "enarroCaptureLiveNode") ===
        document.querySelector(".sr-only[role='status']"),
      final: document.querySelector(".sr-only[role='status']")?.textContent,
      changes,
    };
  });
  assert.equal(captureAnnouncements.stableRegion, true);
  assert.equal(captureAnnouncements.final, en.recordingSaved);
  assert(
    z
      .string()
      .array()
      .parse(captureAnnouncements.changes)
      .every((text) => !/\d/.test(text)),
    "Chunk sizes must not be announced",
  );
  await captureMatrix("capture-keyboard-result", [390, 1440], keyboardCapture);
  report.captureKeyboard = {
    realRecorderWithSyntheticSource: true,
    keyboardStartAndStop: true,
    removedControlFocusedHeading: true,
    persistentSavingAndCompletionAnnouncement: true,
    byteUpdatesNotAnnounced: true,
  };
  await keyboardCapture.close();

  const isExtensionWorker = (target: Target) =>
    target.type() === TargetType.SERVICE_WORKER && target.url().startsWith(extensionUrl(""));
  async function workerOf(target: Target): Promise<WebWorker> {
    const found = await target.worker();
    if (!found) throw new Error("The extension service worker is missing.");
    return found;
  }
  let workerTarget = await browser.waitForTarget(isExtensionWorker);
  let worker = await workerOf(workerTarget);

  await page.reload({ waitUntil: "load" });

  // ---------- Own-provider chat with fake model streams ----------
  // Headless Chrome cannot answer the native optional-host prompt. Mock that boundary only.
  // Real scripting still uses the toolbar's activeTab grant on the local fixture.
  const allowedHostGrants = [
    "https://api.openai.com/*",
    "http://localhost/*",
    "http://127.0.0.1/*",
  ];
  /** Fake provider HTTP in the worker. A restarted worker needs it again. */
  async function installNetwork(): Promise<void> {
    await worker.evaluate((grants) => {
      chrome.permissions.contains = ({ origins = [] }) =>
        Promise.resolve(origins.every((origin) => grants.includes(origin)));
      // Record why capture or an internal request failed. The product reports only a code.
      const diagnostics: string[] = [];
      Reflect.set(globalThis, "enarroDiagnostics", () => diagnostics);
      const streamId: unknown = Reflect.get(chrome.tabCapture, "getMediaStreamId");
      if (typeof streamId === "function")
        Reflect.set(chrome.tabCapture, "getMediaStreamId", (options: unknown) =>
          Promise.resolve(Reflect.apply(streamId, chrome.tabCapture, [options])).catch(
            (error: unknown) => {
              diagnostics.push(`tabCapture.getMediaStreamId: ${String(error)}`);
              throw error;
            },
          ),
        );
      const send: unknown = Reflect.get(chrome.runtime, "sendMessage");
      if (typeof send === "function")
        Reflect.set(chrome.runtime, "sendMessage", (message: unknown) =>
          Promise.resolve(Reflect.apply(send, chrome.runtime, [message])).then(
            (response: unknown) => {
              if (
                response &&
                typeof response === "object" &&
                "ok" in response &&
                response.ok === false
              )
                diagnostics.push(
                  `${JSON.stringify(message).slice(0, 80)} -> ${JSON.stringify(response)}`,
                );
              return response;
            },
            (error: unknown) => {
              if (JSON.stringify(message).includes('"target":"ui"')) throw error;
              diagnostics.push(`${JSON.stringify(message).slice(0, 80)} threw ${String(error)}`);
              throw error;
            },
          ),
        );
      const requests: { url: string; method: string; body?: string }[] = [];
      let count = 0;
      let blockedCount = 0;
      const blockedUrls: string[] = [];
      Reflect.set(globalThis, "enarroBlockedUrls", () => blockedUrls);
      Object.defineProperty(globalThis, "enarroModelRequestCount", { get: () => count });
      let requestReady: (() => void) | undefined;
      let reply: ((body: string, contentType: string, status: number) => void) | undefined;
      // A slow click: hold the agent's next mouse event so the panel's live line can be read. It
      // lets go by itself well before the driver's 5-second limit on one browser command.
      let holdNextClick = false;
      let heldClick: (() => void) | undefined;
      Reflect.set(globalThis, "enarroHoldNextClick", () => {
        holdNextClick = true;
      });
      Reflect.set(globalThis, "enarroReleaseClick", () => {
        heldClick?.();
      });
      const sendCommand: unknown = Reflect.get(chrome.debugger, "sendCommand");
      if (typeof sendCommand === "function")
        Reflect.set(chrome.debugger, "sendCommand", (...args: unknown[]): unknown => {
          const send = (): unknown => Reflect.apply(sendCommand, chrome.debugger, args);
          if (!holdNextClick || args[1] !== "Input.dispatchMouseEvent") return send();
          holdNextClick = false;
          return new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000);
            heldClick = () => {
              clearTimeout(timer);
              resolve();
            };
          }).then(() => {
            heldClick = undefined;
            return send();
          });
        });
      Reflect.set(globalThis, "enarroNetworkStats", () => ({
        providerRequests: count,
        blockedRequests: blockedCount,
        queuedRequests: requests.length,
        replyPending: reply !== undefined,
      }));
      Reflect.set(globalThis, "enarroNextRequest", async () => {
        if (!requests.length)
          await new Promise<void>((resolve) => {
            requestReady = resolve;
          });
        requestReady = undefined;
        return requests.shift();
      });
      Reflect.set(globalThis, "enarroReply", (body: string, contentType: string, status = 200) => {
        if (!reply) throw new Error("No pending fake HTTP request");
        reply(body, contentType, status);
        reply = undefined;
      });
      const packagedFetch = globalThis.fetch.bind(globalThis);
      Reflect.set(globalThis, "fetch", (url: unknown, init?: RequestInit) => {
        // The extension's own files, such as a notification's icon, never leave the browser, and
        // its question to the local bridge before it connects never leaves this computer.
        if (
          (typeof url === "string" || url instanceof URL) &&
          (String(url).startsWith(chrome.runtime.getURL("")) ||
            /^http:\/\/127\.0\.0\.1:\d+\/health$/.test(String(url)))
        )
          return packagedFetch(url, init);
        const method = init?.method ?? "GET";
        const provider = url === "https://api.openai.com/v1/chat/completions" && method === "POST";
        if (!provider || typeof init?.body !== "string") {
          blockedCount += 1;
          blockedUrls.push(`${method} ${String(url).split("?")[0] ?? ""}`);
          return Promise.reject(new Error("External requests are blocked in the browser test"));
        }
        if (reply)
          return Promise.reject(new Error("Concurrent fake HTTP requests are not allowed"));
        count += 1;
        const { body } = init;
        return new Promise<Response>((resolve) => {
          reply = (response, contentType, status) =>
            resolve(new Response(response, { status, headers: { "Content-Type": contentType } }));
          requests.push({ url, method, body });
          requestReady?.();
        });
      });
    }, allowedHostGrants);
  }
  await installNetwork();
  const modelRequests: string[] = [];
  async function nextRequest() {
    const raw: unknown = await worker.evaluate("enarroNextRequest()");
    return HttpRequestSchema.parse(raw);
  }
  async function httpReply(
    body: string,
    contentType = "text/event-stream",
    status = 200,
  ): Promise<void> {
    await worker.evaluate(
      `enarroReply(${JSON.stringify(body)}, ${JSON.stringify(contentType)}, ${status})`,
    );
  }
  async function modelRequestCount(): Promise<number> {
    return z
      .number()
      .parse(
        await worker.evaluate((): unknown => Reflect.get(globalThis, "enarroModelRequestCount")),
      );
  }
  async function nextModelRequest(): Promise<string> {
    const request = await nextRequest();
    assert.equal(request.url, "https://api.openai.com/v1/chat/completions");
    assert.equal(request.method, "POST");
    const body = z.string().parse(request.body);
    modelRequests.push(body);
    return body;
  }
  function stream(chunks: unknown[]): string {
    return chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("");
  }
  const usage = { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } };
  async function modelReply(name: string, args: unknown): Promise<void> {
    await httpReply(
      stream([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: crypto.randomUUID(),
                    function: { name, arguments: JSON.stringify(args) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
        usage,
      ]),
    );
  }
  /** A plain answer with no tool call: the agent asks the person something. */
  async function modelText(text: string): Promise<void> {
    await httpReply(
      stream([
        { choices: [{ delta: { role: "assistant", content: text }, finish_reason: "stop" }] },
        usage,
      ]),
    );
  }
  function lastPage(body: string) {
    const raw: unknown = JSON.parse(body);
    const wire = z
      .object({
        messages: z.array(
          z.object({ role: z.string(), content: z.string().nullable().optional() }),
        ),
      })
      .parse(raw);
    for (const message of [...wire.messages].reverse()) {
      if (!message.content || !["user", "tool"].includes(message.role)) continue;
      try {
        const value: unknown = JSON.parse(message.content);
        const direct = SnapshotSchema.safeParse(value);
        if (direct.success) return direct.data;
        const wrapped = z.object({ page: SnapshotSchema }).safeParse(value);
        if (wrapped.success) return wrapped.data.page;
      } catch {
        /* The planning prompt and replies are plain text, not a page. */
      }
    }
    throw new Error("No fresh page in the fake provider request");
  }
  /** The conversation a fake provider request carries, exactly as sent. */
  function wireMessages(body: string): unknown[] {
    return z.object({ messages: z.array(z.unknown()) }).parse(JSON.parse(body)).messages;
  }
  /** What the newest tool result in a fake provider request told the model. */
  function lastToolResult(body: string): unknown {
    const message = z
      .array(z.object({ role: z.string(), content: z.string().nullable().optional() }))
      .parse(wireMessages(body))
      .findLast((item) => item.role === "tool");
    if (!message?.content) throw new Error("No tool result in the fake provider request");
    return JSON.parse(message.content);
  }
  /**
   * A finished run gives the tab back. Puppeteer's own session also counts as "attached" in
   * chrome.debugger.getTargets, so ask whether Enarro itself can still send a command.
   */
  const detachedAfter: Record<string, true> = {};
  async function enarroAttached(tabId: number): Promise<boolean> {
    return z.boolean().parse(
      await worker.evaluate(
        (tabId) =>
          chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "1" }).then(
            () => true,
            () => false,
          ),
        tabId,
      ),
    );
  }
  async function assertFixtureDetached(after: string): Promise<void> {
    const tabId = (await agentRun())?.tabId;
    assert(tabId);
    const deadline = Date.now() + WAIT_MS;
    while (await enarroAttached(tabId)) {
      if (Date.now() > deadline)
        throw new Error(`Enarro's debugger stayed attached to the test site after ${after}`);
      await new Promise((done) => setTimeout(done, 100));
    }
    detachedAfter[after] = true;
    report.debuggerDetachedAfter = detachedAfter;
  }
  async function showCapturedFixture(source = fixture): Promise<void> {
    // A hidden headless tab may never deliver a frame. Composite the real source, not a fake one,
    // and keep it in front until the run's recording has saved its first video data.
    await source.bringToFront();
    const recordingId = (await agentRun())?.recordingId;
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      await source.evaluate(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            }, 500);
          }),
      );
      const row = (await recordingRows()).find((item) => item.id === recordingId);
      if (!recordingId || (row?.bytes ?? 0) > 0 || Date.now() > deadline) break;
    }
    await page.bringToFront();
  }

  /**
   * Stop the extension's service worker the way Chrome does when it goes idle, then wake it with
   * an ordinary panel message. The run must come back from session storage, still waiting.
   */
  async function restartWorker(expected: "question" | "approval") {
    const before = await agentRun();
    assert.equal(before?.status, expected);
    const oldTarget = workerTarget;
    await worker.close();
    const deadline = Date.now() + WAIT_MS;
    while (browser.targets().includes(oldTarget)) {
      if (Date.now() > deadline) throw new Error("The extension service worker did not stop");
      await new Promise((done) => setTimeout(done, 100));
    }
    const after = await agentRun();
    workerTarget = await browser.waitForTarget(
      (target) => target !== oldTarget && isExtensionWorker(target),
    );
    worker = await workerOf(workerTarget);
    await installNetwork();
    assert.equal(after?.id, before.id);
    assert.equal(after.status, expected);
    return { runId: after.id, status: after.status, freshWorker: true };
  }

  /** The logged steps the chat shows while recording, oldest first. The live line is separate. */
  async function trail(selector = ".chat .trail .journal") {
    return page.$$eval(`${selector} li:not(.live)`, (items) =>
      items.map((item) => {
        const step = item.querySelector(".journal-step");
        return {
          // The row's own words; a note, a control time or a warning sits under it.
          label: step?.firstChild?.textContent ?? "",
          note: step?.querySelector("small")?.textContent ?? null,
          outcome: item.className,
          time: item.querySelector(".journal-time [aria-hidden='true']")?.textContent ?? "",
        };
      }),
    );
  }
  async function waitForLastRow(label: string): Promise<void> {
    await page.waitForFunction(
      (label) => {
        const rows = document.querySelectorAll(".chat .trail .journal li:not(.live)");
        return (
          rows[rows.length - 1]?.querySelector(".journal-step")?.firstChild?.textContent === label
        );
      },
      { polling: 100, timeout: WAIT_MS },
      label,
    );
  }
  async function waitForLiveLine(text: string, timeout = WAIT_MS): Promise<void> {
    await page.waitForFunction(
      (text) =>
        document.querySelector(".chat .trail li.live .journal-step > span")?.firstChild
          ?.textContent === text,
      { polling: 50, timeout },
      text,
    );
  }
  /** The live bar, the pinned list and any approval card name the same step. */
  async function assertPlanCursor(
    step: number,
    steps: readonly string[],
    completed: readonly number[],
    part: "plan" | "setup" = "plan",
  ): Promise<void> {
    const text = steps[step - 1];
    assert(text);
    const progress = `${filled(part === "setup" ? en.planSetupProgress : en.planProgress, { current: step, total: steps.length })}: ${text}`;
    await page.waitForFunction(
      (progress) => document.querySelector('.live-bar [role="status"]')?.textContent === progress,
      { polling: 100, timeout: WAIT_MS },
      progress,
    );
    const active = `.composer .run-plan [data-phase="${part}"] [data-part="${part}"][open]`;
    await assertInView(`${active} [aria-current="step"] .now-tag`);
    const cursor = await page.$eval(active, (phase) => {
      const items = [...phase.querySelectorAll(".plan-steps li")];
      return {
        barTitle: document.querySelector('.live-bar [role="status"]')?.getAttribute("title"),
        state: phase.getAttribute("data-state"),
        count: phase.querySelector(".plan-phase-count")?.textContent,
        completed: items.flatMap((item, index) =>
          item.querySelector('.plan-step-check[data-done="true"]') ? [index + 1] : [],
        ),
        now: items
          .filter((item) => item.getAttribute("aria-current") === "step")
          .map((item) => ({
            index: items.indexOf(item),
            step: item.querySelector("span[lang]")?.textContent,
            tag: item.querySelector(".now-tag")?.textContent,
          })),
        tags: document.querySelectorAll(".chat .run-plan .now-tag").length,
        card: document.querySelector("[data-action-id] .card-heading .hint")?.textContent ?? null,
      };
    });
    assert.equal(cursor.barTitle, text, "The live bar keeps the whole step for hover");
    assert.equal(cursor.state, cursor.card ? "waiting" : "current");
    assert.equal(
      cursor.count,
      filled(en.planStepsMarked, { done: completed.length, total: steps.length }),
    );
    assert.deepEqual(cursor.completed, completed);
    assert.deepEqual(cursor.now, [
      { index: step - 1, step: text, tag: cursor.card ? en.planYourTurn : en.planNow },
    ]);
    assert.equal(cursor.tags, 1);
    if (cursor.card !== null)
      assert.equal(
        cursor.card,
        `${filled(part === "setup" ? en.planSetupStepAt : en.planStepAt, { current: step })}: ${text}`,
      );
  }

  const selectFixture = async (origin = PROOF_ORIGIN): Promise<void> => {
    await fixture.goto(`${origin}/start`, { waitUntil: "load" });
    await fixture.bringToFront();
    // A person's tab is on screen when they press Start. Coming back from the two-tab check on
    // 127.0.0.1, this page loads in a new renderer behind the panel. Until it has painted once,
    // starting a tab recording of it can outlast Chrome's 10 seconds on a busy machine.
    await fixture.evaluate(
      () => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))),
    );
    await extension.triggerAction(fixture);
    await page.bringToFront();
    await page.evaluate("chrome.sidePanel.setOptions({ enabled: false })");
  };
  await selectFixture();
  const mockHostRequest = (grants: string[]) => {
    chrome.permissions.request = ({ origins = [] }) =>
      Promise.resolve(origins.every((origin) => grants.includes(origin)));
  };
  await page.evaluate(mockHostRequest, allowedHostGrants);
  await page.evaluateOnNewDocument(mockHostRequest, allowedHostGrants);
  report.nativeHostPermissionPrompt = false;

  report.agentPhase = "chat-first-setup";
  const goal = "Walk through the local test pages and show the result.";
  await page.goto(extensionUrl("sidepanel.html#chat"));
  // One Google key is the first offer. Every other provider is a press away.
  await page.waitForSelector('.welcome .settings-form input[type="password"]');
  assert.equal(await page.$('.welcome .ai-choice, .welcome select[name="provider"]'), null);
  await captureMatrix("chat-google-start", [320, 390, 700]);
  await clickButton(providersEn.useAnotherAi);
  await page.waitForSelector('.welcome select[name="provider"]');
  // One list in sections. Nothing is picked until something is saved.
  const providerList = await page.$eval('.welcome select[name="provider"]', (select) => ({
    value: select instanceof HTMLSelectElement ? select.value : null,
    sections: [...select.querySelectorAll("optgroup")].map((group) => ({
      label: group.label,
      providers: [...group.querySelectorAll("option")].map((option) => option.value),
    })),
  }));
  assert.equal(providerList.value, "");
  assert.deepEqual(
    providerList.sections.map((section) => section.label),
    [
      providersEn.sectionSubscription,
      providersEn.sectionApiKey,
      providersEn.sectionLocal,
      providersEn.sectionOther,
    ],
  );
  assert.deepEqual(providerList.sections[0]?.providers, [...SIGN_IN_PROVIDER_IDS]);
  assert(providerList.sections[1]?.providers.includes("openai"));
  assert.deepEqual(providerList.sections[3]?.providers, ["custom"]);
  assert.equal(await page.$(".welcome .suggestions"), null);
  await page.type("#chat-input", goal);
  // Sending before an AI is picked keeps the words and points at the setup beside them.
  await page.click(".composer button.send");
  await page.waitForFunction(
    async (goal) => {
      const stored = await chrome.storage.local.get("enarro-chat-draft");
      return stored["enarro-chat-draft"] === goal;
    },
    { polling: 100 },
    goal,
  );
  assert.equal(await modelRequestCount(), 0);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(
    (goal) => document.querySelector<HTMLTextAreaElement>("#chat-input")?.value === goal,
    { polling: 100 },
    goal,
  );
  await clickButton(providersEn.useAnotherAi);
  // The fake OpenAI stream sits behind a key provider, in the API key section.
  await page.select('.welcome select[name="provider"]', "openai");
  await page.waitForSelector(".welcome .settings-form");
  await captureMatrix("chat-first-setup", [320, 390, 700]);
  await replaceText('.welcome .settings-form input[id$="-model"]', "enarro-browser-test");
  await page.type('.welcome .settings-form input[type="password"]', "fake-provider-key");
  const saveConnectionLabel = await page.$eval(
    '.welcome .settings-form button[type="submit"]',
    (button) => button.textContent,
  );
  await page.click('.welcome .settings-form button[type="submit"]');
  await page.waitForSelector(".welcome .suggestions");
  await page.waitForFunction(() =>
    document.querySelector(".composer .ai-chip")?.textContent.includes("enarro-browser-test"),
  );
  assert.equal(await modelRequestCount(), 0);
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(
    (goal) => document.querySelector<HTMLTextAreaElement>("#chat-input")?.value === goal,
    { polling: 100 },
    goal,
  );
  report.firstKeySetup = {
    inlineInTheChat: true,
    googleKeyFirst: true,
    providerSections: providerList.sections.map((section) => section.label),
    keyProviderFromApiKeySection: "openai",
    noModelCallBeforeSetup: true,
    goalSurvivedSetupAndReload: true,
  };
  await captureMatrix("chat-welcome", [320, 390, 700]);
  await assertReflow("chat-200-percent-reflow.png");

  report.agentPhase = "question";
  // The first question offers answers to tap; the follow-up is plain text, typed in reply.
  const question = "Who will watch this video?";
  const choices = ["New teammates", "Customers", "Not sure yet"] as const;
  const [chosen] = choices;
  const followUp = "Should it fill the test password and save the note?";
  const answer = "Yes, fill the test password and save the note.";
  await page.click(".composer button.send");
  const planningBody = await nextModelRequest();
  assert(planningBody.includes(goal));
  await page.waitForSelector(".thread .thinking");
  await modelReply("ask", { question, choices });
  await page.waitForFunction(
    (question) =>
      [...document.querySelectorAll(".message.agent .bubble")].some(
        (bubble) => bubble.textContent === question,
      ),
    { polling: 100 },
    question,
  );
  // The answers sit on the person's side, under the question, with one line of help.
  await page.waitForSelector(".answer-choices .answer-chip");
  assert.deepEqual(
    await page.$$eval(".answer-choices .answer-chip", (chips) =>
      chips.map((chip) => chip.textContent),
    ),
    [...choices],
  );
  assert.equal(
    await page.$eval(".answer-choices .hint", (hint) => hint.textContent),
    en.answerChoicesHint,
  );
  assert.equal(
    await page.$eval("#chat-input", (field) => field.getAttribute("placeholder")),
    en.answerPlaceholder,
  );
  assert.equal(
    await page.$eval("#chat-input", (field) =>
      field instanceof HTMLTextAreaElement ? field.value : null,
    ),
    "",
  );
  await captureMatrix("chat-question", [320, 390, 700]);
  const questionRestart = await restartWorker("question");
  // The choices come back with the question. A tap answers and leaves typed words in the box.
  await page.waitForSelector(".answer-choices .answer-chip:not(:disabled)");
  const typedAside = "A note I am still writing";
  await page.type("#chat-input", typedAside);
  await clickButton(chosen);
  const chipBody = await nextModelRequest();
  assert(chipBody.includes(question), "The question must survive the worker restart");
  assert(chipBody.includes(goal));
  // The tapped answer is the next user message, right after the ask call's result.
  const [askResult, tapped] = wireMessages(chipBody).slice(-2);
  z.object({ role: z.literal("tool") })
    .loose()
    .parse(askResult);
  assert.deepEqual(tapped, { role: "user", content: chosen });
  // Answered, the choices leave the thread.
  await page.waitForFunction(() => !document.querySelector(".answer-chip"), {
    polling: 100,
    timeout: WAIT_MS,
  });
  assert.equal(
    await page.$eval("#chat-input", (field) =>
      field instanceof HTMLTextAreaElement ? field.value : null,
    ),
    typedAside,
  );
  await modelText(followUp);
  await page.waitForFunction(
    (followUp) =>
      [...document.querySelectorAll(".message.agent .bubble")].some(
        (bubble) => bubble.textContent === followUp,
      ),
    { polling: 100 },
    followUp,
  );
  assert.equal(await page.$(".answer-chip"), null, "An open question offers no choices");

  // A reply whose turn fails for a passing reason stays in the thread, marked, with Try again.
  report.agentPhase = "reply-not-sent";
  await replaceText("#chat-input", answer);
  await page.keyboard.press("Enter");
  const failedBody = await nextModelRequest();
  assert.deepEqual(wireMessages(failedBody).at(-1), { role: "user", content: answer });
  // A busy provider is asked four times (MODEL_RETRY in agent/model.ts) before the run gives up.
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) assert.equal(await nextModelRequest(), failedBody);
    await httpReply(
      JSON.stringify({ error: { message: "The fake provider is busy." } }),
      "application/json",
      503,
    );
  }
  const notSent = await waitForRun("question");
  assert.equal(notSent.error, "model-unavailable");
  // The provider's own status and words stay with the run for a bug report.
  assert.match(notSent.errorDetail ?? "", /HTTP 503: .*The fake provider is busy\./);
  assert.deepEqual(notSent.chat.at(-1), { role: "user", text: answer, unsent: true });
  await page.waitForSelector(".message.user .unsent .unsent-note");
  const unsentView = await page.evaluate(() => ({
    bubble: document.querySelector(".message.user .unsent .bubble")?.textContent,
    mark: document.querySelector(".unsent-note")?.textContent,
    alert: document.querySelector('.thread .feedback.error [role="alert"]')?.textContent,
    retry: [...document.querySelectorAll(".thread .feedback.error .actions button")].map((button) =>
      button.textContent.trim(),
    ),
    composer: document.querySelector<HTMLTextAreaElement>("#chat-input")?.value,
  }));
  assert.deepEqual(unsentView, {
    bubble: answer,
    mark: en.chatUnsent,
    alert: en.agentModelUnavailable,
    retry: [en.retry],
    composer: "",
  });
  await captureMatrix("chat-reply-not-sent", [320, 390, 700]);
  // Details holds the code and the provider's words, ready to copy into a bug report.
  await page.click(".thread .error-details summary");
  const details = await page.$eval(".thread .error-details code", (code) => code.textContent);
  assert.equal(details, `model-unavailable\n${notSent.errorDetail}`);
  await captureMatrix("chat-error-details", [320, 390, 700]);
  await page.click(".thread .error-details summary");
  await clickButton(en.retry);
  const retryBody = await nextModelRequest();
  // The failed turn was taken back, so the retry carries the same history and the reply once.
  assert.deepEqual(wireMessages(retryBody), wireMessages(failedBody));
  await page.waitForFunction(() => !document.querySelector(".unsent-note"), { polling: 100 });
  report.replyNotSent = {
    fakeProviderStatus: 503,
    keptInThreadAsNotSent: true,
    error: notSent.error,
    retrySentSameHistoryOnce: true,
  };
  report.answerChoices = {
    askCallWithChoices: [...choices],
    survivedWorkerRestart: true,
    tappedAnswerWentBackAsAskResult: true,
    typedTextLeftInComposer: true,
    plainTextQuestionHasNoChoices: true,
  };
  const planTitle = "Local walkthrough with a test note";
  const planSteps = [
    "Open the details page",
    "Sign in with the local test password",
    "Send the test note",
    "Show the result",
  ];
  // Step 2 signs in, so it acts on the person's behalf. Step 3 sends but is left unmarked on
  // purpose: its Send button is the one action that asks first. Step 2 has no caption.
  const planCaptions = [
    "The walkthrough opens on its details page.",
    "",
    "The test note goes out from this page.",
    "The result page shows the sent note.",
  ];
  await modelReply("submit_plan", {
    title: planTitle,
    steps: planSteps,
    captions: planCaptions,
    sites: [],
    consequentialSteps: [2],
  });
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)', {
    timeout: WAIT_MS,
  });
  // The plan arrived at the bottom of the thread: Start recording is already in view.
  await assertInView('[data-action="start-recording"]');
  await assertInView(".composer .plan-goal");
  assert.deepEqual(await approvalPlan(page), {
    title: planTitle,
    goal,
    steps: planSteps,
    onYourBehalf: [2],
    // Each caption under its step, after its label; the step without one shows none.
    captions: planCaptions.map((caption) => (caption ? `${en.planCaption} ${caption}` : "")),
    sites: [new URL(PROOF_ORIGIN).host],
  });
  assert.equal(
    await page.$eval('[data-action="start-recording"]', (button) => button.textContent.trim()),
    en.approveAndRecord,
  );
  report.agentPhase = "review-goal-and-assign-step";
  await page.click(".composer .plan-goal");
  await page.waitForSelector("#plan-goal:not(:disabled)");
  assert.equal(
    await page.$eval("#plan-goal", (field) => field instanceof HTMLTextAreaElement && field.value),
    goal,
  );
  assert.notEqual(await page.$('[data-action="start-recording"]:disabled'), null);
  await page.type("#plan-goal", " A change I want to discard.");
  await page.click(".goal-editor button.quiet");
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  assert.equal(await page.$eval(".composer .goal-text", (label) => label.textContent), goal);

  // Take the marked sign-in step, then return it before recording. Each choice replaces the tag.
  const signInStep = '.composer [data-part="plan"] li[data-step="2"]';
  const toggle = `${signInStep} input[type="checkbox"]`;
  const trigger = `${signInStep} .plan-step-options[popovertarget]`;
  await assertInView(trigger);
  await page.click(trigger);
  const option = '.plan-step-menu:popover-open [role="menuitem"]';
  await assertInView(option);
  assert.deepEqual(
    await page.$$eval(option, (items) => items.map((item) => item.textContent.trim())),
    [en.planStepAskChange, en.planStepAskRemove],
  );
  await page.keyboard.press("Escape");
  for (const manual of [true, false]) {
    await assertInView(toggle);
    if (manual) await page.click(toggle);
    else await page.keyboard.press("Space");
    await page.waitForSelector(
      `${toggle}[aria-disabled="false"]${manual ? ":not(:checked)" : ":checked"}:focus`,
    );
    await assertInView(`${signInStep} ${manual ? ".plan-step-manual" : ".behalf-tag"}`);
    assert.deepEqual(
      await page.$$eval(`${signInStep} :is(.plan-step-manual, .behalf-tag)`, (tags) =>
        tags.map((tag) => tag.textContent.trim()),
      ),
      [manual ? en.planStepMe : en.planOnYourBehalf],
    );
    assert.deepEqual((await agentRun())?.manualSteps, { setup: [], plan: manual ? [2] : [] });
  }
  report.planReview = { cancelKeptGoal: true, manualAssignmentReversible: true };

  report.agentPhase = "plan-language";
  await setLanguage("es");
  await page.waitForSelector('[data-action="start-recording"]:disabled');
  assert.equal(
    await page.$eval(
      '.start-panel[data-status="approval"] [role="alert"]',
      (node) => node.textContent,
    ),
    es.planLanguageChanged,
  );
  await setLanguage("en");
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  report.changedPlanLanguage = { newPlanRequired: true, oldPlanNotRetagged: true };
  await tap('.start-panel[data-status="approval"] details.password-row > summary');
  await page.type('input[name="enarro-website-password"]', "private-fixture-password");
  await screenshotUi("chat-plan.png");
  await captureMatrix("chat-plan", [320, 390, 700]);

  report.agentPhase = "plan-status-read-error";
  const guarded = watchErrors(await browser.newPage());
  await guarded.goto(extensionUrl("sidepanel.html"));
  await guarded.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  await guarded.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    Object.defineProperty(chrome.runtime, "sendMessage", {
      configurable: true,
      value: (message: unknown) =>
        message &&
        typeof message === "object" &&
        "target" in message &&
        message.target === "background" &&
        "type" in message &&
        message.type === "status"
          ? Promise.resolve({ ok: false, error: "recording-action-failed" })
          : send(message),
    });
  });
  await worker.evaluate(() => chrome.runtime.sendMessage({ target: "ui", type: "refresh" }));
  await guarded.waitForSelector(".app-alerts .feedback.error button");
  assert.notEqual(
    await guarded.$('.composer .run-plan[data-status="approval"] [data-part="plan"] .plan-steps'),
    null,
  );
  assert.notEqual(await guarded.$(".composer-tools button:not(:disabled)"), null);
  await captureMatrix("capture-status-error-plan", [320, 390, 700], guarded);
  await guarded.close();
  report.statusReadError = { retryShown: true, planKept: true, stopOrNewChatAvailable: true };

  report.agentPhase = "start-capture";
  const approvalRestart = await restartWorker("approval");
  report.workerRestart = {
    method: "Target.closeTarget on the extension service worker, then one panel message",
    question: questionRestart,
    approval: approvalRestart,
    replyAfterRestartUsedFullHistory: true,
    startAfterRestart: true,
  };
  await startRecording();
  let body = await nextModelRequest();
  assert.equal(new URL(lastPage(body).url).pathname, "/start");
  // Recording, the agent reads the page and chooses. That is the live line, with a wait clock.
  report.agentPhase = "live-line";
  await waitForLiveLine(en.runChoosing);
  assert.equal(
    await page.$eval('.live-bar [role="status"]', (status) => status.textContent),
    en.sourceTab,
    "Before the agent names a step, the live bar says what it records",
  );
  await page.waitForSelector(".chat .trail li.live .wait-clock", { timeout: WAIT_MS });
  assert.deepEqual(await trail(), [], "A page read never gets a row");
  const handoffMessage = "Finish signing in, then give control back.";
  await modelReply("handoff", { message: handoffMessage, blocker: "login-required", step: 1 });
  await page.waitForSelector(".card.attention .agent-message");
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".card.attention .agent-message");
  assert.equal(
    await page.$eval(".card.attention .agent-message", (message) => message.textContent),
    handoffMessage,
  );
  assert.equal(
    await page.$eval(".card.attention .agent-message", (message) => message.getAttribute("lang")),
    "en",
  );
  assert.equal(
    await page.$eval('.live-bar [role="status"]', (status) => status.textContent),
    filled(en.planProgress, { current: "1", total: String((await agentRun())?.plan.length) }),
  );
  assert.equal(await page.$(".agent-report-label, .agent-report"), null);
  assert.equal((await agentRun())?.videoClock?.paused, true);
  await captureMatrix("model-handoff", [320, 390, 700]);
  const handoffNote = "I finished signing in. Check the settings page.";
  await page.click("#takeover-note-label");
  await page.type("#takeover-note", handoffNote);
  await clickButton(en.giveBack);
  body = await nextModelRequest();
  assert(body.includes(handoffNote));
  report.modelHandoff = {
    messageVisibleAfterReload: true,
    originalRunLanguageRetained: true,
    separateFromFinalReport: true,
  };
  const declineNote = "Fill in the note first, then send it.";
  const settledCards: { action: string; gapBeforeAllow: number; gapAfterAllow: number }[] = [];
  /** No card: the approved plan is the permission, so the action runs and becomes the next row. */
  async function runsWithoutAsking(done: string): Promise<void> {
    body = await nextModelRequest();
    assert.equal(await page.$("[data-action-id]"), null, "An in-plan action asked first");
    await waitForLastRow(done);
  }
  const confirmed: number[] = [];
  for (const instruction of [
    { name: "Start the walkthrough", kind: "click", step: 1, completedStep: 0 },
    { name: "Test password", kind: "credential", step: 2, completedStep: 1 },
    // The plan did not mark step 3, and "Send" may send something: the safety net asks.
    { name: "Send test note", kind: "click", step: 3, completedStep: 2 },
    { name: "Show result", kind: "click", step: 4, completedStep: 3 },
  ] as const) {
    report.agentPhase = instruction.name;
    const snapshot = lastPage(body);
    const control = snapshot.controls.find((item) => item.name === instruction.name);
    if (!control) throw new Error(`The agent could not observe ${instruction.name}`);
    // A slow click keeps the action on the live line long enough to read it.
    const holdClick = instruction.name === "Show result";
    if (holdClick) await worker.evaluate("enarroHoldNextClick()");
    await modelReply(instruction.kind, {
      ref: control.ref,
      step: instruction.step,
      completedStep: instruction.completedStep,
    });
    if (instruction.completedStep) confirmed.push(instruction.completedStep);
    const done =
      instruction.kind === "credential"
        ? en.stepCredentialDone
        : filled(en.stepClickDone, { control: instruction.name });
    if (instruction.name !== "Send test note") {
      if (holdClick) {
        await waitForLiveLine(filled(en.stepClickLive, { control: instruction.name }), 2_500);
        assert.equal(await page.$("[data-action-id]"), null);
        await page.screenshot({ path: resolve(cache, "agent-live-clicking.png") });
        await worker.evaluate("enarroReleaseClick()");
        report.liveAction = filled(en.stepClickLive, { control: instruction.name });
      }
      await runsWithoutAsking(done);
      await assertPlanCursor(instruction.step, planSteps, confirmed);
      if (instruction.step === 1) {
        // The probe used after each run must see Enarro's own debugger while it drives the tab.
        const drivingTab = (await agentRun())?.tabId;
        assert(drivingTab);
        assert.equal(await enarroAttached(drivingTab), true);
      }
      continue;
    }
    await page.waitForSelector('[data-action="allow"]:not(:disabled)', { timeout: WAIT_MS });
    await assertInView('[data-action="allow"]');
    await assertPlanCursor(instruction.step, planSteps, confirmed);
    assert.equal(
      await page.$eval("[data-action-id] .hint:last-child", (hint) => hint.textContent),
      en.allowHelp,
    );
    await captureMatrix("action-approval", [320, 390, 700]);
    const originalActionId = await page.$eval("[data-action-id]", (element) =>
      element.getAttribute("data-action-id"),
    );
    // Take over from the live bar while the agent waits for this step.
    await clickButton(en.takeOver);
    await waitForRun("takeover");
    await page.waitForSelector(".card.attention");
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector(".live-bar .state.recording");
    assert.equal(
      await page.$eval(
        '.composer [data-part="plan"][data-state="waiting"] [aria-current="step"] .now-tag',
        (tag) => tag.textContent,
      ),
      en.planYourTurn,
    );
    await captureMatrix("takeover", [320, 390, 700]);
    await clickButton(en.giveBack);
    const resumed = lastPage(await nextModelRequest());
    const freshControl = resumed.controls.find((item) => item.name === instruction.name);
    assert(freshControl);
    await modelReply(instruction.kind, { ref: freshControl.ref, step: instruction.step });
    await page.waitForSelector('[data-action="allow"]:not(:disabled)');
    assert.notEqual(
      await page.$eval("[data-action-id]", (element) => element.getAttribute("data-action-id")),
      originalActionId,
    );
    await assertPlanCursor(instruction.step, planSteps, confirmed);
    report.takeover = {
      fromLiveBar: true,
      recordingContinued: true,
      restoredAfterReload: true,
      resumedWithFreshConsent: true,
    };
    await screenshotUi("agent-action-approval.png");
    await page.setViewport({ width: 390, height: 844 });
    await screenshotUi("agent-action-phone.png");
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
    await screenshotUi("agent-action-dark-reduced.png");
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ]);
    await page.setViewport({ width: 1440, height: 900 });
    // Not this: the action never runs, the agent keeps control and reads the note.
    report.agentPhase = "not-this";
    await tap("[data-action-id] .decline-toggle");
    await page.waitForSelector(".decline-note input");
    assert.equal(
      await page.evaluate(() => document.activeElement?.matches(".decline-note input") ?? false),
      true,
      "Not this puts the cursor in the note",
    );
    assert.equal(
      await page.$eval(".decline-note label", (label) => label.textContent),
      en.declineNoteLabel,
    );
    await page.type(".decline-note input", declineNote);
    await captureMatrix("action-decline-note", [320, 390, 700]);
    await tap('.decline-note button[type="submit"]');
    const declinedBody = await nextModelRequest();
    const skipped = z
      .object({
        actionPerformed: z.literal(false),
        outcome: z.literal("declined"),
        feedback: z.string(),
        page: SnapshotSchema,
      })
      .parse(lastToolResult(declinedBody));
    assert.equal(skipped.feedback, declineNote);
    const skippedLabel = filled(en.stepSkipped, {
      step: filled(en.stepClick, { control: instruction.name }),
    });
    await waitForLastRow(skippedLabel);
    const skippedRow = (await trail()).at(-1);
    assert.deepEqual(
      { label: skippedRow?.label, note: skippedRow?.note, outcome: skippedRow?.outcome },
      {
        label: skippedLabel,
        note: filled(en.stepNote, { note: declineNote }),
        outcome: "declined",
      },
    );
    assert.equal(await page.$("[data-action-id]"), null);
    assert.equal((await agentRun())?.status, "running", "The agent keeps control after a skip");
    const again = skipped.page.controls.find((item) => item.name === instruction.name);
    assert(again);
    await modelReply(instruction.kind, { ref: again.ref, step: instruction.step });
    await page.waitForSelector('[data-action="allow"]:not(:disabled)');
    await assertPlanCursor(instruction.step, planSteps, confirmed);
    report.notThis = {
      noteReachedFakeModel: true,
      resultOutcome: skipped.outcome,
      actionPerformed: skipped.actionPerformed,
      rowSaysSkippedWithNote: true,
      agentKeptControl: true,
    };
    await settle(page);
    const before = await page.evaluate(() => {
      const rows = document.querySelectorAll(".chat .trail .journal li:not(.live)");
      const last = rows[rows.length - 1];
      const card = document.querySelector("[data-action-id]");
      if (!last || !card) throw new Error("The approval card or the row above it is missing");
      return {
        above: last.querySelector(".journal-step")?.firstChild?.textContent,
        gap: card.getBoundingClientRect().top - last.getBoundingClientRect().bottom,
      };
    });
    await tap('[data-action="allow"]');
    body = await nextModelRequest();
    // Allowed, the card settles into its row: the newest step, right where the card was.
    await waitForLastRow(done);
    await waitForLiveLine(en.runChoosing);
    await settle(page);
    const after = await page.evaluate(() => {
      const rows = document.querySelectorAll(".chat .trail .journal li:not(.live)");
      const row = rows[rows.length - 1];
      const above = rows[rows.length - 2];
      if (!row || !above) throw new Error("The new row or the row above it is missing");
      return {
        card: document.querySelector("[data-action-id]") !== null,
        above: above.querySelector(".journal-step")?.firstChild?.textContent,
        gap: row.getBoundingClientRect().top - above.getBoundingClientRect().bottom,
        outcome: row.className,
      };
    });
    assert.equal(after.card, false);
    assert.equal(after.outcome, "ok");
    assert.equal(after.above, before.above, "The row lands right under the same row as the card");
    assert(
      Math.abs(after.gap - before.gap) <= 24,
      `The allowed card's row moved away from the card's place: ${JSON.stringify({ before, after })}`,
    );
    settledCards.push({
      action: instruction.name,
      gapBeforeAllow: before.gap,
      gapAfterAllow: after.gap,
    });
    // Earlier rows fold behind one button. The current step stays open after Allow.
    const recordingId = (await agentRun())?.recordingId;
    assert(recordingId);
    const visible = (await journalRows(recordingId)).filter((entry) => entry.kind !== "inspect");
    assert(visible.length > 5);
    const folded = visible.length - 5;
    assert.equal(
      await page.$eval(".chat .trail-earlier", (button) => button.textContent.trim()),
      filled(folded === 1 ? en.trailEarlier_one : en.trailEarlier_other, { count: folded }),
    );
    assert.equal((await trail()).length, 5);
    await assertPlanCursor(instruction.step, planSteps, confirmed);
    await captureMatrix("run-trail", [320, 390, 700]);
  }
  if (new URL(lastPage(body).url).pathname !== "/finish")
    throw new Error("The agent did not reach the result page");
  const doneMessage = "The local result page is visible. No live account was changed.";
  await modelReply("done", { message: doneMessage, completedStep: 4 });
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  await page.waitForFunction(
    (doneMessage) =>
      [...document.querySelectorAll(".message.agent .bubble")].some(
        (bubble) => bubble.textContent === doneMessage,
      ),
    { polling: 100 },
    doneMessage,
  );
  assert.equal(await page.$(".live-bar"), null);
  await assertFixtureDetached("own-provider run");
  // Enarro makes the copy with captions by itself. Its button names the file once it is ready.
  await page.waitForFunction(
    async () => {
      const reply: unknown = await chrome.runtime.sendMessage({
        target: "narration-export",
        type: "status",
      });
      return (
        JSON.stringify(reply).includes('"state":"complete"') &&
        /^Download (MP4|WebM) with captions$/.test(
          document.querySelector('.chat .recording-result [data-action="download"]')?.textContent ??
            "",
        )
      );
    },
    { polling: 250, timeout: 120_000 },
  );
  const resultCard = await page.$eval(".chat .recording-result", (card) => ({
    title: card.querySelector(".recording-name a")?.textContent,
    timecode: card.querySelector(".timecode [aria-hidden='true']")?.textContent,
    meta: card.querySelector(".recording-meta")?.textContent,
    play: !!card.querySelector('[data-action="preview"]'),
    download: card.querySelector('[data-action="download"]')?.textContent,
    open: card.querySelector("a.button")?.getAttribute("href"),
  }));
  assert.equal(resultCard.title, planTitle);
  assert.match(resultCard.timecode ?? "", /^\d+:\d{2}$/);
  assert.match(resultCard.meta ?? "", /\d/);
  assert.equal(resultCard.play, true);
  assert.match(resultCard.open ?? "", /library\.html#recording\/[a-z0-9-]+~[0-9a-f-]{36}$/);
  assert(
    await page.$eval("body", (element, hint) => element.innerText.includes(hint), en.checkVideo),
  );
  // The end of the run: one folded line with the status, the steps the video shows and its
  // length, over every logged step. A skipped action stays in the fold but is not counted.
  report.agentPhase = "run-result";
  const ended = await agentRun();
  const endedRecording = (await recordingRows()).find((row) => row.id === ended?.recordingId);
  assert(endedRecording?.status === "complete");
  const click = (control: string) => filled(en.stepClick, { control });
  const expectedTrail = [
    en.stepVideoPaused,
    filled(en.stepClickDone, { control: "Start the walkthrough" }),
    en.stepCredentialDone,
    filled(en.stepSkipped, { step: click("Send test note") }),
    en.stepTookOver,
    filled(en.stepSkipped, { step: click("Send test note") }),
    filled(en.stepClickDone, { control: "Send test note" }),
    filled(en.stepClickDone, { control: "Show result" }),
  ];
  const finalTrail = await trail(".chat .trail-fold .journal");
  assert.deepEqual(
    finalTrail.map((row) => row.label),
    expectedTrail,
  );
  const runLine = filled(en.runSummary_other, {
    status: en.agentComplete,
    count: finalTrail.filter(
      (row) => row.outcome !== "declined" && row.label !== en.stepVideoPaused,
    ).length,
    duration: timecode(endedRecording.durationMs),
  });
  await page.waitForFunction(
    (runLine) => document.querySelector(".chat .trail-fold > summary")?.textContent === runLine,
    { polling: 100, timeout: WAIT_MS },
    runLine,
  );
  assert.equal(
    await page.$eval(
      ".chat .trail-fold",
      (fold) => fold instanceof HTMLDetailsElement && fold.open,
    ),
    false,
  );
  const finishedSteps = [1, 2, 3, 4];
  assert.deepEqual(ended?.completedSteps, { setup: [], plan: finishedSteps });
  await assertFinishedPlan(page, planTitle, goal, planSteps, finishedSteps);
  // The agent's report sits under its own label, with the reminder that it is the agent's claim.
  assert.deepEqual(
    await page.$eval(".chat .agent-report-label", (section) => ({
      heading: section.querySelector("h2")?.textContent,
      message: section.querySelector(".message.agent .bubble")?.textContent,
      hint: section.querySelector(":scope > .hint")?.textContent,
    })),
    { heading: en.exportModelReport, message: doneMessage, hint: en.agentReportHelp },
  );
  report.runTrail = {
    stepFieldOnEveryAction: true,
    completedSteps: ended.completedSteps,
    liveLine: en.runChoosing,
    liveAction: report.liveAction,
    waitClockAfter3s: true,
    pageReadsHaveNoRow: true,
    liveBarStep: true,
    planNowTag: true,
    approvalCardStep: true,
    settledCards,
    foldedEarlierSteps: true,
    rows: finalTrail,
    runLine,
    labelledReport: true,
  };
  // The plan's captions caption the video alone: no action label, nothing for the step without
  // one. The first cue covers the opening page reads. A later one starts at the first row of its
  // step that was not skipped.
  const captionPage = watchErrors(await browser.newPage());
  await captionPage.goto(new URL(resultCard.open ?? "", extensionUrl("")).href, {
    waitUntil: "load",
  });
  await captionPage.waitForSelector(".recording-detail");
  const planVtt = (await textDownload(captionPage, "captions")).text;
  await captionPage.close();
  const cueTexts = planVtt
    .split("\n\n")
    .slice(1)
    .map((block) => block.split("\n")[1]);
  assert.deepEqual(cueTexts, planCaptions.filter(Boolean), planVtt);
  assert(!planVtt.includes(filled(en.stepClick, { control: "Show result" })), planVtt);
  // A WebVTT time as the track writes it: 00:00:01.234.
  const vttTime = (ms: number) => new Date(Math.round(ms)).toISOString().slice(11, 23);
  const thirdStepAt = (await journalRows(endedRecording.id))
    .filter((entry) => entry.planStep === 3 && entry.outcome !== "declined" && !entry.paused)
    .reduce((first, entry) => Math.min(first, entry.atMs), Infinity);
  assert(planVtt.includes("\n\n00:00:00.000 --> "), planVtt);
  assert(planVtt.includes(`\n\n${vttTime(thirdStepAt)} --> `), planVtt);
  report.planCaptions = {
    planCardShowsEachUnderItsStep: true,
    exportedTrackHoldsOnlyPlanCaptions: true,
    cueStartsAtItsStep: true,
  };
  await tap('.chat .recording-result [data-action="preview"]');
  await page.waitForFunction(
    () => {
      const video = document.querySelector<HTMLVideoElement>(
        ".chat .recording-result video[controls]",
      );
      return !!video && video.readyState >= 2 && video.videoWidth > 0;
    },
    { timeout: WAIT_MS },
  );
  await screenshotUi("agent-complete.png");
  await captureMatrix("chat-result", [320, 390, 700]);
  if (
    modelRequests.some(
      (request) =>
        request.includes("private-fixture-password") || request.includes("fake-provider-key"),
    )
  )
    throw new Error("A secret reached a model payload");
  const finished = await agentRun();
  assert.equal(finished?.status, "complete");
  const mainRecording = (await recordingRows()).find((row) => row.id === finished.recordingId);
  assert(mainRecording?.status === "complete" && mainRecording.bytes > 0);
  report.goalRunner = {
    provider: "mock OpenAI stream",
    realPaidModel: false,
    externalDnsBlocked: true,
    askedQuestionFirst: true,
    startAndAllowScrolledIntoView: true,
    inPlanActionsWithoutCard: 3,
    safetyNetCards: settledCards.length,
    requests: modelRequests.length,
    finalPath: "/finish",
    noSecretsInModelPayloads: true,
    saveConnectionLabel,
    resultCard,
    recording: {
      bytes: mainRecording.bytes,
      durationMs: mainRecording.durationMs,
      mimeType: mainRecording.mimeType,
      language: mainRecording.language,
    },
  };

  // ---------- MCP requests through the real MCP CLI ----------
  report.agentPhase = "mcp-pair";
  await page.goto(extensionUrl("library.html#settings/mcp"));
  mcp = await startMcpBrowserProof(cache);
  await mcp.pair(page);
  // AI apps record without asking by default. The manual path comes first, with the switch off.
  await page.waitForSelector("#mcp-autonomous:checked:not(:disabled)");
  await page.click("#mcp-autonomous");
  await page.waitForSelector("#mcp-autonomous:not(:checked):not(:disabled)");
  assert.equal(await worker.evaluate(() => WebSocket.toString().includes("[native code]")), true);
  await screenshotUi("mcp-connected.png");
  await captureMatrix("settings-mcp", [390, 1440]);
  await selectFixture();
  const modelCountBeforeMcp = await modelRequestCount();
  const recordingsBeforeMcp = await recordingRows();
  assert.equal(recordingsBeforeMcp.find((row) => row.id === manualDisplayId)?.language, "en");
  assert.equal(
    recordingsBeforeMcp.find((row) => row.id === manualDisplayId)?.title,
    en.screenTitle,
  );
  report.manualDisplayLanguage = {
    frozenBeforePicker: "en",
    interfaceChangedWhilePickerPending: "es",
    savedLanguage: "en",
  };
  async function assertInboxOnly(requestId: string): Promise<void> {
    assert(mcp);
    const inbox = await mcp.call("get_status", { requestId, waitSeconds: 0.1 });
    assert.equal(inbox.state, "awaiting_user");
    assert.equal(inbox.runId, undefined);
    assert.equal(inbox.recordingId, undefined);
    assert.equal(inbox.exportAllowed, false);
    assert.equal(await modelRequestCount(), modelCountBeforeMcp);
    assert.deepEqual(await recordingRows(), recordingsBeforeMcp);
    assert.equal(await page.$(".live-bar"), null);
    assert.notEqual((await agentRun())?.mcpRequestId, requestId);
    assert.equal(fixture.url(), `${PROOF_ORIGIN}/start`);
    assert.equal(
      (await browser.pages()).filter((item) => item.url().includes("/capture.html?")).length,
      0,
    );
    await mcp.assertNothingExported();
  }
  report.agentPhase = "mcp-cancel-before-planning";
  const cancelledRequest = await mcp.call("request_recording", {
    goal: "Decline this local request before planning or capture.",
    site: `${PROOF_ORIGIN}/start`,
  });
  const cancelledRequestId = z.uuid().parse(cancelledRequest.requestId);
  await assertInboxOnly(cancelledRequestId);
  const stopping = await mcp.call("stop", { requestId: cancelledRequestId });
  assert.equal(stopping.stopRequested, true);
  assert.equal(stopping.exportAllowed, false);
  await mcp.waitFor(cancelledRequestId, (value) => value.state === "stopped");
  assert.equal((await mcp.call("stop", { requestId: cancelledRequestId })).state, "stopped");
  assert.equal(await modelRequestCount(), modelCountBeforeMcp);
  assert.deepEqual(await recordingRows(), recordingsBeforeMcp);

  /** A tool request's card offers exactly two choices, in this order. */
  async function assertToolCardChoices(card: string): Promise<void> {
    assert.deepEqual(
      await page.$$eval(`${card} .actions button`, (buttons) =>
        buttons.map((button) => button.textContent.trim()),
      ),
      [en.planThis, en.decline],
    );
  }
  // Decline in the chat retires the request for the tool: no plan, capture or export.
  report.agentPhase = "mcp-decline-in-chat";
  const declinedRequest = await mcp.call("request_recording", {
    goal: "Decline this local request from the chat.",
    site: `${PROOF_ORIGIN}/start`,
  });
  const declinedRequestId = z.uuid().parse(declinedRequest.requestId);
  await page.goto(extensionUrl("sidepanel.html#chat"));
  await page.bringToFront();
  const declinedCard = `[data-request-id="${declinedRequestId}"]`;
  await page.waitForSelector(declinedCard);
  await assertToolCardChoices(declinedCard);
  await assertInboxOnly(declinedRequestId);
  await tap(`${declinedCard} .actions button:last-child`);
  await mcp.waitFor(declinedRequestId, (value) => value.state === "stopped");
  await page.waitForFunction(
    (card) => !document.querySelector(card),
    { polling: 100 },
    declinedCard,
  );
  assert.equal(await page.$('.chat [role="alert"]'), null);
  assert.equal(await modelRequestCount(), modelCountBeforeMcp);
  assert.deepEqual(await recordingRows(), recordingsBeforeMcp);
  await mcp.assertNothingExported();
  await page.goto(extensionUrl("library.html#settings/mcp"));

  report.agentPhase = "mcp-inbox";
  const mcpGoal = "Show the local start page for the coding tool.";
  const mcpInstructions = "Use only the local test pages. Do not open or change a live account.";
  const requested = await mcp.call("request_recording", {
    goal: mcpGoal,
    // MCP runs in its own window. Use the host with a real grant, not the toolbar-only fixture.
    site: `${TABS_ORIGIN}/start`,
    instructions: mcpInstructions,
  });
  const requestId = z.uuid().parse(requested.requestId);
  await page.waitForFunction(
    (goal) =>
      [...document.querySelectorAll(".request-row .request-brief")].some(
        (item) => item.textContent === goal,
      ),
    { polling: 100 },
    mcpGoal,
  );
  await assertInboxOnly(requestId);
  await screenshotUi("mcp-inbox.png");
  await captureMatrix("tool-request", [390, 1440]);
  // The full page has no chat. Its Open chat hands the request to the native panel.
  await page.evaluate("chrome.sidePanel.setOptions({ enabled: true })");
  await page.evaluate(
    (goal, label) => {
      const row = [...document.querySelectorAll(".request-row")].find(
        (item) => item.querySelector(".request-brief")?.textContent === goal,
      );
      const button = [...(row?.querySelectorAll("button") ?? [])].find(
        (item) => item.textContent.trim() === label,
      );
      if (!button) throw new Error("Open chat is missing on the tool request");
      button.click();
    },
    mcpGoal,
    mcpEn.openChat,
  );
  await page.waitForFunction(
    async () => {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.SIDE_PANEL],
      });
      return contexts.some(
        (context) =>
          context.documentUrl && new URL(context.documentUrl).pathname === "/sidepanel.html",
      );
    },
    { timeout: WAIT_MS, polling: 100 },
  );
  assert.equal(await page.$('[role="alert"]'), null);
  report.libraryToNativePanel = true;
  await page.evaluate("chrome.sidePanel.setOptions({ enabled: false })");
  await assertInboxOnly(requestId);
  // A finished chat is on screen. The request still shows below it.
  await page.goto(extensionUrl("sidepanel.html#chat"));
  await page.bringToFront();
  const toolCard = `[data-request-id="${requestId}"]`;
  await page.waitForSelector(toolCard);
  assert.notEqual(await page.$(".chat .recording-result"), null);
  assert.equal(await page.$eval(`${toolCard} .request-brief`, (node) => node.textContent), mcpGoal);
  assert.equal(await page.$(`${toolCard} details[open]`), null, "The app's brief starts closed");
  await assertInboxOnly(requestId);
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(toolCard);
  await assertInboxOnly(requestId);
  await screenshotUi("mcp-request-in-chat.png");
  await captureMatrix("chat-tool-request", [320, 390, 700]);
  // Cancel keeps the current thread. Only an explicit new chat returns to the welcome.
  report.agentPhase = "mcp-welcome";
  await clickButton(en.newChat);
  await page.waitForSelector(".new-chat[open]");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".new-chat[open]", { hidden: true });
  assert(await page.$(".chat .recording-result"));
  await clickButton(en.newChat);
  await page.click('[data-action="confirm-new-chat"]');
  const welcomeCard = `.welcome ${toolCard}`;
  await page.waitForSelector(welcomeCard);
  assert.equal(await page.$(".chat .recording-result"), null);
  await assertToolCardChoices(welcomeCard);
  await assertInboxOnly(requestId);
  await screenshotUi("mcp-request-in-welcome.png");
  await captureMatrix("chat-welcome-tool-request", [320, 390, 700]);
  report.agentPhase = "mcp-plan";
  await tap(`${welcomeCard} .actions button:first-child`);
  const mcpPlanning = await nextModelRequest();
  await page.waitForSelector(".app-request:not(.welcome .app-request)");
  assert.equal(
    await page.$(".message.user"),
    null,
    "The app's brief never reads as the user's message",
  );
  assert(mcpPlanning.includes(mcpGoal));
  assert(mcpPlanning.includes(mcpInstructions));
  await modelReply("submit_plan", {
    title: "Local start page for a coding tool",
    steps: ["Show the local start page"],
    sites: [],
  });
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)', {
    timeout: WAIT_MS,
  });
  const approvalStatus = await mcp.waitFor(requestId, (value) => value.state === "approval");
  assert(approvalStatus.runId);
  assert.equal(approvalStatus.recordingId, undefined);
  assert.equal((await recordingRows()).length, recordingsBeforeMcp.length);
  report.agentPhase = "mcp-record";
  await startRecording();
  body = await nextModelRequest();
  assert.equal(new URL(lastPage(body).url).pathname, "/start");
  await page.waitForSelector(".live-bar .state.recording");
  const mcpSource = (await browser.pages()).find((tab) => tab.url() === `${TABS_ORIGIN}/start`);
  assert(mcpSource, "The MCP recording window did not open");
  await showCapturedFixture(mcpSource);
  await modelReply("done", {
    message: "The local start page is visible. No live account was changed.",
    step: 1,
  });
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  await assertFixtureDetached("coding-tool run");

  report.agentPhase = "mcp-export-consent";
  const completeStatus = await mcp.waitFor(requestId, (value) => value.state === "complete");
  assert.equal(completeStatus.runId, approvalStatus.runId);
  assert.equal(completeStatus.recordingId, approvalStatus.runId);
  const completedRun = z
    .object({
      id: z.uuid(),
      recordingId: z.uuid(),
      mcpRequestId: z.uuid(),
      status: z.literal("complete"),
    })
    .parse(await agentRun());
  assert.equal(completedRun.mcpRequestId, requestId);
  assert.equal(completedRun.recordingId, completeStatus.recordingId);
  assert.equal(completeStatus.exportAllowed, false);
  assert.equal((await mcp.call("save_recording", { requestId })).state, "needs_user");
  await mcp.assertNothingExported();
  /** The finished run's video as the chat plays it: its size, checksum and type. */
  async function chatPreviewMedia() {
    await tap('.chat .recording-result [data-action="preview"]');
    await page.waitForFunction(
      () => {
        const video = document.querySelector<HTMLVideoElement>(
          ".chat .recording-result video[controls]",
        );
        return !!video && video.readyState >= 2 && video.videoWidth > 0;
      },
      { timeout: WAIT_MS },
    );
    return z
      .object({
        bytes: z.number().int().positive(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        mimeType: z.string(),
      })
      .parse(
        await page.$eval(".chat .recording-result video[controls]", async (video) => {
          if (!(video instanceof HTMLVideoElement)) throw new Error("The preview is missing");
          const response = await fetch(video.currentSrc || video.src);
          const bytes = await response.arrayBuffer();
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
          return {
            bytes: bytes.byteLength,
            sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
            mimeType: response.headers.get("content-type"),
          };
        }),
      );
  }
  const sourceMedia = await chatPreviewMedia();
  await page.goto(extensionUrl("library.html#settings/mcp"));
  const consentRow = `.request-row:has([aria-describedby="export-help-${requestId}"])`;
  await page.waitForSelector(`${consentRow} input[type='checkbox']:not(:disabled)`);
  assert.equal(
    await page.$eval(`${consentRow} .export-consent code`, (code) => code.textContent),
    mcp.outputDirectory,
  );
  assert.equal(
    await page.$eval(
      `${consentRow} input[type='checkbox']`,
      (input) => input instanceof HTMLInputElement && input.checked,
    ),
    false,
  );
  await screenshotUi("mcp-export-needs-consent.png");
  await captureMatrix("tool-export-consent", [390, 1440]);
  await page.click(`${consentRow} input[type='checkbox']`);
  await mcp.waitFor(requestId, (value) => value.exportAllowed === true);
  await screenshotUi("mcp-export-allowed.png");
  assert.equal((await mcp.call("save_recording", { requestId })).state, "saving");
  const artifact = await mcp.verifyArtifact(requestId, sourceMedia);
  await waitForText(mcpEn.exportSaved);
  await screenshotUi("mcp-export-saved.png");
  mcp.assertNoSecrets(modelRequests);
  report.mcp = {
    cli: "apps/mcp/src/index.ts via official MCP Client and StdioClientTransport",
    nativeWebSocket: true,
    canonicalExtensionId: EXTENSION_ID,
    stateDir: mcp.stateDir,
    toolsLog: resolve(cache, "mcp-tools.json"),
    stderrLog: mcp.logPath,
    requestId,
    runId: completedRun.id,
    inboxOnlyBeforeUserPlanning: true,
    cancelledBeforePlanning: true,
    declinedFromChat: true,
    requestShownBelowFinishedChat: true,
    requestShownInWelcome: true,
    requestPersistedAfterReload: true,
    completedVideoRequiredSeparateFolderConsent: true,
    noExportBeforeConsent: true,
    noSecretInModelPayloadsOrToolOutputs: true,
    artifact,
    sourcePreview: sourceMedia,
    actualRecorderAndPlayablePreview: true,
    idempotentSave: true,
  };

  // ---------- An AI app records with no click ----------
  // Nobody clicked Enarro's button on this site. One continuous screencast follows the run's tabs.
  report.agentPhase = "mcp-unattended-switch";
  await page.goto(extensionUrl("library.html#settings/mcp"));
  await page.waitForSelector("#mcp-autonomous:not(:checked):not(:disabled)");
  await page.click("#mcp-autonomous");
  await page.waitForSelector("#mcp-autonomous:checked:not(:disabled)");
  await waitForText(mcpEn.allSites);
  await screenshotUi("mcp-autonomous.png");
  await captureMatrix("settings-mcp-autonomous", [390, 1440]);

  // A site Chrome has not allowed: the request waits, and the AI app hears which site.
  report.agentPhase = "mcp-unattended-site-access";
  await worker.evaluate(() => {
    const allowed = chrome.permissions.contains.bind(chrome.permissions);
    Reflect.set(globalThis, "enarroAllowed", allowed);
    chrome.permissions.contains = ({ origins = [] }) =>
      origins.includes("http://127.0.0.1/*") ? Promise.resolve(false) : allowed({ origins });
  });
  const heldRequest = await mcp.call("request_recording", {
    goal: "Wait for the user to allow a site.",
    site: `${TABS_ORIGIN}/start`,
  });
  const heldId = z.uuid().parse(heldRequest.requestId);
  const heldHost = new URL(TABS_ORIGIN).host;
  const held = await mcp.waitFor(heldId, (value) => String(value.message).includes(heldHost));
  assert.equal(held.state, "awaiting_user");
  assert.equal(held.runId, undefined);
  await waitForText(mcpEn.allowSites_one.replace("{{sites}}", heldHost));
  await screenshotUi("mcp-unattended-site-access.png");
  assert.equal((await mcp.call("stop", { requestId: heldId })).stopRequested, true);
  await mcp.waitFor(heldId, (value) => value.state === "stopped");
  await worker.evaluate(() => {
    // The fake grants from installNetwork, put back as they were.
    chrome.permissions.contains = Reflect.get(
      globalThis,
      "enarroAllowed",
    ) as typeof chrome.permissions.contains;
  });

  report.agentPhase = "mcp-unattended";
  const modelCountBeforeUnattended = await modelRequestCount();
  const recordingsBeforeUnattended = (await recordingRows()).length;
  await worker.evaluate(() => {
    const frames: number[] = [];
    Reflect.set(globalThis, "enarroScreencastFrames", frames);
    chrome.debugger.onEvent.addListener((_source, method) => {
      if (method === "Page.screencastFrame") frames.push(Date.now());
    });
  });
  const unattendedRequest = await mcp.call("request_recording", {
    goal: "Show both tabs without anyone clicking.",
    site: `${TABS_ORIGIN}/tabs`,
    title: "Two tabs, one take",
    steps: ["Show the calendar", "Open a tab on the sign-in page", "Go back to the first tab"],
  });
  const unattendedId = z.uuid().parse(unattendedRequest.requestId);
  // No click: the caller's steps replace planning, and Enarro presses Start itself.
  body = await nextModelRequest();
  assert.equal(await modelRequestCount(), modelCountBeforeUnattended + 1);
  assert.equal(new URL(lastPage(body).url).pathname, "/tabs");
  const unattendedRun = z
    .object({ id: z.uuid(), mcpRequestId: z.uuid(), status: z.literal("running") })
    .parse(await agentRun());
  assert.equal(unattendedRun.mcpRequestId, unattendedId);
  const runningStatus = await mcp.call("get_status", { requestId: unattendedId });
  assert.equal(runningStatus.state, "running");
  assert.match(String(runningStatus.message), /^Recording\./);
  const dwell = () => new Promise((resolve) => setTimeout(resolve, 2_000));
  await dwell();
  await modelReply("open_tab", { url: `${TABS_ORIGIN}/tabs/sign-in`, step: 2 });
  const openPage = lastPage(await nextModelRequest());
  assert.equal(new URL(openPage.url).pathname, "/tabs/sign-in");
  assert.equal(openPage.tabs?.find((tab) => tab.current)?.tab, 2);
  await dwell();
  await modelReply("switch_tab", { tab: 1, step: 3 });
  const returned = lastPage(await nextModelRequest());
  assert.equal(new URL(returned.url).pathname, "/tabs");
  assert.equal(returned.tabs?.find((tab) => tab.current)?.tab, 1);
  await dwell();
  assert.equal(
    (await browser.pages()).some((item) => item.url().startsWith(extensionUrl("capture.html?"))),
    false,
  );
  await modelReply("done", { message: "Both tabs were visible. Nobody had to click.", step: 3 });
  const unattendedDone = await mcp.waitFor(
    unattendedId,
    (value) => value.state === "complete" && value.exportAllowed === true,
  );
  const unattendedRecording = (await recordingRows()).find(
    (item) => item.id === unattendedDone.recordingId,
  );
  assert.equal(unattendedRecording?.status, "complete");
  assert.equal(unattendedRecording.source, "tab");
  assert.equal((await recordingRows()).length, recordingsBeforeUnattended + 1);
  // save_recording needs no prompt with the switch on.
  assert.equal((await mcp.call("save_recording", { requestId: unattendedId })).state, "saving");
  // Enarro brought the recorded tab to the front; Chrome barely paints the panel's tab behind it.
  await page.bringToFront();
  await page.goto(extensionUrl("sidepanel.html#chat"));
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  const unattendedMedia = await chatPreviewMedia();
  const unattendedArtifact = await mcp.verifyArtifact(unattendedId, unattendedMedia);
  const screencastFrames = z
    .array(z.number())
    .parse(await worker.evaluate((): unknown => Reflect.get(globalThis, "enarroScreencastFrames")));
  const engine = await measureVideo(await readFile(unattendedArtifact.path));
  assert(screencastFrames.length > 0, "Chrome sent no screencast frame");
  assert(engine.fps >= 5, `The screencast video ran at ${engine.fps} fps`);
  // Seek in the saved take using the journal times. The two fixture pages have different
  // background colors, so the saved file must show the first page, the second, then the first.
  // A busy computer opens a tab slowly, so each page counts from the end of the action.
  const journal = await journalRows(unattendedRecording.id);
  const opened = journal.find((entry) => entry.kind === "navigate" && entry.planStep === 2);
  const switched = journal.find((entry) => entry.kind === "switch" && entry.planStep === 3);
  assert(opened && switched);
  assert(opened.atMs < switched.atMs && switched.atMs / 1_000 < engine.seconds);
  const at = [
    opened.atMs / 2,
    (opened.atMs + opened.durationMs + switched.atMs) / 2,
    (switched.atMs + switched.durationMs + engine.seconds * 1_000) / 2,
  ];
  const colors = await page.$eval(
    ".chat .recording-result video[controls]",
    async (video, times) => {
      if (!(video instanceof HTMLVideoElement)) throw new Error("The preview is missing");
      video.pause();
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("No frame canvas");
      const pixels: number[][] = [];
      for (const ms of times) {
        await new Promise<void>((resolve) => {
          video.addEventListener("seeked", () => resolve(), { once: true });
          video.currentTime = ms / 1_000;
        });
        ctx.drawImage(video, 0, 0);
        pixels.push(
          Array.from(
            ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height * 0.87), 1, 1)
              .data,
          ),
        );
      }
      return pixels;
    },
    at,
  );
  const red = (pixel?: number[]) => (pixel?.[0] ?? 0) - (pixel?.[2] ?? 0);
  assert(
    red(colors[0]) > 30 && red(colors[1]) < -40 && red(colors[2]) > 30,
    `Unexpected video colors: ${JSON.stringify(colors)}`,
  );
  // A later request from the same client starts on the same owned tab. A tab put in that window
  // without Enarro's ownership is neither the starting tab nor one the recorder follows.
  const unattendedTabId = z.number().parse(unattendedRecording.tabId);
  const secondTabUrl = `${TABS_ORIGIN}/tabs/sign-in`;
  const idsOnSecondPage = () =>
    worker.evaluate(
      async (url) => (await chrome.tabs.query({ url })).map(({ id }) => id),
      secondTabUrl,
    );
  const originalSecondTab = z.tuple([z.number()]).parse(await idsOnSecondPage());
  const otherTab = z.object({ id: z.number(), windowId: z.number() }).parse(
    await worker.evaluate(
      async (id, url) => {
        const home = await chrome.tabs.get(id);
        return chrome.tabs.create({ windowId: home.windowId, url, active: false });
      },
      unattendedTabId,
      `${TABS_ORIGIN}/tabs/connected`,
    ),
  );
  const retry = await mcp.call("request_recording", {
    goal: "Record the calendar again from the same tab.",
    site: `${TABS_ORIGIN}/tabs`,
    title: "Another take of the calendar",
    steps: ["Show the calendar again", "Open a tab on the sign-in page"],
  });
  const retryId = z.uuid().parse(retry.requestId);
  assert.equal(lastPage(await nextModelRequest()).tabs, undefined);
  assert.equal((await agentRun())?.tabId, unattendedTabId);
  await dwell();
  await modelReply("open_tab", { url: secondTabUrl, step: 2 });
  assert.equal(lastPage(await nextModelRequest()).url, secondTabUrl);
  assert.deepEqual(await idsOnSecondPage(), originalSecondTab);
  await dwell();
  await modelReply("done", { message: "The sign-in is visible again." });
  await mcp.waitFor(retryId, (value) => value.state === "complete");
  const untouched = z
    .object({ url: z.string(), windowId: z.number() })
    .parse(await worker.evaluate((id) => chrome.tabs.get(id), otherTab.id));
  assert.equal(untouched.url, `${TABS_ORIGIN}/tabs/connected`);
  assert.equal(untouched.windowId, otherTab.windowId);
  report.mcpUnattended = {
    requestId: unattendedId,
    runId: unattendedRun.id,
    site: TABS_ORIGIN,
    toolbarClickedOnSite: false,
    planningModelCalls: 0,
    clicksInEnarro: 0,
    exportWithoutPrompt: true,
    artifact: unattendedArtifact,
    engine,
    screencastFramesFromChrome: screencastFrames.length,
    nativeTabMedia,
    journalSampleTimesMs: at,
    decodedColors: colors,
    pickerOpened: false,
    reusedTab: unattendedTabId,
    untouchedUserTab: otherTab.id,
    siteAccessHold: { requestId: heldId, message: held.message },
  };
  for (const open of await browser.pages())
    if (open.url().startsWith(TABS_ORIGIN)) await open.close();
  // The native saved-password sheet swallows pointer input but the page still answers reads.
  report.agentPhase = "mcp-browser-dialog";
  await setLanguage("en");
  const dialogUrl = `${TABS_ORIGIN}/browser-dialog`;
  const passwords = await browser.newPage();
  await passwords.goto("chrome://password-manager/passwords");
  // This Chrome-internal helper is only for the disposable proof profile. The extension never
  // reads or changes the browser's passwords or presses any button in the chooser.
  for (const username of ["fixture-a@example.test", "fixture-b@example.test"]) {
    assert.equal(
      await passwords.evaluate(`new Promise((resolve) => chrome.passwordsPrivate.addPassword({
        url: ${JSON.stringify(dialogUrl)}, username: ${JSON.stringify(username)},
        password: "fixture-only", note: "", useAccountStore: false,
      }, () => resolve(chrome.runtime.lastError?.message ?? "saved")))`),
      "saved",
    );
  }
  await passwords.close();
  const dialogSeed = await browser.newPage();
  await dialogSeed.goto(dialogUrl);
  // The optional request must show a chooser, not auto-sign in. Leave only the run's own tab open.
  await dialogSeed.evaluate(() => navigator.credentials.preventSilentAccess());
  await dialogSeed.close();
  await worker.evaluate(() => {
    const notices: { id: string; message: string }[] = [];
    Reflect.set(globalThis, "enarroDialogNotices", notices);
    Reflect.set(globalThis, "enarroNativeNotify", chrome.notifications.create);
    Reflect.set(chrome.notifications, "create", (id: string, options: { message: string }) => {
      notices.push({ id, message: options.message });
      return Promise.resolve(id);
    });
  });
  // Keep the panel open across the takeover; a reload would hide missed status updates.
  await page.goto(extensionUrl("sidepanel.html#chat"));
  const dialogRequest = await mcp.call("request_recording", {
    goal: "Show the local page after sign-in.",
    site: dialogUrl,
    title: "Show the local page",
    setupSteps: ["Prepare the test sign-in"],
    steps: ["Show the page"],
  });
  const dialogId = z.uuid().parse(dialogRequest.requestId);
  await mcp.waitFor(dialogId, (value) => value.state === "approval");
  await page.bringToFront();
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  await tap('[data-action="start-recording"]');
  const dialogTarget = await browser.waitForTarget((item) => item.url() === dialogUrl);
  const dialogTab = await dialogTarget.page();
  if (!dialogTab) throw new Error("The browser dialog fixture did not open.");
  // Only a click that may send, pay or delete checks that the pointer reached the page.
  const before = lastPage(await nextModelRequest()).controls.find(
    (item) => item.name === "Send the test form",
  );
  assert(before);
  await modelReply("click", { ref: before.ref, step: 1 });
  const clickCount = () => dialogTab.evaluate(() => sessionStorage.getItem("page-clicks"));
  const login = lastPage(await nextModelRequest()).controls.find(
    (item) => item.name === "Open saved logins",
  );
  assert(login);
  assert.equal(await clickCount(), "1", "The click before the prompt did not reach the page");
  await modelReply("click", { ref: login.ref, step: 1 });
  await dialogTab.waitForSelector('[data-state="pending"]');
  const after = lastPage(await nextModelRequest()).controls.find(
    (item) => item.name === "Send the test form",
  );
  assert(after);
  await modelReply("click", { ref: after.ref, step: 1 });
  const handoff = await mcp.waitFor(dialogId, (value) => value.state === "takeover");
  assert.match(String(handoff.message), /click didn't go through.*Nothing is recorded yet/);
  const dialogRun = await waitForRun("takeover");
  assert.deepEqual(dialogRun.notice, { kind: "browser-input-blocked", tabId: dialogRun.tabId });
  assert.equal(await clickCount(), "1", "The click behind the prompt reached the page");
  await worker.evaluate(
    async (id: string, message: string) => {
      for (let tries = 0; tries < 100; tries++) {
        const notices: unknown = Reflect.get(globalThis, "enarroDialogNotices");
        if (
          Array.isArray(notices) &&
          notices.some(
            (notice: unknown) =>
              notice !== null &&
              typeof notice === "object" &&
              Reflect.get(notice, "id") === id &&
              Reflect.get(notice, "message") === message,
          )
        )
          return;
        await new Promise((done) => setTimeout(done, 50));
      }
      throw new Error("The browser prompt notification did not appear.");
    },
    `enarro-mcp:prompt:${dialogId}`,
    mcpEn.noticeBrowserInputBlockedBody,
  );
  await page.bringToFront();
  await waitForText(en.takeoverBrowserInputBlocked);
  await screenshotUi("mcp-browser-dialog.png");
  await mcp.call("stop", { requestId: dialogId });
  await mcp.waitFor(dialogId, (value) => value.state === "stopped");
  await worker.evaluate(() => {
    Reflect.set(chrome.notifications, "create", Reflect.get(globalThis, "enarroNativeNotify"));
  });
  await dialogTab.close();
  report.browserDialog = {
    notice: "browser-input-blocked",
    message: handoff.message,
    notification: true,
  };

  // A screen recording opens the run in a new window, on a tab nobody clicked Enarro's button
  // in, so only Chrome's site access lets Enarro read it. The proof's copy grants 127.0.0.1.
  await selectFixture(TABS_ORIGIN);

  async function openNewVideoInput(): Promise<void> {
    await page.goto(extensionUrl("sidepanel.html#chat"));
    const ready = await page
      .waitForSelector('#chat-input:not(:disabled), [data-action="new-video"]:not(:disabled)')
      .catch(() => null);
    if (ready && (await page.$("#chat-input:not(:disabled)")) === null) {
      await page.click('[data-action="new-video"]');
      await page.waitForSelector(".new-chat[open]");
      await page.click('[data-action="confirm-new-chat"]');
    }
    await page.waitForSelector("#chat-input:not(:disabled)");
  }

  // ---------- Screen recording for an AI run ----------
  async function planScreenRun(goalText: string): Promise<Page> {
    await openNewVideoInput();
    await replaceText("#chat-input", goalText);
    await page.click(".composer button.send");
    await nextModelRequest();
    await modelReply("submit_plan", {
      title: "Local result page on screen",
      steps: ["Record the local result page"],
      sites: [],
    });
    await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
    await tap('.start-panel[data-status="approval"] label:has(input[value="display"])');
    await tap('[data-action="start-recording"]');
    const target = await browser.waitForTarget((item) =>
      item.url().startsWith(extensionUrl("capture.html?recording=")),
    );
    const opened = await target.page();
    if (!opened) throw new Error("The screen picker page did not open");
    watchErrors(opened);
    await opened.waitForSelector('.display-status [data-action="start"]');
    return opened;
  }

  // Stop while a simulated source picker is still open. The old sharing tab closes before
  // its picker can return, and the library has no recording for that run.
  report.agentPhase = "stop-while-picker-open";
  const delayedPage = await planScreenRun("Record the local result page on screen.");
  const cancelledId = z.uuid().parse(new URL(delayedPage.url()).searchParams.get("recording"));
  await delayedPage.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable: true,
      value: () => new Promise<MediaStream>(() => undefined),
    });
  });
  await delayedPage.bringToFront();
  await delayedPage.click('.display-status [data-action="start"]');
  await page.bringToFront();
  await page.waitForSelector('.card [data-action="stop-run"]:not(:disabled)');
  await page.waitForSelector('[data-action="go-to-sharing"]:not(:disabled)');
  await waitForText(mcpEn.pickWindowHeading);
  await tap('[data-action="go-to-sharing"]');
  const captureTabId = await delayedPage.evaluate(async () => (await chrome.tabs.getCurrent())?.id);
  assert(captureTabId !== undefined);
  await worker.evaluate(async (tabId) => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.active) throw new Error("Open sharing tab didn't make the sharing tab active");
  }, captureTabId);
  await page.bringToFront();
  await captureMatrix("chat-starting-screen", [320, 390, 700]);
  const closedBeforePickerReturned = new Promise<void>((resolve) =>
    delayedPage.once("close", resolve),
  );
  await tap('.card [data-action="stop-run"]');
  await waitForRun("stopped");
  await closedBeforePickerReturned;
  await waitForText(en.noVideoForChat);
  await assertFixtureDetached("stop before the screen picker returned");
  if ((await recordingRows()).some((row) => row.id === cancelledId))
    throw new Error("A stopped run started a late screen recording");
  report.pendingDisplayStop = {
    source: "pending synthetic picker, not a native picker",
    stopShownWhileCameraStarts: true,
    sharingTabClosed: true,
    recordingCreated: false,
  };

  report.agentPhase = "stop-with-slow-finalization";
  const savingCapture = await planScreenRun("Record the local result page and stop early.");
  await savingCapture.evaluate(installSyntheticDisplay);
  await savingCapture.evaluate(holdDisplayPicker);
  await savingCapture.evaluate(delayEncoderStop);
  await savingCapture.bringToFront();
  await savingCapture.click('.display-status [data-action="start"]');
  await setLanguage("es");
  await savingCapture.waitForFunction(() => document.documentElement.lang === "es");
  await savingCapture.evaluate("enarroResolveLanguagePicker()");
  await nextModelRequest();
  const aiDisplayId = z.uuid().parse(new URL(savingCapture.url()).searchParams.get("recording"));
  assert.equal((await recordingRows()).find((row) => row.id === aiDisplayId)?.language, "en");
  await setLanguage("en");
  report.aiDisplayLanguage = {
    frozenAtPlan: "en",
    interfaceChangedWhilePickerPending: "es",
    savedLanguage: "en",
  };
  await page.bringToFront();
  await page.waitForSelector(".live-bar .state.recording");
  await page.click('.live-bar [data-action="stop-run"]');
  await waitForRun("stopped");
  const assertSaving = async () => {
    await page.waitForSelector('.live-bar [data-action="stop-run"]:disabled');
    assert.equal(await page.$(".live-bar .state.recording"), null);
    assert.equal(
      await page.$eval(".live-bar [role='status']", (node) => node.textContent),
      en.savingRecording,
    );
    assert.equal(await page.$('[data-action="start-recording"], .recording-result'), null);
    assert(
      (
        await page.$$eval(".live-bar button", (buttons) =>
          buttons.map((item) => item.textContent.trim()),
        )
      ).every((label) => label === en.saving),
      "Saving leaves no Take over or second Stop",
    );
  };
  await assertSaving();
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".live-bar");
  await assertSaving();
  await captureMatrix("agent-saving", [320, 390, 700]);
  const sharingClosed = new Promise<void>((resolve) => savingCapture.once("close", resolve));
  await savingCapture.evaluate("enarroFinishEncoderStop()");
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  await assertFixtureDetached("stop while saving a screen recording");
  assert.equal(await page.$(".agent-report-label, .agent-report"), null);
  // Clear the aborted fake HTTP response without applying its now-stale model result.
  await modelReply("done", {
    message: "This late fake response must not become a report.",
    step: 1,
  });
  await captureMatrix("agent-stopped-result", [320, 390, 700]);
  assert.equal(await page.$(".agent-report-label, .agent-report"), null);
  report.agentFinalization = {
    realRecorderWithDelayedNativeStop: true,
    savingUntilFinalMediaOutcome: true,
    savingRestoredAfterPanelReload: true,
    noSecondStopOrTakeoverWhileSaving: true,
    noInventedReportForStoppedRun: true,
    savedVideoAvailable: true,
  };
  await page.goto(extensionUrl(`library.html#recording/stopped-fixture~${aiDisplayId}`));
  await page.waitForSelector(".recording-detail .saved-chat summary");
  await page.click(".recording-detail .saved-chat summary");
  await page.waitForSelector(".saved-chat[open] .bubble", { visible: true });
  assert.equal(await page.$(".agent-report"), null);
  await captureMatrix("stopped-recording-detail", [390, 1440]);
  await sharingClosed;

  // ---------- Steps before recording ----------
  // The plan prepares the page first, off camera. Nothing records until the setup is done; then
  // the sharing page opens in the person's window, and the run's window holds only its own tab.
  report.agentPhase = "setup-steps";
  await selectFixture(TABS_ORIGIN);
  await openNewVideoInput();
  await replaceText("#chat-input", "Open the walkthrough off camera, then record the result.");
  await page.click(".composer button.send");
  await nextModelRequest();
  const setupSteps = ["Start the walkthrough"];
  await modelReply("submit_plan", {
    title: "The result after the walkthrough",
    setup: setupSteps,
    steps: ["Show the result"],
    sites: [],
  });
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  assert.deepEqual(
    await page.$$eval(
      '.composer .run-plan[data-status="approval"] [data-part="setup"][open] .plan-steps li span[lang]',
      (items) => items.map((item) => item.textContent),
    ),
    setupSteps,
  );
  await tap('.start-panel[data-status="approval"] label:has(input[value="display"])');
  const recordingsBeforeSetup = (await recordingRows()).length;
  await tap('[data-action="start-recording"]');
  const setupBody = await nextModelRequest();
  assert(setupBody.includes(SETUP_STAGE_RULE), "The model was not told it does the setup first");
  const preparingRun = z
    .object({
      id: z.uuid(),
      tabId: z.number(),
      status: z.literal("running"),
      preparing: z.literal(true),
      recordingId: z.null(),
    })
    .parse(await agentRun());
  const runWindow = async () =>
    z
      .object({ run: z.array(z.string()), capture: z.number().optional(), window: z.number() })
      .parse(
        await worker.evaluate(async (tabId) => {
          const tab = await chrome.tabs.get(tabId);
          const all = await chrome.tabs.query({});
          return {
            window: tab.windowId,
            run: all.filter((item) => item.windowId === tab.windowId).map((item) => item.url ?? ""),
            capture: all.find((item) => item.url?.includes("/capture.html"))?.windowId,
          };
        }, preparingRun.tabId),
      );
  const preparingWindow = await runWindow();
  assert.deepEqual(preparingWindow.run, [`${TABS_ORIGIN}/start`]);
  assert.equal(preparingWindow.capture, undefined, "The sharing page opened before the setup");
  assert.equal((await recordingRows()).length, recordingsBeforeSetup);
  await page.bringToFront();
  await page.waitForSelector(".live-bar .state.standby");
  await waitForText(en.preparingHeading);
  await captureMatrix("setup-preparing", [320, 390]);
  const walkthrough = lastPage(setupBody).controls.find(
    (item) => item.name === "Start the walkthrough",
  );
  assert(walkthrough, "The setup could not see the walkthrough's button");
  await modelReply("click", { ref: walkthrough.ref, step: 1 });
  await nextModelRequest();
  await assertPlanCursor(1, setupSteps, [], "setup");
  const setupReport = "The walkthrough is open.";
  await modelReply("done", { message: setupReport, completedStep: 1 });
  const setupCaptureTarget = await browser.waitForTarget((item) =>
    item.url().startsWith(extensionUrl(`capture.html?recording=${preparingRun.id}`)),
  );
  const setupCapture = await setupCaptureTarget.page();
  if (!setupCapture) throw new Error("The screen picker page did not open after the setup");
  watchErrors(setupCapture);
  const pickingWindow = await runWindow();
  assert(
    pickingWindow.capture !== undefined && pickingWindow.capture !== pickingWindow.window,
    "The sharing page opened inside the run's window",
  );
  await setupCapture.waitForSelector('.display-status [data-action="start"]');
  assert.equal(new URL(setupCapture.url()).searchParams.get("surface"), "window");
  await waitForText(filled(en.surfaceRunWindow, { site: new URL(TABS_ORIGIN).host }), setupCapture);
  await setupCapture.evaluate(installSyntheticDisplay);
  await setupCapture.bringToFront();
  await setupCapture.click('.display-status [data-action="start"]');
  await page.bringToFront();
  const recordedBody = await nextModelRequest();
  assert(recordedBody.includes(SETUP_DONE), "The model was not told the recording runs now");
  assert(recordedBody.includes(setupReport), "The steps did not hear what the setup did");
  // The setup's done reports its own step 1, not step 1 of the newly opened video list.
  await page.waitForSelector('.composer .run-plan [data-phase="plan"] [data-part="plan"][open]');
  assert.deepEqual(
    await page.$$eval(".composer .run-plan .plan-phase", (parts) =>
      parts.map((part) => ({
        part: part.getAttribute("data-part"),
        open: part.hasAttribute("open"),
        done: part.querySelector(".plan-step-check")?.getAttribute("data-done"),
      })),
    ),
    [
      { part: "setup", open: false, done: "true" },
      { part: "plan", open: true, done: "false" },
    ],
  );
  const setupRecordingStarted = Date.now();
  for (;;) {
    const row = (await recordingRows()).find((item) => item.id === preparingRun.id);
    if ((row?.bytes ?? 0) > 0 && Date.now() - setupRecordingStarted > 2_000) break;
    if (Date.now() - setupRecordingStarted > 20_000)
      throw new Error("The recording after the setup saved no video data");
    await new Promise((done) => setTimeout(done, 250));
  }
  const setupSharingClosed = new Promise<void>((resolve) => setupCapture.once("close", resolve));
  await modelReply("done", { message: "The result is visible.", completedStep: 1 });
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  assert.deepEqual((await agentRun())?.completedSteps, { setup: [1], plan: [1] });
  assert.equal((await recordingRows()).length, recordingsBeforeSetup + 1);
  const setupJournal = await journalRows(preparingRun.id);
  assert.equal(
    setupJournal.some((entry) => entry.label === "Start the walkthrough"),
    false,
    "A setup step reached the video's log",
  );
  await assertFixtureDetached("setup steps");
  report.setupSteps = {
    source: "synthetic window stream, not a native picker",
    modelToldSetupFirst: true,
    runWindowHeldOnlyItsTab: true,
    nothingRecordedDuringSetup: true,
    sharingPageAfterSetupInPersonsWindow: true,
    sharingPageNamesRunWindow: true,
    stepsHeardSetupReport: true,
    setupStepNotInJournal: true,
  };
  await setupSharingClosed;

  // ---------- A site opens a sign-in tab ----------
  // The browser reports a popup, not which exact tab is safe to adopt. The popup stays outside
  // tab capture, and the person can complete the sign-in and give control back.
  report.agentPhase = "site-popup-handoff";
  await fixture.goto(`${TABS_ORIGIN}/tabs`, { waitUntil: "load" });
  await fixture.bringToFront();
  await extension.triggerAction(fixture);
  await page.bringToFront();
  await page.evaluate("chrome.sidePanel.setOptions({ enabled: false })");
  await openNewVideoInput();
  await replaceText("#chat-input", "Connect the test calendar, then show the first tab again.");
  await page.click(".composer button.send");
  await nextModelRequest();
  const tabsTitle = "Connect the test calendar";
  await modelReply("submit_plan", {
    title: tabsTitle,
    steps: ["Open the sign-in", "Allow access", "Go back to the first tab"],
    sites: [],
    opens: "tab",
    // Granting the calendar access acts on the person's behalf, so the plan names it.
    consequentialSteps: [2],
  });
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  assert.deepEqual((await approvalPlan(page)).onYourBehalf, [2]);
  // The plan opens a tab: the default records the pages without a source picker.
  assert.equal(
    await page.$eval(
      '.start-panel[data-status="approval"] input[value="tab"]',
      (input) => input instanceof HTMLInputElement && input.checked,
    ),
    true,
  );
  await waitForText(en.videoTabsHint);
  const shotDir = resolve(homedir(), ".cache/enarro/run-tabs/shots");
  await mkdir(shotDir, { recursive: true, mode: 0o700 });
  const panelViewport = page.viewport();
  for (const language of ["en", "pt-BR"] as const) {
    await setLanguage(language);
    await waitForText(language === "en" ? en.videoTabsHint : ptBR.videoTabsHint);
    for (const [width, height] of [
      [420, 800],
      [320, 600],
    ] as const) {
      await page.setViewport({ width, height });
      await settle(page);
      await page.screenshot({
        path: resolve(shotDir, `plan-tabs-${language}-${width}x${height}.png`),
      });
    }
  }
  if (panelViewport) await page.setViewport(panelViewport);
  await setLanguage("en");
  await tap('[data-action="start-recording"]');

  const firstTab = lastPage(await nextModelRequest());
  assert.equal(new URL(firstTab.url).pathname, "/tabs");
  // One tab: no tab list, so a one-tab run stays small.
  assert.equal(firstTab.tabs, undefined);
  const connect = firstTab.controls.find((item) => item.name === "Connect calendar");
  assert(connect, "The agent could not observe the link that opens the new tab");
  // Open an unrelated same-site tab during the click, with the same tab-strip opener. That hint
  // and timing cannot make it part of the run. The true popup is also not a recording source.
  await worker.evaluate((url) => {
    const send = chrome.debugger.sendCommand.bind(chrome.debugger);
    const casts: number[] = [];
    Reflect.set(globalThis, "enarroTabProvenance", { casts, userTab: null });
    let inserted = false;
    Reflect.set(
      chrome.debugger,
      "sendCommand",
      async (
        source: chrome.debugger.Debuggee,
        method: string,
        params?: Record<string, unknown>,
      ) => {
        if (method === "Page.startScreencast" && source.tabId !== undefined)
          casts.push(source.tabId);
        if (
          !inserted &&
          source.tabId !== undefined &&
          method === "Input.dispatchMouseEvent" &&
          Reflect.get(params ?? {}, "type") === "mouseReleased"
        ) {
          inserted = true;
          // The previous display test may leave another window focused. Chrome only accepts
          // an opener in the same window as the tab being created.
          const { windowId } = await chrome.tabs.get(source.tabId);
          const tab = await chrome.tabs.create({
            url,
            windowId,
            openerTabId: source.tabId,
            active: false,
          });
          Reflect.set(globalThis, "enarroTabProvenance", { casts, userTab: tab.id });
        }
        return send(source, method, params);
      },
    );
    Reflect.set(globalThis, "enarroBeforeTabProvenance", send);
  }, `${TABS_ORIGIN}/tabs/connected?unowned=1`);
  // The approved plan is the permission: opening the sign-in needs no card.
  await modelReply("click", { ref: connect.ref, step: 1 });

  await waitForRun("takeover");
  await page.bringToFront();
  await waitForText(en.tabNoticeOther);
  const signIn = await (
    await browser.waitForTarget((target) => target.url() === `${TABS_ORIGIN}/tabs/sign-in`)
  ).page();
  assert(signIn, "The site's sign-in popup did not open");
  await signIn.bringToFront();
  await signIn.click('a[href^="/tabs/callback"]');
  await signIn.waitForFunction(() => location.pathname === "/tabs/connected");
  await page.bringToFront();
  await clickButton(en.giveBack);
  const backPage = lastPage(await nextModelRequest());
  assert.equal(new URL(backPage.url).pathname, "/tabs");
  assert.equal(backPage.tabs, undefined);
  await modelReply("done", {
    message: "The user completed sign-in. The popup is not in the video.",
    step: 3,
  });
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  const tabsRun = await agentRun();
  assert(tabsRun?.recordingId);
  const tabsJournal = await journalRows(tabsRun.recordingId);
  assert.equal(
    tabsJournal.some((entry) => entry.kind === "switch"),
    false,
  );
  await assertFixtureDetached("site popup handoff");
  const signInTabId = z
    .number()
    .parse(
      await worker.evaluate(
        (url) => chrome.tabs.query({ url }).then(([tab]) => tab?.id),
        `${TABS_ORIGIN}/tabs/connected`,
      ),
    );
  const provenance = z.object({ casts: z.array(z.number()), userTab: z.number() }).parse(
    await worker.evaluate(() => {
      const original: unknown = Reflect.get(globalThis, "enarroBeforeTabProvenance");
      if (typeof original === "function") Reflect.set(chrome.debugger, "sendCommand", original);
      return Reflect.get(globalThis, "enarroTabProvenance") as unknown;
    }),
  );
  assert(
    !provenance.casts.includes(signInTabId),
    "An unverified sign-in popup became the video source",
  );
  assert(
    !provenance.casts.includes(provenance.userTab),
    "The unrelated tab became the video source",
  );
  report.sitePopupHandoff = {
    scenario: "The site opened a sign-in tab. Enarro did not adopt or record it.",
    planOpensTab: true,
    pickedTabsByDefault: true,
    ignoredUserTabOpenedAtTheSameTime: true,
    personCompletedSignIn: true,
    returnedToOnlyRunTab: true,
    hostAccess: "127.0.0.1 granted at install in the proof's copy of the build",
  };
  await signIn.close();
  await worker.evaluate((id) => chrome.tabs.remove(id), provenance.userTab);
  assert.equal(
    (await browser.pages()).some((item) => item.url().startsWith(extensionUrl("capture.html?"))),
    false,
  );

  // ---------- A saved password signs in a later run ----------
  // Saved once in Settings, it fills a run whose plan card typed nothing, the way a run an AI app
  // starts on its own gets it.
  report.agentPhase = "saved-password";
  const savedPassword = "saved-fixture-password";
  // The fixture is on http://localhost, so the lists show it with http:// in front.
  const proofSite = PROOF_ORIGIN;
  await page.goto(extensionUrl("sidepanel.html#settings/passwords"));
  await waitForText(en.passwordsEmpty);
  await page.type('.settings-section form input[type="text"]', PROOF_ORIGIN);
  await page.type('.settings-section form input[type="password"]', savedPassword);
  await tap(".settings-section form label.check input");
  await tap('.settings-section form button[type="submit"]');
  await waitForText(filled(en.passwordsSaved, { site: proofSite }));
  assert.deepEqual(
    await page.$$eval(".saved-password-list li", (rows) =>
      rows.map((row) =>
        [...row.querySelectorAll("p, button")].map((node) => node.textContent.trim()),
      ),
    ),
    [[proofSite, en.passwordNoAccount, en.passwordsOnDevice, en.remove]],
  );
  assert.equal(
    await page.$eval('.settings-section form input[type="password"]', (field) =>
      field instanceof HTMLInputElement ? field.value : null,
    ),
    "",
    "The form kept the password after saving it",
  );
  await captureMatrix("settings-passwords", [320, 420]);

  await selectFixture();
  await openNewVideoInput();
  await replaceText("#chat-input", "Sign in with the saved password, then show the note form.");
  await page.click(".composer button.send");
  await nextModelRequest();
  const savedPlanSteps = ["Open the details page", "Sign in with the saved password"];
  await modelReply("submit_plan", {
    title: "Sign in with a saved password",
    steps: savedPlanSteps,
    sites: [],
    consequentialSteps: [2],
  });
  await page.waitForSelector('[data-action="start-recording"]:not(:disabled)');
  const passwordSummary = '.start-panel[data-status="approval"] details.password-row > summary';
  assert.equal(
    await page.$eval(passwordSummary, (summary) => summary.textContent),
    filled(en.passwordSavedHeading_one, { count: 1 }),
  );
  await tap(passwordSummary);
  await page.waitForSelector(".password-row .saved-password");
  assert.equal(await page.$('input[name="enarro-website-password"]'), null);
  await captureMatrix("plan-saved-password", [320, 420]);
  await startRecording();
  let savedBody = await nextModelRequest();
  const walkthroughStart = lastPage(savedBody).controls.find(
    (item) => item.name === "Start the walkthrough",
  );
  assert(walkthroughStart, "The saved-password run could not see the walkthrough's button");
  await modelReply("click", { ref: walkthroughStart.ref, step: 1 });
  savedBody = await nextModelRequest();
  const savedField = lastPage(savedBody).controls.find((item) => item.name === "Test password");
  assert(savedField, "The saved-password run could not see the password field");
  await modelReply("credential", { ref: savedField.ref, step: 2 });
  await waitForLastRow(en.stepCredentialDone);
  await nextModelRequest();
  assert.equal(
    await fixture.$eval("#test-password", (field) =>
      field instanceof HTMLInputElement ? field.value : null,
    ),
    savedPassword,
    "The saved password did not reach the site's field",
  );
  await modelReply("done", { message: "Signed in with the saved password.", step: 2 });
  await page.waitForSelector(".chat .recording-result .state.complete", { timeout: WAIT_MS });
  const savedRun = await agentRun();
  assert(savedRun?.recordingId);
  // Typed while the video recorded, so an AI app would get this video only with a yes.
  assert.equal(savedRun.passwordRecorded, true);
  for (const [where, text] of [
    ["a model request", modelRequests.join("\n")],
    ["the run record", JSON.stringify(savedRun)],
    ["the journal", JSON.stringify(await journalRows(savedRun.recordingId))],
  ] as const)
    assert(!text.includes(savedPassword), `The saved password reached ${where}`);
  await assertFixtureDetached("saved-password run");
  await page.goto(extensionUrl("sidepanel.html#settings/passwords"));
  await page.waitForSelector(".saved-password-list li");
  await tap(".saved-password-list li button");
  await waitForText(en.passwordsEmpty);
  report.savedPassword = {
    savedIn: "Settings, Passwords, remembered on this device",
    planCardShowedSaved: true,
    startTypedNothing: true,
    filledSitesField: true,
    markedAsTypedWhileRecording: true,
    keptOutOfModelRunAndJournal: true,
    removedFromSettings: true,
  };

  // ---------- Recordings on the full page ----------
  await page.goto(extensionUrl("library.html#recordings"));
  await page.waitForSelector(".recording-list .recording-row");
  await captureMatrix("library-recordings", [390, 1440]);
  await page.setViewport({ width: 1440, height: 600 });
  const recordingLinks = await page.$$(".recording-name a");
  const lastRecordingLink = recordingLinks.at(-1);
  assert(lastRecordingLink);
  await lastRecordingLink.scrollIntoView();
  await lastRecordingLink.click();
  await page.waitForSelector(".recording-detail");
  const selectedRecordingUrl = page.url();
  assert.match(selectedRecordingUrl, /#recording\/[a-z0-9-]+~[0-9a-f-]{36}$/);
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".recording-detail");
  assert.equal(page.url(), selectedRecordingUrl);
  await captureMatrix("recording-detail", [390, 1440]);
  await page.setViewport({ width: 1440, height: 600 });
  await page.goBack();
  await page.waitForSelector(".recording-list .recording-row");
  await page.waitForFunction(() => document.activeElement?.closest(".recording-row") !== null, {
    polling: 100,
    timeout: WAIT_MS,
  });
  // Let late content (poster frames, the upload banner) settle before reading the position.
  await settle(page);
  const restoredList = await page.evaluate(() => {
    const saved: unknown = history.state;
    const row = document.activeElement?.closest(".recording-row");
    const box = row?.getBoundingClientRect();
    return {
      position: scrollY,
      saved,
      focused: row?.getAttribute("data-recording-id"),
      rowInView: !!box && box.bottom > 0 && box.top < innerHeight,
    };
  });
  const savedListPosition = z
    .object({ recordingListScroll: z.number().nonnegative() })
    .parse(restoredList.saved).recordingListScroll;
  assert(savedListPosition > 0, "The list must have been scrolled before opening the recording");
  assert.equal(restoredList.focused, new URL(selectedRecordingUrl).hash.split("~")[1]);
  // Scroll anchoring may move the number when content above loads; the row must stay in view.
  assert(
    restoredList.position > 0 && restoredList.rowInView,
    `Back lost the list position: ${JSON.stringify({ ...restoredList, savedListPosition })}`,
  );
  await page.setViewport({ width: 1440, height: 900 });
  report.recordingNavigation = {
    readableStableSelection: true,
    selectionSurvivedReload: true,
    browserBackRestoredListAndFocus: true,
    savedScroll: savedListPosition,
    restoredScroll: restoredList.position,
  };

  const zeroId = crypto.randomUUID();
  const partialId = crypto.randomUUID();
  const original = (await recordingRows()).find((row) => row.bytes > 0);
  assert(original);
  await page.evaluate(
    async ({ zeroId, partialId, original }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("enarro-recordings");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () =>
          reject(open.error ?? new Error("Visual fixture database did not open"));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(["recordings", "chunks", "journal"], "readwrite");
          tx.objectStore("recordings").add({
            ...original,
            id: zeroId,
            title: "Example: interrupted before any video was saved",
            status: "partial",
            error: "recording-interrupted",
            bytes: 0,
            chunks: 0,
          });
          tx.objectStore("recordings").add({
            ...original,
            id: partialId,
            title: "Example: interrupted recording with saved footage",
            status: "partial",
            error: "capture-track-ended",
          });
          const chunks: IDBRequest<unknown[]> = tx
            .objectStore("chunks")
            .getAll(IDBKeyRange.bound([original.id, 0], [original.id, Number.MAX_SAFE_INTEGER]));
          chunks.onsuccess = () => {
            for (const chunk of chunks.result) {
              if (
                !chunk ||
                typeof chunk !== "object" ||
                !("sequence" in chunk) ||
                typeof chunk.sequence !== "number" ||
                !("blob" in chunk) ||
                !(chunk.blob instanceof Blob)
              ) {
                tx.abort();
                return;
              }
              tx.objectStore("chunks").add({
                sequence: chunk.sequence,
                blob: chunk.blob,
                recordingId: partialId,
              });
            }
          };
          // A step the log shows: page reads never get a row.
          tx.objectStore("journal").add({
            id: crypto.randomUUID(),
            recordingId: zeroId,
            atMs: 0,
            durationMs: 0,
            kind: "click",
            label: "Start the walkthrough",
            outcome: "ok",
            url: "http://localhost:43127/start",
            error: null,
          });
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error ?? new Error("Visual fixture write failed"));
        });
      } finally {
        db.close();
      }
    },
    { zeroId, partialId, original },
  );
  await worker.evaluate(() => chrome.runtime.sendMessage({ target: "ui", type: "refresh" }));
  await page.waitForSelector(`[data-recording-id="${zeroId}"]`);
  await page.goto(extensionUrl(`library.html#recording/example-zero-video~${zeroId}`));
  await page.waitForSelector(".journal li");
  assert.deepEqual(
    (await trail(".recording-evidence .journal")).map((row) => row.label),
    [filled(en.stepClickDone, { control: "Start the walkthrough" })],
  );
  assert.equal(await page.$('[data-action="preview"], [data-action="download"]'), null);
  await page.click(".more-exports summary");
  await captureMatrix("zero-byte-recording", [390, 1440]);
  await page.goto(extensionUrl(`library.html#recording/example-partial~${partialId}`));
  // The full page loads the saved part straight into its player.
  await page.waitForFunction(
    () => {
      const video = document.querySelector<HTMLVideoElement>(".recording-detail video");
      return video !== null && video.readyState >= 2;
    },
    { timeout: WAIT_MS },
  );
  await captureMatrix("partial-recording", [390, 1440]);
  report.partialStates = {
    fixtureRows: true,
    zeroBytesHasNoVideoActions: true,
    survivingLogVisible: true,
    savedPartialFootagePlayable: true,
  };

  const legacyId = crypto.randomUUID();
  await page.evaluate(
    async ({ legacyId, original }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("enarro-recordings");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(new Error("Legacy fixture database did not open"));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(["recordings", "journal"], "readwrite");
          const legacy = { ...original };
          delete legacy.language;
          tx.objectStore("recordings").add({
            ...legacy,
            id: legacyId,
            title: "Example: older recording with no saved language",
            status: "partial",
            bytes: 0,
            chunks: 0,
            durationMs: 5000,
            error: "recording-interrupted",
          });
          for (const entry of [
            { atMs: 100, kind: "scroll", label: "down", outcome: "failed" },
            { atMs: 2200, kind: "click", label: 'Click "Guardar"', outcome: "ok" },
          ])
            tx.objectStore("journal").add({
              ...entry,
              id: crypto.randomUUID(),
              recordingId: legacyId,
              durationMs: 100,
              url: "https://example.test/",
              error: null,
            });
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(new Error("Legacy fixture write failed"));
        });
      } finally {
        db.close();
      }
    },
    { legacyId, original },
  );
  await setLanguage("pt-BR");
  await page.goto(extensionUrl("library.html"));
  await worker.evaluate(() => chrome.runtime.sendMessage({ target: "ui", type: "refresh" }));
  await page.waitForSelector(`[data-recording-id="${legacyId}"]`);
  await page.goto(extensionUrl(`library.html#recording/example-legacy~${legacyId}`));
  await page.waitForSelector(".recording-detail");
  await page.click(".more-exports summary");
  await page.click("[data-action='captions']");
  await page.waitForSelector("[data-action='recording-language']");
  assert.equal((await recordingRows()).find((row) => row.id === legacyId)?.language, undefined);
  await captureMatrix("legacy-recording-language-choice", [390, 1440]);
  await setLanguage("pt-BR");
  await page.click("[data-action='recording-language']");
  await page.waitForFunction(() => !document.querySelector("[data-action='recording-language']"));
  assert.equal((await recordingRows()).find((row) => row.id === legacyId)?.language, "pt-BR");
  await setLanguage("es");
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector(".recording-detail");
  const legacyCaptions = (await textDownload(page, "captions")).text;
  const legacyGuide = (await textDownload(page, "guide")).text;
  assert(legacyCaptions.includes(filled(ptBR.stepFailed, { step: ptBR.exportScrollDown })));
  assert(legacyCaptions.includes('Click "Guardar"'));
  assert(legacyGuide.includes(`${ptBR.exportRecording}: ${ptBR.partial}`));
  assert(legacyGuide.includes('Click "Guardar"'));
  assert.equal(await page.$("[data-action='recording-language']"), null);
  report.legacyRecordingLanguage = {
    explicitChoiceBeforeTextExport: true,
    choice: "pt-BR",
    retainedAfterInterfaceChangeAndReload: true,
    captionsAndGuideFixed: true,
    quotedWebsiteLabelUnchanged: true,
  };
  await setLanguage("en");

  const visual = watchErrors(await browser.newPage());
  await visual.evaluateOnNewDocument(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    let reads = 0;
    Object.defineProperty(chrome.runtime, "sendMessage", {
      configurable: true,
      value: (message: unknown) => {
        if (
          typeof message === "object" &&
          message !== null &&
          "target" in message &&
          message.target === "background" &&
          "type" in message &&
          message.type === "status"
        ) {
          reads++;
          if (
            Reflect.get(window, "enarroFailNextRead") ||
            (reads === 1 && sessionStorage.getItem("enarro-proof-read-error") === "first")
          ) {
            Reflect.set(window, "enarroFailNextRead", false);
            sessionStorage.removeItem("enarro-proof-read-error");
            return Promise.resolve({ ok: false, error: "recording-action-failed" });
          }
          if (reads === 1)
            return new Promise((resolve) => setTimeout(() => resolve(send(message)), 1200));
        }
        return send(message);
      },
    });
  });
  await visual.goto(extensionUrl("library.html#recordings"));
  await visual.bringToFront();
  await visual.setViewport({ width: 390, height: 844 });
  await visual.waitForSelector('[role="status"]');
  assert.equal(await visual.$(".empty"), null);
  await visual.screenshot({ path: resolve(cache, "library-slow-first-load.png"), fullPage: true });
  await visual.waitForSelector(".recording-row");
  const retainedRows = await visual.$$eval(".recording-row", (rows) => rows.length);
  await visual.evaluate(() => {
    Reflect.set(window, "enarroFailNextRead", true);
  });
  await worker.evaluate(() => chrome.runtime.sendMessage({ target: "ui", type: "refresh" }));
  await visual.waitForSelector(".feedback.error");
  assert.equal(await visual.$$eval(".recording-row", (rows) => rows.length), retainedRows);
  await visual.screenshot({
    path: resolve(cache, "library-retained-rows-error.png"),
    fullPage: true,
  });
  await visual.click(".feedback.error button");
  await visual.waitForFunction(() => !document.querySelector(".feedback.error"));
  await visual.evaluate(() => sessionStorage.setItem("enarro-proof-read-error", "first"));
  await visual.reload({ waitUntil: "load" });
  await visual.waitForSelector(".feedback.error");
  assert.equal(await visual.$(".empty"), null);
  await visual.screenshot({ path: resolve(cache, "library-first-load-error.png"), fullPage: true });
  await visual.click(".feedback.error button");
  await visual.waitForSelector(".recording-row");
  await visual.$eval("h1", (heading) => {
    if (heading instanceof HTMLElement) heading.focus();
  });
  await visual.keyboard.press("Tab");
  const keyboardFocus = await visual.evaluate(() => {
    const element = document.activeElement;
    return (
      element instanceof HTMLElement &&
      element.matches("button, a") &&
      getComputedStyle(element).outlineWidth === "3px"
    );
  });
  assert.equal(keyboardFocus, true);
  await visual.screenshot({ path: resolve(cache, "library-keyboard-focus.png"), fullPage: true });
  report.readStates = {
    slowFirstLoad: true,
    failedLoadNotEmpty: true,
    failedRefreshRetainedRows: true,
    safeRetryRecovered: true,
    keyboardFocus: true,
  };
  await visual.close();

  mcp.assertNoSecrets(modelRequests);
  assert.deepEqual(errors, [], "The built extension raised a page error");
  await mcp.close();
  report.mcpCleanup = { clientAndStdioClosed: true, privateStateFileRemoved: true };
  if (Object.values(checks).some((ok) => !ok))
    throw new Error(`Browser proof checks failed: ${JSON.stringify(checks)}`);
  if (!report.inlinePreview) throw new Error("The preview must stay inside its recording row.");
  report.result = "pass";
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.result = "fail";
  report.failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const failedPages = [];
  for (const openPage of await browser.pages()) {
    if (!/\/(library|sidepanel|capture)\.html/.test(openPage.url())) continue;
    failedPages.push(
      await openPage.evaluate(() => ({
        url: location.href,
        text: document.body.innerText,
      })),
    );
    await openPage
      .screenshot({
        path: resolve(cache, `agent-failed-${failedPages.length}.png`),
        fullPage: true,
      })
      .catch(() => undefined);
  }
  report.failedUi = failedPages;
  // Closing the MCP client can fail too. Report both, the original first; then the cleanup
  // below finds it closed.
  try {
    await mcp?.close();
  } catch (closeError) {
    throw new AggregateError(
      [error, closeError],
      "The browser proof failed, and closing its MCP client failed too.",
    );
  }
  throw error;
} finally {
  // Also on a pass: a start Chrome cancelled and Enarro tried again shows here.
  for (const target of browser.targets()) {
    if (target.type() !== TargetType.SERVICE_WORKER) continue;
    const serviceWorker = await target.worker().catch(() => null);
    report.workerDiagnostics = await serviceWorker
      ?.evaluate((): unknown => {
        const read: unknown = Reflect.get(globalThis, "enarroDiagnostics");
        return typeof read === "function" ? (Reflect.apply(read, globalThis, []) as unknown) : null;
      })
      .catch(() => null);
  }
  try {
    await writeFile(
      resolve(cache, "browser-proof.json"),
      JSON.stringify({ ...report, uiErrors: errors }, null, 2),
    );
  } finally {
    try {
      await mcp?.close();
    } finally {
      try {
        await browser.close();
      } finally {
        await server.stop();
      }
    }
  }
}
