// Built extension proof with a disposable Chrome profile, a loopback speech server and synthetic media only.
// Run: bun run scripts/narration-browser-proof.ts. Use --line for timing and playback, --sample for replay
// or --voice for the full own-provider proof.
// It loads apps/extension/dist/chrome-mv3; ENARRO_EXTENSION_DIST names another build to load.
// Evidence goes to ~/.cache/enarro/extension/{narration,voice}-<time>.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import puppeteer, { TargetType, type CDPSession } from "puppeteer-core";
import { z } from "zod";
import { EXTENSION_ID } from "@enarro/shared";
import {
  NarrationProjectSchema,
  NarrationExportStatusSchema,
} from "../apps/extension/src/shared/narration.ts";
import { RunSchema } from "../apps/extension/src/shared/agent.ts";
import { JournalEntrySchema, type JournalEntry } from "../apps/extension/src/shared/protocol.ts";
import { captionDurationMs } from "../apps/extension/src/modules/narration/project.ts";
import { timecode } from "../apps/extension/src/ui/format.ts";
import { clockText } from "../apps/extension/src/ui/editorTime.ts";
import en from "../apps/extension/src/i18n/locales/en.json";
import ptBR from "../apps/extension/src/i18n/locales/pt-BR.json";

import { filled, savePreferences } from "./proof-helpers.ts";
import { createSpeechFixture, runVoiceProof } from "./voice-browser-proof.ts";

const sampleMode = process.argv.includes("--sample");
const voiceMode = process.argv.includes("--voice") || sampleMode;
const lineMode = process.argv.includes("--line");
const speechFixture = createSpeechFixture();
const root = resolve(import.meta.dirname, "..");
const cache = resolve(
  homedir(),
  ".cache/enarro/extension",
  `${voiceMode ? "voice" : "narration"}-${new Date().toISOString().replaceAll(":", "-")}-${crypto.randomUUID()}`,
);
await mkdir(cache, { recursive: true, mode: 0o700 });
function chromePath() {
  if (process.env.ENARRO_TEST_CHROME && existsSync(process.env.ENARRO_TEST_CHROME))
    return process.env.ENARRO_TEST_CHROME;
  const directory = resolve(homedir(), ".cache/puppeteer/chrome");
  for (const version of readdirSync(directory).sort().reverse()) {
    const file = resolve(
      directory,
      version,
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
    if (existsSync(file)) return file;
  }
  throw new Error("Chrome for Testing is missing.");
}
function syntheticWav(seconds: number): Uint8Array<ArrayBuffer> {
  const rate = 24_000;
  const frames = Math.round(seconds * rate);
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, frames * 2, true);
  for (let i = 0; i < frames; i++)
    view.setInt16(44 + i * 2, Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 8000), true);
  return bytes;
}
const wav = syntheticWav(0.5);
const importPath = resolve(cache, "synthetic-audio-without-a-wav-extension.bin");
await writeFile(importPath, wav);
const report: Record<string, unknown> = {
  evidenceDirectory: cache,
  syntheticWav: true,
  paidProviderRequests: 0,
  productionRequests: 0,
};
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
let phase = "launch";
let failed = false;
const pageErrors: string[] = [];
function mark(value: string) {
  phase = value;
  console.log(`${voiceMode ? "Voice" : "Narration"} proof: ${value}`);
}
async function runProof() {
  browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    enableExtensions: true,
    protocolTimeout: 30_000,
    defaultViewport: { width: 1440, height: 900 },
    args: [
      "--lang=en-US",
      "--autoplay-policy=no-user-gesture-required",
      // With the Mac's screen locked, drawing on the graphics card takes seconds per picture.
      "--disable-gpu",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  });
  report.chrome = await browser.version();
  const launched = browser;
  const id = await browser.installExtension(
    process.env.ENARRO_EXTENSION_DIST ?? resolve(root, "apps/extension/dist/chrome-mv3"),
  );
  assert.equal(id, EXTENSION_ID);
  const baseUrl = `chrome-extension://${id}/library.html`;
  const page = await browser.newPage();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = request.url();
    if (
      url.startsWith(`chrome-extension://${id}/`) ||
      url.startsWith("blob:") ||
      url.startsWith("data:")
    )
      void request.continue();
    else {
      report.blockedExternalRequest = url;
      void request.abort();
    }
  });
  await page.evaluateOnNewDocument(() => {
    chrome.permissions.request = () => Promise.resolve(true);
  });
  await page.goto(baseUrl);
  await page.waitForSelector(".empty");
  const workerTarget = await browser.waitForTarget(
    (target) =>
      target.type() === TargetType.SERVICE_WORKER &&
      target.url().startsWith(`chrome-extension://${id}/`),
  );
  const worker = await workerTarget.worker();
  assert(worker);
  worker.on("console", (message) => {
    if (message.type() === "error") pageErrors.push(`worker: ${message.text()}`);
  });
  browser.on("targetcreated", (target) => {
    if (!target.url().includes("offscreen.html")) return;
    void target
      .createCDPSession()
      .then(async (session) => {
        session.on("Runtime.exceptionThrown", (event) =>
          pageErrors.push(`offscreen: ${JSON.stringify(event.exceptionDetails)}`),
        );
        await session.send("Runtime.enable");
      })
      .catch(() => undefined);
  });
  // Times read the same on any machine: without a format the editor follows the device's region.
  await savePreferences(page, { language: "en", formatLocale: "en-US" });
  await page.waitForFunction(() => document.documentElement.lang === "en", { polling: 100 });
  await worker.evaluate(() => {
    chrome.permissions.contains = () => Promise.resolve(true);
    chrome.runtime.onMessage.addListener((message: unknown, sender) => {
      if (
        message &&
        typeof message === "object" &&
        "target" in message &&
        message.target === "narration-owner"
      ) {
        void chrome.runtime
          .getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })
          .then((contexts) =>
            Reflect.set(globalThis, "narrationOwnerDebug", {
              sender: {
                id: sender.id,
                url: sender.url,
                documentId: sender.documentId,
                tab: sender.tab?.id,
              },
              contexts,
            }),
          );
      }
      return false;
    });
    Reflect.set(globalThis, "fetch", () =>
      Promise.reject(new Error("External requests blocked by synthetic proof")),
    );
  });
  const ownVoice = async () => {
    await runVoiceProof({
      browser: launched,
      page,
      id,
      cache,
      fixture: speechFixture,
      sampleOnly: sampleMode,
      source: fixture,
      report,
      pageErrors,
      mark,
      click,
    });
  };
  const click = async (selector: string, target = page) => {
    await target.bringToFront();
    await target.waitForSelector(`${selector}:not(:disabled)`);
    await target.click(selector);
  };
  const words = '.narration-line:first-child [data-field="narration-text"]';
  async function replace(selector: string, value: string, target = page) {
    await target.$eval(selector, (field) => {
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement))
        throw new Error("Missing field");
      field.select();
    });
    await target.keyboard.press("Backspace");
    if (value) await target.type(selector, value);
  }
  /** A time field keeps what was typed until Enter or leaving it, like a person would. */
  async function setTime(selector: string, value: string, target = page) {
    await replace(selector, value, target);
    await target.keyboard.press("Enter");
  }
  /** The rarer line actions sit in the line's menu. */
  async function lineAction(line: string, action: string, target = page) {
    await click(`${line} [popovertarget^="line-menu-"]`, target);
    await click(`${line} .line-menu [data-action="${action}"]`, target);
  }
  async function savedProject() {
    return NarrationProjectSchema.parse(
      await page.evaluate(
        () =>
          new Promise((resolve, reject) => {
            const open = indexedDB.open("enarro-recordings");
            open.onerror = () => reject(new Error("Fixture database failed"));
            open.onsuccess = () => {
              const db = open.result;
              const tx = db.transaction("narration");
              const get = tx.objectStore("narration").getAll();
              tx.oncomplete = () => {
                resolve(get.result[0]);
                db.close();
              };
              tx.onabort = () => reject(new Error("Fixture read failed"));
            };
          }),
      ),
    );
  }
  // Edits save on their own. Save shows only when they could not: a failed save, or an Undo that
  // would bring a line's audio back.
  async function saveDraft(target = page) {
    if (await target.$('[data-action="narration-save"]'))
      await click('[data-action="narration-save"]', target);
    await target.waitForFunction(
      () => document.querySelector(".narration-editor")?.getAttribute("data-dirty") === "false",
      { polling: 100 },
    );
  }
  /** The recording page's logged steps: the video time, the step in the interface's words. */
  async function loggedSteps() {
    await page.waitForSelector(".recording-evidence .journal li");
    return page.$$eval(".recording-evidence .journal li", (items) =>
      items.map((item) => ({
        time: item.querySelector(".journal-time [aria-hidden='true']")?.textContent ?? "",
        label: item.querySelector(".journal-step")?.firstChild?.textContent ?? "",
        note: item.querySelector(".journal-step small")?.textContent ?? null,
        outcome: item.className,
      })),
    );
  }
  async function exportState(state: string) {
    await page.waitForSelector(`[data-export-state="${state}"]`, { timeout: 30_000 });
  }
  async function shot(name: string, target = page) {
    await target.bringToFront();
    await target.evaluate(() => document.fonts.ready);
    await target.screenshot({ path: resolve(cache, `${name}.png`), fullPage: true });
  }
  async function matrix(name: string) {
    const metrics: unknown[] = [];
    for (const language of ["en", "pt-BR", "es"] as const) {
      await savePreferences(page, { language });
      await page.waitForFunction(
        (language) => document.documentElement.lang === language,
        { polling: 100 },
        language,
      );
      for (const width of [1440, 390])
        for (const theme of ["light", "dark"]) {
          await page.setViewport({ width, height: width === 1440 ? 900 : 844 });
          await page.emulateMediaFeatures([
            { name: "prefers-color-scheme", value: theme },
            {
              name: "prefers-reduced-motion",
              value: theme === "dark" ? "reduce" : "no-preference",
            },
          ]);
          const measured = await page.evaluate(() => ({
            overflow: document.documentElement.scrollWidth - innerWidth,
            font: getComputedStyle(document.body).fontSize,
            smallControls: [
              ...document.querySelectorAll("input:not([type='checkbox']), textarea, select"),
            ].filter(
              (control) =>
                control.getClientRects().length &&
                Number.parseFloat(getComputedStyle(control).fontSize) < 16,
            ).length,
            badButtons: [...document.querySelectorAll("button")].filter(
              (button) =>
                button.getClientRects().length && button.getBoundingClientRect().height < 44,
            ).length,
          }));
          assert.equal(measured.overflow, 0, `${name}/${language}/${width}/${theme} overflow`);
          assert.equal(measured.font, "16px");
          assert.equal(measured.badButtons, 0);
          assert.equal(measured.smallControls, 0);
          metrics.push({ language, width, theme, ...measured });
          await shot(`${name}-${language}-${width}-${theme}`);
        }
    }
    report[`${name}Visuals`] = metrics;
    await savePreferences(page, { language: "en" });
    await page.setViewport({ width: 1440, height: 900 });
    await page.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ]);
  }

  mark("native-synthetic-source");
  const SourceSchema = z.object({
    id: z.uuid(),
    hash: z.string(),
    bytes: z.number(),
    mimeType: z.string(),
  });
  const fixture = SourceSchema.parse(
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Missing canvas");
      let frame = 0;
      const draw = () => {
        context.fillStyle = "#e7edf1";
        context.fillRect(0, 0, 640, 360);
        context.fillStyle = "#252a31";
        context.font = "28px sans-serif";
        context.fillText("Synthetic local walkthrough", 32, 100);
        context.fillText(String(frame++), 32, 160);
      };
      draw();
      const timer = setInterval(draw, 33);
      const stream = canvas.captureStream(30);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp9" });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      const stopped = new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
      });
      recorder.start(250);
      await new Promise<void>((resolve) => setTimeout(resolve, 6_000));
      recorder.stop();
      await stopped;
      clearInterval(timer);
      stream.getTracks().forEach((track) => track.stop());
      const blob = new Blob(chunks, { type: recorder.mimeType });
      const hash = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
      const id = crypto.randomUUID();
      const now = Date.now();
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("enarro-recordings");
        open.onerror = () => reject(new Error("Fixture storage failed"));
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(["recordings", "chunks", "journal"], "readwrite");
          tx.objectStore("recordings").add({
            id,
            title:
              "Synthetic software walkthrough with a long recording name to check editing on a narrow screen",
            source: "tab",
            owner: "offscreen",
            language: "pt-BR",
            tabId: null,
            status: "complete",
            startedAt: now - 6000,
            updatedAt: now,
            endedAt: now,
            durationMs: 90_000,
            bytes: blob.size,
            chunks: 1,
            mimeType: blob.type,
            width: 640,
            height: 360,
            error: null,
          });
          tx.objectStore("chunks").add({ recordingId: id, sequence: 0, blob });
          tx.objectStore("journal").add({
            id: crypto.randomUUID(),
            recordingId: id,
            atMs: 80_000,
            durationMs: 1,
            kind: "click",
            label: "Abra as configurações",
            outcome: "ok",
            url: "http://localhost/synthetic",
            error: null,
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(new Error("Fixture seed failed"));
        };
      });
      return { id, hash, bytes: blob.size, mimeType: blob.type };
    }),
  );
  await page.reload();
  await click(".recording-name a");
  // The logged steps stay on the recording page. The editor is its own page, opened from there.
  const seededSteps = await loggedSteps();
  await click('[data-action="narration-open"]');
  await page.waitForFunction(() => location.hash.endsWith("/voice"), { polling: 100 });
  const editorUrl = page.url();
  await page.waitForSelector(words);
  const ownerReady = z
    .object({ ok: z.boolean() })
    .parse(
      await page.evaluate(() =>
        chrome.runtime.sendMessage({ target: "narration-export", type: "status" }),
      ),
    );
  assert.equal(
    ownerReady.ok,
    true,
    "The real offscreen owner must initialize before editor actions",
  );
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLVideoElement>("video")?.readyState !== undefined &&
      (document.querySelector<HTMLVideoElement>("video")?.readyState ?? 0) >= 2,
    { polling: 100 },
  );
  if (voiceMode) {
    await ownVoice();
    assert.equal(pageErrors.length, 0, pageErrors.join("\n"));
    report.pageErrors = pageErrors;
    return;
  }
  assert.equal(
    await page.$eval('[data-field="narration-start"]', (input) =>
      input instanceof HTMLInputElement ? input.value : "bad",
    ),
    "",
  );
  // One wording per step: the draft line in the video's language, the logged step in the
  // interface's. Without a plan the action line waits for a start; 80 s is not scaled to the video.
  const seededControl = "Abra as configurações";
  assert.equal(
    await page.$eval(words, (input) => (input instanceof HTMLTextAreaElement ? input.value : "")),
    filled(ptBR.stepClick, { control: seededControl }),
  );
  assert.deepEqual(seededSteps, [
    {
      time: timecode(80_000),
      label: filled(en.stepClickDone, { control: seededControl }),
      note: en.operationReturned,
      outcome: "ok",
    },
  ]);
  await page.waitForFunction(
    () => document.querySelector(".narration-editor")?.textContent.includes("Video: "),
    { polling: 100 },
  );
  await replace(words, "");
  await click('[data-action="narration-export"]');
  await page.waitForFunction(
    () =>
      document.querySelector(".narration-editor")?.textContent.includes("Add words with captions"),
    { polling: 100 },
  );
  if (!lineMode) await matrix("editor-empty");
  await replace(words, "Abra as configurações");
  await page.$eval("video", (video) => {
    video.currentTime = 0.75;
  });
  await page.waitForFunction(() => !document.querySelector<HTMLVideoElement>("video")?.seeking, {
    polling: 100,
  });
  await click('[data-action="narration-place"]');
  assert.equal(
    await page.$eval('[data-field="narration-start"]', (input) =>
      input instanceof HTMLInputElement ? input.value : "bad",
    ),
    clockText(750, "en"),
  );
  await click('[data-action="narration-captions"]');
  const captionText = "Abra as configurações e confira o endereço exibido no vídeo.";
  await replace(words, captionText);
  // With captions on, a line without audio shows when its caption ends, from its words' length.
  await page.waitForFunction(
    (end) =>
      document.querySelector<HTMLInputElement>(
        '.narration-line:first-child [data-field="narration-end"]',
      )?.value === end,
    { polling: 100 },
    clockText(750 + captionDurationMs(captionText), "en"),
  );
  const upload = await page.$('input[data-action="narration-import"]');
  assert(upload);
  await upload.uploadFile(importPath);
  await page.waitForFunction(
    () => document.querySelector(".narration-editor")?.getAttribute("data-dirty") === "false",
    { polling: 100 },
  );
  const importedProject = await savedProject();
  const importedId = importedProject.lines[0]?.audio?.id;
  assert.equal(importedProject.lines[0]?.audio?.durationMs, 500);
  assert.equal(importedProject.language, "pt-BR");
  await setTime('.narration-line:first-child [data-field="narration-start"]', "1.1");
  await saveDraft();
  assert.equal((await savedProject()).lines[0]?.startMs, 1100);
  assert.equal((await savedProject()).lines[0]?.audio?.id, importedId);
  await setTime('.narration-line:first-child [data-field="narration-start"]', "0.75");
  await saveDraft();
  assert.equal((await savedProject()).lines[0]?.startMs, 750);
  assert.equal((await savedProject()).lines[0]?.audio?.id, importedId);
  report.cueMove = { explicitMediaSecondsWorked: true, sameLocalAudioReused: true };
  // One player: Play on a line starts the video there, and the line's voice speaks with it.
  await page.evaluate(() => {
    const plays: number[] = [];
    Reflect.set(window, "voicePlays", plays);
    const play: unknown = Reflect.get(HTMLMediaElement.prototype, "play");
    if (typeof play !== "function") throw new Error("Native play is missing");
    HTMLMediaElement.prototype.play = function () {
      if (this instanceof HTMLAudioElement && this.src.startsWith("blob:"))
        plays.push(this.currentTime);
      return Reflect.apply(play, this, []) as Promise<void>;
    };
  });
  await click('.narration-line:first-child [data-action="narration-play-line"]');
  await page.waitForFunction(
    () => {
      const plays: unknown = Reflect.get(window, "voicePlays");
      return Array.isArray(plays) && plays.length > 0;
    },
    { polling: 50, timeout: 10_000 },
  );
  const voiceOffset = z
    .array(z.number())
    .parse(await page.evaluate((): unknown => Reflect.get(window, "voicePlays")))[0];
  assert(voiceOffset !== undefined && voiceOffset < 0.1, `the voice started at ${voiceOffset} s`);
  const playedFrom = await page.$eval(".media video", (video: HTMLVideoElement) => {
    video.pause();
    return video.currentTime;
  });
  assert(playedFrom >= 0.75, `the video played from ${playedFrom} s`);
  assert.equal(await page.$$eval(".narration-editor video", (videos) => videos.length), 1);
  report.linePreview = {
    voiceStartedWithTheMainPlayerFromMs: 750,
    voiceOffsetSeconds: voiceOffset,
    onePlayer: true,
  };
  if (lineMode) {
    // A new line lands at the playhead, after the lines that start before it.
    await page.$eval(".media video", async (video: HTMLVideoElement) => {
      video.currentTime = 1;
      await new Promise((resolve) => video.addEventListener("seeked", resolve, { once: true }));
    });
    await click('[data-action="narration-add"]');
    const secondLine = ".narration-line:nth-child(2)";
    await replace(`${secondLine} [data-field="narration-text"]`, "Pronto.");
    await setTime(`${secondLine} [data-field="narration-start"]`, "1");
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".narration-line .quiet-note")].some((note) =>
        /extra 0[.,]3 s/.test(note.textContent),
      ),
    );
    // The voice outlasts its line by 0.25 s: the picture waits for it, then goes on by itself.
    await page.$eval(".media video", (video: HTMLVideoElement) => {
      const events: { type: string; at: number }[] = [];
      Reflect.set(window, "holdEvents", events);
      for (const type of ["play", "pause"])
        video.addEventListener(type, () => events.push({ type, at: video.currentTime }));
    });
    await click('.narration-line:first-child [data-action="narration-play-line"]');
    await page.waitForFunction(
      () => {
        const raw: unknown = Reflect.get(window, "holdEvents");
        if (!Array.isArray(raw)) return false;
        const events = raw.filter(
          (event): event is { type: string; at: number } =>
            typeof event === "object" && event !== null && "type" in event && "at" in event,
        );
        const hold = events.findIndex(
          (event) => event.type === "pause" && Math.abs(event.at - 1) < 0.06,
        );
        return hold >= 0 && events.slice(hold + 1).some((event) => event.type === "play");
      },
      { polling: 50, timeout: 10_000 },
    );
    await page.$eval(".media video", (video: HTMLVideoElement) => video.pause());
    await click('[data-action="narration-burn-captions"]');
    await saveDraft();
    assert.equal((await savedProject()).burnCaptions, true);
    await click('[data-action="narration-export"]');
    await page.waitForSelector('[data-action="narration-preview-copy"]');
    await click('[data-action="narration-preview-copy"]');
    await page.waitForFunction(() => !document.querySelector(".media video track"));
    // A playhead on an export is not a source anchor. Switch back without changing the line.
    await click('.narration-line:first-child [data-action="narration-place"]');
    assert.equal(
      await page.$eval(
        '.narration-line:first-child input[data-field="narration-start"]',
        (input) => input.value,
      ),
      clockText(750, "en"),
    );
    report.automaticHold = {
      sourceBoundaryMs: 1000,
      extraMs: 250,
      mainPlayerHeldAndResumed: true,
      exported: true,
    };
    await matrix("editor-voice-hold");
    assert.deepEqual(pageErrors, []);
    return;
  }
  await page.$eval("video", (video) => {
    video.currentTime = 0.9;
    if (video.textTracks[0]) video.textTracks[0].mode = "showing";
  });
  await page.waitForFunction(
    () =>
      (document.querySelector<HTMLVideoElement>("video")?.textTracks[0]?.cues?.length ?? 0) === 1,
    { polling: 100 },
  );
  const track = await page.$eval("video", (video) => ({
    language: video.textTracks[0]?.language,
    text: video.textTracks[0]?.cues?.[0] instanceof VTTCue ? video.textTracks[0].cues[0].text : "",
  }));
  assert.equal(track.language, "pt-BR");
  assert(track.text.includes("Abra as configurações"));
  await page.evaluate(() => {
    const original: unknown = Reflect.get(HTMLAnchorElement.prototype, "click");
    if (typeof original !== "function") throw new Error("Native download is missing");
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download.endsWith(".vtt")) {
        Reflect.apply(original, this, []);
        return;
      }
      const name = this.download;
      void fetch(this.href)
        .then((response) => response.text())
        .then((text) => Reflect.set(window, "narrationVttDownload", { name, text }));
    };
  });
  await click('[data-action="narration-vtt"]');
  await page.waitForFunction(() => Reflect.get(window, "narrationVttDownload") !== undefined, {
    polling: 100,
  });
  const vtt = z
    .object({ name: z.string(), text: z.string() })
    .parse(await page.evaluate((): unknown => Reflect.get(window, "narrationVttDownload")));
  assert(vtt.text.startsWith("WEBVTT\n"));
  assert(vtt.text.includes("00:00:00.750 --> 00:00:01.250"));
  assert(vtt.text.includes("Abra as configurações"));
  await writeFile(resolve(cache, "editor-captions.vtt"), vtt.text);
  await page.$eval(".narration-licenses", (details) => details.setAttribute("open", ""));
  const licenses = await page.$$eval(".narration-licenses a", async (links) =>
    Promise.all(
      links.map(async (link) => ({
        text: link.textContent,
        status: (await fetch(link.href)).status,
      })),
    ),
  );
  assert.equal(licenses.length, 4);
  assert(licenses.every((link) => link.status === 200));
  report.captionDownloadAndLicenses = {
    actualVttBlob: true,
    frozenLanguage: "pt-BR",
    packagedLicenseAndSourceLinks: licenses,
  };
  await page.$eval(".narration-licenses", (details) => details.removeAttribute("open"));
  await matrix("editor-imported-captions");
  report.playheadPlacement = {
    startSeconds: 0.75,
    journalSeconds: 80,
    storedWallDurationSeconds: 90,
    noWallTimeScaling: true,
    importedAudioMs: 500,
    sidecarLanguage: track.language,
  };

  mark("reload-and-conflict");
  await replace(words, "Meu texto continua aqui após recarregar.");
  await page.reload();
  await page.waitForSelector(words);
  assert.equal(
    await page.$eval(words, (input) => (input instanceof HTMLTextAreaElement ? input.value : "")),
    "Meu texto continua aqui após recarregar.",
  );
  // The reloaded draft saves on its own. Then another window saves first, and this window's next
  // edit meets that save: a conflict, with the words typed here kept.
  await saveDraft();
  const second = await browser.newPage();
  await second.goto(editorUrl);
  await second.waitForSelector(words);
  await replace(words, "Texto salvo pela outra janela.", second);
  await saveDraft(second);
  await page.bringToFront();
  await replace(words, "Meu texto mais novo nesta janela.");
  await page.waitForSelector("[data-narration-conflict]");
  assert.equal(
    await page.$eval(words, (input) => (input instanceof HTMLTextAreaElement ? input.value : "")),
    "Meu texto mais novo nesta janela.",
  );
  await matrix("editor-conflict");
  await page.reload();
  await page.waitForSelector("[data-narration-conflict]");
  await click('[data-action="narration-append"]');
  await page.waitForFunction(() => document.querySelectorAll(".narration-line").length === 2, {
    polling: 100,
  });
  assert.equal(await page.$$(".narration-line").then((lines) => lines.length), 2);
  const recovered = await page.$eval(".narration-recovered textarea", (field) =>
    field instanceof HTMLTextAreaElement ? field.value : "",
  );
  assert(recovered.includes("Meu texto mais novo"));
  await lineAction(".narration-line:nth-child(2)", "narration-remove");
  await saveDraft();
  await second.close();
  report.conflict = {
    typedWorkSurvivedReloadAndConflict: true,
    savedLinesKept: true,
    explicitAppendUnplacedWithoutAudio: true,
    earlierTextRetained: true,
  };

  let ownerSession: CDPSession | undefined;
  async function owner() {
    const target = await browser?.waitForTarget(
      (target) => target.url() === `chrome-extension://${id}/offscreen.html`,
    );
    assert(target);
    ownerSession = await target.createCDPSession();
    return ownerSession;
  }
  async function ownerMode(mode: "hold" | "quota" | "normal") {
    const session = ownerSession ?? (await owner());
    await session.send("Runtime.evaluate", {
      expression: `(() => {
      globalThis.narrationProofMode = ${JSON.stringify(mode)};
      globalThis.narrationProofReachedWrite = false;
      globalThis.narrationProofWaiters ??= [];
      if (globalThis.narrationProofInstalled) return;
      globalThis.narrationProofInstalled = true;
      const original = FileSystemFileHandle.prototype.createWritable;
      FileSystemFileHandle.prototype.createWritable = async function (...args) {
        const writable = await Reflect.apply(original, this, args);
        if (!/\\.(webm|mp4)$/.test(this.name)) return writable;
        const realWrite = writable.write.bind(writable);
        writable.write = async function (...writeArgs) {
          globalThis.narrationProofReachedWrite = true;
          if (globalThis.narrationProofMode === 'quota') throw new DOMException('Synthetic disk quota failure', 'QuotaExceededError');
          if (globalThis.narrationProofMode === 'hold') await new Promise(resolve => globalThis.narrationProofWaiters.push(resolve));
          return realWrite(...writeArgs);
        };
        return writable;
      };
    })()`,
    });
  }
  async function waitWrite() {
    await page.waitForFunction(
      async () => {
        const status = (await chrome.storage.local.get("enarro-narration-export"))[
          "enarro-narration-export"
        ];
        return (
          !!status && typeof status === "object" && "state" in status && status.state === "running"
        );
      },
      { polling: 100 },
    );
    for (let i = 0; i < 100; i++) {
      const result = await ownerSession?.send("Runtime.evaluate", {
        expression: "globalThis.narrationProofReachedWrite === true",
        returnByValue: true,
      });
      if (result?.result.value === true) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Offscreen export did not reach its native write");
  }
  async function releaseWrites() {
    await ownerSession?.send("Runtime.evaluate", {
      expression:
        "globalThis.narrationProofMode = 'normal'; globalThis.narrationProofWaiters.splice(0).forEach(resolve => resolve())",
    });
  }
  async function exportStatus() {
    return NarrationExportStatusSchema.parse(
      await page.evaluate(
        async () =>
          (await chrome.storage.local.get("enarro-narration-export"))["enarro-narration-export"],
      ),
    );
  }
  async function rawHash() {
    return page.evaluate(
      (id) =>
        new Promise<string>((resolve, reject) => {
          const open = indexedDB.open("enarro-recordings");
          open.onerror = () => reject(new Error("Source read failed"));
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("chunks");
            const get = tx.objectStore("chunks").get([id, 0]);
            tx.oncomplete = () => {
              const raw: unknown = get.result;
              if (
                !raw ||
                typeof raw !== "object" ||
                !("blob" in raw) ||
                !(raw.blob instanceof Blob)
              ) {
                reject(new Error("Source missing"));
                return;
              }
              void raw.blob
                .arrayBuffer()
                .then((bytes) => crypto.subtle.digest("SHA-256", bytes))
                .then((hash) =>
                  resolve(
                    Array.from(new Uint8Array(hash), (byte) =>
                      byte.toString(16).padStart(2, "0"),
                    ).join(""),
                  ),
                );
              db.close();
            };
          };
        }),
      fixture.id,
    );
  }
  mark("offscreen-export-after-leaving-view");
  await click('[data-action="narration-captions"]');
  await saveDraft();
  await owner();
  await ownerMode("hold");
  // Pause before the owner publishes running, where two setup commands could otherwise pass each other.
  await worker.evaluate(() => {
    const get = chrome.runtime.getContexts.bind(chrome.runtime);
    let held = false;
    Reflect.set(chrome.runtime, "getContexts", (filter: chrome.runtime.ContextFilter) => {
      if (!held && filter.contextTypes?.includes(chrome.runtime.ContextType.TAB)) {
        held = true;
        return new Promise<chrome.runtime.ExtensionContext[]>((resolve) => {
          Reflect.set(globalThis, "narrationReleaseExportSetup", () => {
            Reflect.set(chrome.runtime, "getContexts", get);
            void get(filter).then(resolve);
          });
        });
      }
      return get(filter);
    });
  });
  await click('[data-action="narration-export"]');
  for (let i = 0; i < 100; i++) {
    if (
      await worker.evaluate(
        () => typeof Reflect.get(globalThis, "narrationReleaseExportSetup") === "function",
      )
    )
      break;
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  const blockedPicker = z
    .object({ ok: z.literal(false), error: z.string() })
    .parse(
      await page.evaluate(() =>
        chrome.runtime.sendMessage({ target: "background", type: "open-display" }),
      ),
    );
  assert.equal(blockedPicker.error, "recording-export-busy");
  assert.equal(
    (await browser.pages()).filter((page) => page.url().includes("/capture.html?")).length,
    0,
  );
  const setupRevision = (await savedProject()).revision;
  const duplicateExport = z
    .object({ ok: z.literal(false), error: z.string() })
    .parse(
      await page.evaluate(
        (input) =>
          chrome.runtime.sendMessage({ target: "narration-export", type: "start", ...input }),
        { recordingId: fixture.id, revision: setupRevision },
      ),
    );
  assert.equal(duplicateExport.error, "narration-export-busy");
  await worker.evaluate("narrationReleaseExportSetup()");
  await waitWrite();
  const snapshot = await exportStatus();
  const blockedCapture = z.object({ ok: z.literal(false), error: z.string() }).parse(
    await page.evaluate(() =>
      chrome.runtime.sendMessage({
        target: "background",
        type: "capture-tab",
        tabId: 0,
        title: "Blocked synthetic capture",
      }),
    ),
  );
  assert.equal(blockedCapture.error, "recording-export-busy");
  report.captureCoordination = {
    runningVideoCopyBlockedNewCaptureBeforeAnyStreamRequest: true,
    simultaneousPickerAndDuplicateExportBlockedBeforePublication: true,
  };
  await page.goto(`${baseUrl}#recordings`);
  await exportState("running");
  assert.equal(await page.$(".narration-editor"), null);
  await matrix("export-running-after-leaving-editor");
  await releaseWrites();
  await exportState("complete");
  const complete = await exportStatus();
  assert.equal(complete.revision, snapshot.revision);
  assert(complete.result);
  await page.goto(editorUrl);
  await page.waitForSelector('[data-action="narration-preview-copy"]');
  await click('[data-action="narration-preview-copy"]');
  await page.waitForFunction(
    () => (document.querySelector<HTMLVideoElement>("video")?.readyState ?? 0) >= 2,
    { polling: 100 },
  );
  await page.$eval("video", async (video) => {
    await video.play();
  });
  await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("video")?.ended, {
    polling: 100,
    timeout: 15_000,
  });
  assert.equal(await rawHash(), fixture.hash);
  await replace(words, "Edição posterior à cópia concluída.");
  await saveDraft();
  await page.waitForFunction(
    () =>
      document
        .querySelector(".narration-exports")
        ?.textContent.includes("current draft has newer edits"),
    { polling: 100 },
  );
  await matrix("editor-older-completed-copy");
  report.offscreenExport = {
    continuedWithoutEditor: true,
    completedMarker: complete.result.name,
    nativeWebMPlaybackEnded: true,
    originalSha256: fixture.hash,
    sourceHashUnchanged: true,
    oldRevisionLabel: true,
  };

  mark("cancel-quota-and-owner-restart");
  await ownerMode("hold");
  await click('[data-action="narration-export"]');
  await waitWrite();
  await click(".narration-export-notice button");
  await releaseWrites();
  await exportState("cancelled");
  assert(await page.$('[data-action="narration-download-copy"]'));
  await ownerMode("quota");
  await click('[data-action="narration-export"]');
  await exportState("failed");
  assert(await page.$('[data-action="narration-download-copy"]'));
  await shot("editor-export-failed-with-earlier-copy");
  await ownerMode("hold");
  await click('[data-action="narration-export"]');
  await waitWrite();
  await worker.evaluate(() => chrome.offscreen.closeDocument());
  ownerSession = undefined;
  await page.evaluate(() =>
    chrome.runtime.sendMessage({ target: "narration-export", type: "status" }),
  );
  await exportState("interrupted");
  assert.equal(await rawHash(), fixture.hash);
  const interrupted = await exportStatus();
  assert.equal(interrupted.id, (await exportStatus()).id);
  await shot("editor-owner-restart-interrupted");
  const publishedButUnacknowledged = NarrationExportStatusSchema.parse({
    ...complete,
    id: crypto.randomUUID(),
    state: "running",
    progress: 0.99,
    baselineName: null,
    result: null,
  });
  await worker.evaluate(() => chrome.offscreen.closeDocument());
  ownerSession = undefined;
  await page.evaluate(
    (status) => chrome.storage.local.set({ "enarro-narration-export": status }),
    publishedButUnacknowledged,
  );
  await page.evaluate(() =>
    chrome.runtime.sendMessage({ target: "narration-export", type: "status" }),
  );
  await exportState("complete");
  assert.equal((await exportStatus()).result?.name, complete.result.name);
  report.exportRecovery = {
    cancelRetainedEarlierCopy: true,
    syntheticQuotaFailureRetainedEarlierCopy: true,
    actualOffscreenCloseMarkedInterrupted: true,
    existingNativeReadyMarkerRecoveredFromSimulatedLostStatusCommit: true,
    noAutomaticReplay: true,
  };

  mark("explicit-generated-copy-cleanup");
  const draftBeforeCleanup = await savedProject();
  await click('[data-action="narration-cleanup"]');
  await click('[data-action="narration-clean-confirm"]');
  await page.waitForFunction(
    () => !document.querySelector('[data-action="narration-download-copy"]'),
    { polling: 100 },
  );
  assert.deepEqual(await savedProject(), draftBeforeCleanup);
  assert.equal(await rawHash(), fixture.hash);
  const generatedNames = await page.evaluate(async () => {
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle("narrated");
    const names: string[] = [];
    for await (const name of directory.keys()) names.push(name);
    return names;
  });
  assert.deepEqual(generatedNames, []);
  report.cleanup = {
    generatedCopiesRemovedOnlyByExplicitAction: true,
    originalAndDraftAndLineAudioKept: true,
  };
  await shot("editor-generated-copies-cleaned");

  mark("plan-draft-from-step-times");
  // An agent recording: each plan line starts where the agent said that step began, and the
  // logged steps show the same times. A step it never reached stays unplaced.
  const planSteps = [
    "Open the settings page",
    "Turn on email alerts and check the saved address",
    "Save the changes",
  ] as const;
  const planRecordingId = crypto.randomUUID();
  const planEntry = (
    atMs: number,
    kind: JournalEntry["kind"],
    label: string,
    planStep: number,
    outcome: JournalEntry["outcome"] = "ok",
  ) =>
    JournalEntrySchema.parse({
      id: crypto.randomUUID(),
      recordingId: planRecordingId,
      atMs,
      durationMs: 1,
      kind,
      label,
      outcome,
      url: "http://localhost/synthetic/settings",
      error: null,
      planStep,
    });
  const planEntries = [
    // A page read never places a line.
    planEntry(400, "inspect", "", 1),
    planEntry(1_000, "click", "Settings", 1),
    planEntry(2_200, "navigate", "http://localhost/synthetic/alerts", 2),
    // The agent went back to step 1. The step still starts at its first entry.
    planEntry(3_000, "scroll", "down", 1),
    // A skipped action never ran, so step 3 has no time.
    planEntry(3_600, "click", "Save", 3, "declined"),
  ];
  const planRun = RunSchema.parse({
    id: crypto.randomUUID(),
    recordingId: planRecordingId,
    tabId: 1,
    draft: {
      goal: "Turn on email alerts in the synthetic settings",
      instructions: "",
      allowedOrigins: ["http://localhost"],
      language: "en",
    },
    title: "Email alerts",
    plan: planSteps,
    status: "complete",
    source: "tab",
    startedAt: Date.now() - 6_000,
    updatedAt: Date.now(),
    turns: 4,
    inputTokens: 0,
    outputTokens: 0,
    usageUnknown: false,
    pending: null,
    message: "",
    error: null,
  });
  await page.evaluate(
    ({ sourceId, recordingId, entries, run }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("enarro-recordings");
        open.onerror = () => reject(new Error("Plan fixture storage failed"));
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(["recordings", "chunks", "journal", "runs"], "readwrite");
          // The same synthetic video, under a recording an agent made.
          const source = tx.objectStore("chunks").get([sourceId, 0]);
          source.onsuccess = () => {
            const raw: unknown = source.result;
            if (
              !raw ||
              typeof raw !== "object" ||
              !("blob" in raw) ||
              !(raw.blob instanceof Blob)
            ) {
              tx.abort();
              return;
            }
            const now = Date.now();
            tx.objectStore("recordings").add({
              id: recordingId,
              title: "Email alerts",
              source: "tab",
              owner: "offscreen",
              language: "en",
              tabId: null,
              status: "complete",
              startedAt: now - 6000,
              updatedAt: now,
              endedAt: now,
              durationMs: 6000,
              bytes: raw.blob.size,
              chunks: 1,
              mimeType: raw.blob.type,
              width: 640,
              height: 360,
              error: null,
            });
            tx.objectStore("chunks").add({ recordingId, sequence: 0, blob: raw.blob });
            for (const entry of entries) tx.objectStore("journal").add(entry);
            tx.objectStore("runs").add(run);
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => {
            db.close();
            reject(new Error("Plan fixture seed failed"));
          };
        };
      }),
    { sourceId: fixture.id, recordingId: planRecordingId, entries: planEntries, run: planRun },
  );
  await page.goto(`${baseUrl}#recording/email-alerts~${planRecordingId}`);
  await page.reload();
  const planLoggedSteps = await loggedSteps();
  await page.goto(`${baseUrl}#recording/email-alerts~${planRecordingId}/voice`);
  await page.waitForFunction(
    (count) => document.querySelectorAll(".narration-line").length === count,
    { polling: 100 },
    planSteps.length,
  );
  const planDraft = await page.$$eval(".narration-line", (lines) =>
    lines.map((line) => {
      const start = line.querySelector('[data-field="narration-start"]');
      const text = line.querySelector('[data-field="narration-text"]');
      return {
        start: start instanceof HTMLInputElement ? start.value : null,
        text: text instanceof HTMLTextAreaElement ? text.value : null,
      };
    }),
  );
  assert.deepEqual(planDraft, [
    { start: clockText(1_000, "en"), text: planSteps[0] },
    { start: clockText(2_200, "en"), text: planSteps[1] },
    { start: "", text: planSteps[2] },
  ]);
  // Dragging line 1's block on the timeline moves its start in tenths of a second, and the edit
  // saves on its own. Typing the time back restores the draft for the checks below.
  const block = await page.waitForSelector(".timeline-block");
  const box = await block?.boundingBox();
  const trackBox = await page.$eval(
    ".script-timeline",
    (track) => track.getBoundingClientRect().width,
  );
  assert(box, "Line 1 has a block on the timeline");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + trackBox * 0.1, box.y + box.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  const firstStart = '.narration-line:first-child [data-field="narration-start"]';
  await page.waitForFunction(
    (selector, before) => {
      const field = document.querySelector(selector);
      return field instanceof HTMLInputElement && field.value !== before;
    },
    { polling: 100 },
    firstStart,
    clockText(1_000, "en"),
  );
  const dragged = await page.$eval(firstStart, (field) =>
    field instanceof HTMLInputElement ? field.value : "",
  );
  assert.match(
    dragged,
    /^0:01\.[4-8]$/,
    `A tenth of the track moves the start about 0.6 s: ${dragged}`,
  );
  await saveDraft();
  await page.click(firstStart, { count: 3 });
  await page.keyboard.type(clockText(1_000, "en"));
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    (selector, value) => {
      const field = document.querySelector(selector);
      return field instanceof HTMLInputElement && field.value === value;
    },
    { polling: 100 },
    firstStart,
    clockText(1_000, "en"),
  );
  await saveDraft();
  report.timelineDrag = { draggedStart: dragged, savedOnItsOwn: true };
  const stepAction = (control: string) => filled(en.stepClick, { control });
  assert.deepEqual(planLoggedSteps, [
    {
      time: timecode(1_000),
      label: filled(en.stepClickDone, { control: "Settings" }),
      note: en.operationReturned,
      outcome: "ok",
    },
    {
      time: timecode(2_200),
      label: filled(en.stepNavigateDone, { page: "localhost/synthetic/alerts" }),
      note: en.operationReturned,
      outcome: "ok",
    },
    {
      time: timecode(3_000),
      label: en.stepScrollDownDone,
      note: en.operationReturned,
      outcome: "ok",
    },
    {
      time: timecode(3_600),
      label: filled(en.stepSkipped, { step: stepAction("Save") }),
      note: null,
      outcome: "declined",
    },
  ]);
  // With captions on, line 1 ends where line 2 starts instead of running into it.
  // A line with no start has no end yet.
  await click('[data-action="narration-captions"]');
  await page.waitForSelector('[data-field="narration-end"]');
  assert.deepEqual(
    await page.$$eval('[data-field="narration-end"]', (inputs) =>
      inputs.map((input) => (input instanceof HTMLInputElement ? input.value : null)),
    ),
    [clockText(2_200, "en"), clockText(2_200 + captionDurationMs(planSteps[1]), "en")],
  );
  await shot("editor-plan-draft-from-step-times");
  report.planDraft = {
    linesInPlanOrder: true,
    startsFromStepTimesSeconds: [1, 2.2, null],
    pageReadAndSkippedActionPlaceNothing: true,
    earliestEntryWhenTheAgentWentBack: true,
    captionEndsAtNextLineSeconds: 1.2,
    loggedStepTimesMatch: true,
  };
  await ownVoice();
  assert.equal(pageErrors.length, 0, pageErrors.join("\n"));
  report.pageErrors = pageErrors;
  report.limits = [
    "Synthetic source seeded into local storage; native tab-capture consent is covered separately by browser-proof.ts.",
    "Quota is an injected native-write failure, not a full disk.",
    "No paid model or production endpoint used.",
    "The speech provider was a loopback server. The offscreen page sent the Google host to it, and the proof answered Chrome's permission prompt.",
  ];
}
try {
  await runProof();
} catch (error) {
  failed = true;
  report.failedPhase = phase;
  report.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(report.error);
  const offscreenTarget = browser
    ?.targets()
    .find((target) => target.url().includes("offscreen.html"));
  if (offscreenTarget) {
    const session = await offscreenTarget.createCDPSession();
    report.offscreenApis = await session.send("Runtime.evaluate", {
      expression:
        "JSON.stringify({runtime:Object.keys(chrome.runtime),storage:typeof chrome.storage,contexts:typeof chrome.runtime.getContexts})",
      returnByValue: true,
    });
  }
  const debugWorker = await browser
    ?.targets()
    .find((target) => target.type() === TargetType.SERVICE_WORKER)
    ?.worker();
  report.ownerDebug = await debugWorker?.evaluate((): unknown =>
    Reflect.get(globalThis, "narrationOwnerDebug"),
  );
  const pages = await browser?.pages();
  const last =
    pages?.find((page) => page.url().includes("library.html#recording/")) ?? pages?.at(-1);
  if (last) {
    report.failureUi = await last
      .evaluate(async () => {
        const status: unknown = await chrome.runtime.sendMessage({
          target: "narration-export",
          type: "status",
        });
        return {
          language: document.documentElement.lang,
          text: document.body.innerText,
          video: document.querySelector<HTMLVideoElement>("video")?.error?.message ?? null,
          status,
        };
      })
      .catch(() => null);
    report.pageErrors = pageErrors;
    await last
      .screenshot({ path: resolve(cache, "failure.png"), fullPage: true })
      .catch(() => undefined);
  }
} finally {
  await browser?.close();
  await speechFixture.stop();
  report.passed = !failed;
  await writeFile(resolve(cache, "report.json"), `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
}
console.log(JSON.stringify({ passed: !failed, phase, evidence: cache }));
if (failed) process.exit(1);
