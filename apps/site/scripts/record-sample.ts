/// <reference types="chrome" />
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, copyFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import puppeteer, { TargetType, type Page } from "puppeteer-core";
import { z } from "zod";
import { createProofServer } from "../../../scripts/proof-server.ts";
import { RunSchema } from "../../extension/src/shared/agent.ts";
import {
  RecordingSchema,
  StatusSchema,
  type BackgroundRequest,
} from "../../extension/src/shared/protocol.ts";
import en from "../../extension/src/i18n/locales/en.json";

// Manual, local-only authoring check. It is not part of build or CI. The source is real
// chrome.tabCapture of local scripts/proof-server.ts pages.
//
//   bun apps/site/scripts/record-sample.ts                       scripted, no AI (the test pages)
//   ENARRO_SAMPLE_GEMINI_KEY=... bun apps/site/scripts/record-sample.ts --ai
//
// --ai is the site's sample: a real model (Google Gemini, the person's own key) plans and drives
// Enarro on Fennel, the film's made-up app, while this script plays the person: it answers the
// agent's question, presses Start recording, allows each action and signs in at Fennel ID when
// the agent hands over. Each attempt is a paid model run; the script stops after three.
const root = resolve(import.meta.dirname, "../../..");
const { values } = parseArgs({
  options: {
    "duration-seconds": { type: "string" },
    "out-dir": { type: "string" },
    ai: { type: "boolean" },
  },
});
const ai = values.ai === true;
const durationSeconds = Number(values["duration-seconds"] ?? 0);
// ponytail: final sample export buffers bytes, so this check stops at ten minutes. Hour-scale checks need streamed downloads.
assert(Number.isSafeInteger(durationSeconds) && durationSeconds >= 0 && durationSeconds <= 600);
assert(durationSeconds === 0 || values["out-dir"], "Long checks need a separate --out-dir");
assert(
  !ai || durationSeconds === 0,
  "--ai records the run as it is; it takes no --duration-seconds",
);
const geminiKey = process.env.ENARRO_SAMPLE_GEMINI_KEY ?? "";
assert(!ai || /^AIza[\w-]{30,}$/.test(geminiKey), "--ai needs ENARRO_SAMPLE_GEMINI_KEY");
const MODEL = "gemini-3.8-flash";
const MODEL_HOST = "https://generativelanguage.googleapis.com";
const GOAL =
  "Make a help video that shows how to connect a calendar in Fennel. I'll sign in to Fennel ID myself.";
const REPLY = "Just this tab. I'll sign in to Fennel ID myself.";
// The tab's own area: Chrome records it in that shape (16:9), at density 1 in headless Chrome.
const TAB = { width: 1280, height: 720 };
const assets = values["out-dir"]
  ? resolve(values["out-dir"])
  : resolve(import.meta.dirname, "../assets/sample");
if (values["out-dir"] && existsSync(assets))
  assert.equal((await readdir(assets)).length, 0, "Use an empty output folder");
const cache = values["out-dir"]
  ? resolve(assets, "evidence")
  : resolve(homedir(), ".cache/enarro/site/sample");
const downloads = resolve(cache, "downloads");
await rm(downloads, { recursive: true, force: true });
await mkdir(downloads, { recursive: true });
await mkdir(assets, { recursive: true });
const chromePath =
  process.env.ENARRO_TEST_CHROME ??
  resolve(
    homedir(),
    ".cache/puppeteer/chrome/mac-151.0.7922.47/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The window was the wrong size for the tab: try again with this toolbar height. */
class WindowSize extends Error {
  constructor(readonly toolbar: number) {
    super(`the window needs ${toolbar} px for its toolbar`);
  }
}

const server = createProofServer();
const attempts = ai ? 3 : 1;
let outcome: Awaited<ReturnType<typeof record>> | undefined;
try {
  // What the window takes from the tab: Chrome's toolbar (87 px in Chrome for Testing 151), plus
  // the "started debugging this browser" bar (56 px) when the recorded tab is in front, as it is
  // in the scripted take. A take that comes out another height starts again in a window corrected
  // by the difference.
  let toolbar = ai ? 87 : 143;
  for (let attempt = 1; attempt <= attempts && !outcome; attempt++) {
    try {
      outcome = await record(toolbar);
    } catch (error) {
      if (error instanceof WindowSize && error.toolbar !== toolbar) {
        toolbar = error.toolbar;
        attempt--;
        continue;
      }
      console.error(`Attempt ${attempt} of ${attempts} failed: ${String(error)}`);
      if (attempt === attempts) throw error;
    }
  }
} finally {
  await server.stop(true);
}
console.log(
  `Sample and exact built-UI exports: ${assets}. Inspect decoded privacy frames in ${cache} before publishing.`,
);

async function record(toolbar: number) {
  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    protocolTimeout: 60_000,
    enableExtensions: true,
    // No emulated viewport: the page draws at the window's real size, which is what Chrome records.
    defaultViewport: null,
    args: [
      "--lang=en-US",
      `--window-size=${TAB.width},${TAB.height + toolbar}`,
      `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1${ai ? `, EXCLUDE ${new URL(MODEL_HOST).hostname}` : ""}`,
    ],
  });
  try {
    const id = await browser.installExtension(resolve(root, "apps/extension/dist/chrome-mv3"));
    const extension = [...(await browser.extensions()).values()].find((item) => item.id === id);
    assert(extension, "Built Enarro extension must load");
    const fixture = await browser.newPage();
    await fixture.setRequestInterception(true);
    fixture.on("request", (request) => {
      if (new URL(request.url()).origin !== "http://localhost:43127") {
        void request.abort();
        return;
      }
      // The scripted steps come one after the other at machine speed: give each page time to be seen.
      if (!ai && request.isNavigationRequest() && !request.url().endsWith("/start")) {
        setTimeout(() => {
          void request.continue();
        }, 1600);
      } else void request.continue();
    });
    await fixture.goto(`http://localhost:43127/${ai ? "fennel" : "start"}`, { waitUntil: "load" });
    const ui = await browser.newPage();
    await ui.goto(`chrome-extension://${id}/library.html`, { waitUntil: "load" });
    await ui.waitForSelector(".empty");
    await ui.evaluate("chrome.storage.local.set({'enarro:language': 'en'})");
    await ui.waitForFunction(() => document.documentElement.lang === "en");
    // A tab must not change sides during a take: Chrome lays out a tab in the back without the
    // debugging bar and shrinks it when it comes forward, which would letterbox the rest of the
    // take. The scripted take keeps the recorded tab in front; the AI take keeps its panel there.
    await fixture.bringToFront();
    await extension.triggerAction(fixture);
    await ui.evaluate("chrome.sidePanel.setOptions({ enabled: false })");
    async function request(message: BackgroundRequest): Promise<unknown> {
      console.log(`Local sample: ${message.type}`);
      const response: unknown = await ui.evaluate(
        `chrome.runtime.sendMessage(${JSON.stringify(message)})`,
      );
      assert(
        typeof response === "object" &&
          response !== null &&
          "ok" in response &&
          response.ok === true &&
          "data" in response,
        `Local extension request failed: ${JSON.stringify(response)}`,
      );
      return response.data;
    }
    const status = StatusSchema.parse(await request({ target: "background", type: "status" }));
    assert(status.target, "The fixture tab must be selected");

    let modelCalls = 0;
    let saved: z.infer<typeof RecordingSchema>;
    if (ai) {
      ({ saved, modelCalls } = await runWithAi(browser, await panelWindow(browser), fixture, id));
    } else {
      assert(status.target.url === "http://localhost:43127/start");
      const recording = RecordingSchema.parse(
        await request({
          target: "background",
          type: "capture-tab",
          tabId: status.target.id,
          title: status.target.title,
        }),
      );
      await pause(1800);
      await request({ target: "background", type: "run-proof", recordingId: recording.id });
      assert.equal(new URL(fixture.url()).pathname, "/finish");
      if (durationSeconds > 0) {
        await fixture.evaluate(() => {
          const clock = document.createElement("p");
          const started = performance.now();
          document.body.append(clock);
          setInterval(() => {
            clock.textContent = `Local capture check: ${Math.floor((performance.now() - started) / 1000)} s`;
          }, 250);
        });
        console.log(`Local sample: holding native capture for ${durationSeconds} seconds`);
        await pause(durationSeconds * 1000);
      }
      await pause(4000);
      saved = RecordingSchema.parse(
        await request({ target: "background", type: "stop", recordingId: recording.id }),
      );
    }
    assert.equal(saved.status, "complete");
    // A tab in the background does not load its video: the library must be the one in front.
    await ui.bringToFront();
    await ui.goto(`chrome-extension://${id}/library.html`, { waitUntil: "load" });
    await ui.waitForSelector(".state.complete");
    const media = await exportFiles(browser, ui, saved, toolbar);
    await writeSource(browser, saved, media, modelCalls);
    return { saved, media, modelCalls };
  } finally {
    await browser.close();
  }
}

/**
 * The person's part of an AI run, driven from the panel page: one model, one goal, then whatever
 * the run asks for until it ends. Returns the saved recording and how many model requests left
 * the worker.
 */
async function runWithAi(
  browser: Awaited<ReturnType<typeof puppeteer.launch>>,
  panel: Page,
  fixture: Page,
  id: string,
): Promise<{ saved: z.infer<typeof RecordingSchema>; modelCalls: number }> {
  const workerTarget = await browser.waitForTarget(
    (target) =>
      target.type() === TargetType.SERVICE_WORKER &&
      target.url().startsWith(`chrome-extension://${id}/`),
  );
  // Count every request to the model's host, as the worker sends it.
  let modelCalls = 0;
  const network = await workerTarget.createCDPSession();
  await network.send("Network.enable");
  network.on("Network.requestWillBeSent", (event) => {
    if (event.request.url.startsWith(MODEL_HOST)) modelCalls++;
  });
  // Headless Chrome shows no permission prompt, so the person's Allow, for the model's host and for
  // the site the plan opens, is answered here. Chrome's own answer stands for every other origin.
  const worker = await workerTarget.worker();
  assert(worker, "The extension worker must be running");
  await worker.evaluate(
    (allowed) => {
      const contains = chrome.permissions.contains.bind(chrome.permissions);
      chrome.permissions.contains = async (request) =>
        (await contains(request)) ||
        (request.origins ?? []).every((origin) => allowed.includes(origin));
    },
    // Host patterns carry no port: the fixture is `http://localhost/*` to Chrome.
    [`${MODEL_HOST}/*`, "http://localhost/*"],
  );
  const grant = () => {
    chrome.permissions.request = () => Promise.resolve(true);
  };
  await panel.evaluateOnNewDocument(grant);
  await panel.goto(`chrome-extension://${id}/sidepanel.html#chat`, { waitUntil: "load" });

  // Headless Chrome shows one page at a time, and a page in the back does not render: the panel
  // comes forward. The recorded tab, now in the back, is still recorded, and Chrome does not
  // resize it for the debugging bar while it stays there.
  await panel.bringToFront();
  await panel.waitForFunction(() => document.visibilityState === "visible", { polling: 100 });
  // Your own AI: Google Gemini with the person's key, kept for this session only.
  await (await panel.waitForSelector('.welcome .ai-choice input[value="own"]'))?.click();
  await panel.select('.welcome select[name="provider"]', "google");
  await panel.waitForSelector(".welcome .settings-form");
  // The model field starts on the preset's default; it is cleared, then typed like a person would.
  await panel.$eval(".welcome .settings-form input[list]", (input) => {
    if (!(input instanceof HTMLInputElement)) throw new Error("Missing model field");
    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await panel.type(".welcome .settings-form input[list]", MODEL);
  await panel.type('.welcome .settings-form input[type="password"]', geminiKey);
  await panel.click('.welcome .settings-form button[type="submit"]');
  await panel.waitForSelector(".welcome .suggestions", { timeout: 15_000 });

  await panel.type("#chat-input", GOAL, { delay: 20 });
  await panel.click(".composer button.send");

  const runStatus = async () =>
    z
      .object({ ok: z.literal(true), data: RunSchema.nullable() })
      .parse(
        await panel.evaluate(() => chrome.runtime.sendMessage({ target: "agent", type: "status" })),
      ).data;
  const clickLabel = (label: string) =>
    panel.evaluate((text) => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => !item.disabled && item.textContent.trim() === text,
      );
      if (!button) return false;
      button.click();
      return true;
    }, label);

  const deadline = Date.now() + 10 * 60_000;
  let questions = 0;
  let last = "";
  for (;;) {
    assert(Date.now() < deadline, "The run did not finish within ten minutes");
    const run = await runStatus();
    const now = run?.status ?? "none";
    if (now !== last)
      console.log(`AI sample: ${now}${run?.plan.length ? `, ${run.plan.length} steps` : ""}`);
    last = now;
    switch (now) {
      case "question": {
        assert(++questions <= 3, "The agent asked more than three questions");
        await panel.waitForSelector(".composer #chat-input:not(:disabled)");
        const picked = await panel.evaluate(() => {
          const chips = [
            ...document.querySelectorAll<HTMLButtonElement>(
              ".answer-choices .answer-chip:not(:disabled)",
            ),
          ];
          const chip = chips.find(
            (item) => /tab/i.test(item.textContent) && !/screen/i.test(item.textContent),
          );
          chip?.click();
          return chip?.textContent ?? null;
        });
        if (!picked) {
          await panel.type("#chat-input", REPLY, { delay: 20 });
          await panel.click(".composer button.send");
        }
        await panel.waitForFunction(
          async () => {
            const reply: unknown = await chrome.runtime.sendMessage({
              target: "agent",
              type: "status",
            });
            return !(
              typeof reply === "object" &&
              reply &&
              "data" in reply &&
              JSON.stringify(reply.data).includes('"status":"question"')
            );
          },
          { polling: 250, timeout: 120_000 },
        );
        break;
      }
      case "approval": {
        // The plan is ready: record this tab.
        await pause(1200);
        await panel.click('[data-action="start-recording"]');
        await panel.waitForSelector(".live-bar, .start-panel .feedback.error", { timeout: 30_000 });
        const error = await panel.$(".start-panel .feedback.error");
        assert(
          !error,
          `Start recording failed: ${await error?.evaluate((item) => item.textContent)}`,
        );
        break;
      }
      case "action": {
        const allow = await panel.waitForSelector('[data-action="allow"]:not(:disabled)', {
          timeout: 30_000,
        });
        await pause(900);
        await allow?.click();
        await panel.waitForFunction(
          () => !document.querySelector('[data-action="allow"]:not(:disabled)'),
          { polling: 100, timeout: 30_000 },
        );
        break;
      }
      case "takeover": {
        // The person signs in at Fennel ID, then gives control back.
        if (new URL(fixture.url()).pathname === "/fennel/id") {
          await pause(1500);
          if (!(await fixture.$eval("#email", (input) => (input as HTMLInputElement).value)))
            await fixture.type("#email", "maya@fennel.example", { delay: 70 });
          await fixture.type("#password", "fennel-sample-only", { delay: 70 });
          await pause(500);
          await Promise.all([fixture.waitForNavigation(), fixture.click('button[type="submit"]')]);
          await pause(1200);
        }
        assert(await clickLabel(en.giveBack), "Give control back must be on screen");
        await panel.waitForFunction(
          async () => {
            const reply: unknown = await chrome.runtime.sendMessage({
              target: "agent",
              type: "status",
            });
            return !JSON.stringify(reply).includes('"status":"takeover"');
          },
          { polling: 250, timeout: 30_000 },
        );
        break;
      }
      case "complete": {
        assert(run?.recordingId, "A finished run names its recording");
        assert.equal(
          new URL(fixture.url()).pathname,
          "/fennel/connected",
          "The run reached the connected calendar",
        );
        const saved = await waitForSaved(panel, run.recordingId);
        return { saved, modelCalls };
      }
      case "stopped":
      case "failed":
        throw new Error(`The run ended as ${now}`);
      default:
        await pause(250);
    }
  }
}

/** The panel in a window of its own, so the recorded tab stays in front of its window. */
async function panelWindow(browser: Awaited<ReturnType<typeof puppeteer.launch>>): Promise<Page> {
  const session = await browser.target().createCDPSession();
  await session.send("Target.createTarget", { url: "about:blank", newWindow: true });
  const target = await browser.waitForTarget(
    (item) => item.type() === TargetType.PAGE && item.url() === "about:blank",
  );
  const page = await target.page();
  assert(page, "The panel window must open");
  return page;
}

async function waitForSaved(
  page: Page,
  recordingId: string,
): Promise<z.infer<typeof RecordingSchema>> {
  for (let tries = 0; tries < 120; tries++) {
    const rows: unknown = await page.evaluate(
      () =>
        new Promise((done, fail) => {
          const open = indexedDB.open("enarro-recordings");
          open.onerror = () => fail(new Error("storage-unavailable"));
          open.onsuccess = () => {
            const request = open.result
              .transaction("recordings")
              .objectStore("recordings")
              .getAll();
            request.onsuccess = () => done(request.result);
            request.onerror = () => fail(new Error("storage-request-failed"));
          };
        }),
    );
    const saved = RecordingSchema.array()
      .parse(rows)
      .find((row) => row.id === recordingId);
    if (saved?.status === "complete") return saved;
    await pause(500);
  }
  throw new Error("The run's recording was not saved");
}

/** The video's bytes and the text exports, through the real UI buttons, then the poster frames. */
async function exportFiles(
  browser: Awaited<ReturnType<typeof puppeteer.launch>>,
  ui: Page,
  saved: z.infer<typeof RecordingSchema>,
  toolbar: number,
) {
  const click = async (label: string) => {
    await ui.evaluate((label) => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => item.textContent === label && !item.disabled,
      );
      if (!button) throw new Error(`Missing enabled button: ${label}`);
      button.click();
    }, label);
  };
  await ui.click('[data-action="preview"]');
  await ui.waitForFunction(() => {
    const video = document.querySelector("video");
    return video && video.readyState >= 2 && video.videoWidth > 0;
  });
  const media = await ui.$eval("video", async (video) => {
    const response = await fetch(video.src);
    const blob = await response.blob();
    // The browser's own encoder: a string built byte by byte takes minutes for a 720p take.
    const base64 = await new Promise<string>((done, fail) => {
      const reader = new FileReader();
      reader.onload = () =>
        typeof reader.result === "string"
          ? done(reader.result.split(",")[1] ?? "")
          : fail(new Error("The recording could not be read"));
      reader.onerror = () => fail(new Error("The recording could not be read"));
      reader.readAsDataURL(blob);
    });
    return {
      base64,
      width: video.videoWidth,
      height: video.videoHeight,
      duration: video.duration,
      mime: response.headers.get("content-type"),
    };
  });
  assert(media.mime?.startsWith("video/mp4"));
  assert(media.duration > 5, "A readable, uncut sample must retain its waits");
  assert(media.duration >= durationSeconds, "Native video must retain the long capture interval");
  if (media.width !== TAB.width)
    throw new Error(`The video is ${media.width} px wide, not ${TAB.width}`);
  if (media.height !== TAB.height) throw new WindowSize(toolbar + TAB.height - media.height);
  const videoBytes = Buffer.from(media.base64, "base64");
  assert.equal(videoBytes.length, saved.bytes, "Every finalized byte must reach the video");
  await Bun.write(resolve(assets, "walkthrough.mp4"), videoBytes);
  const downloadsSession = await browser.target().createCDPSession();
  await downloadsSession.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloads,
  });
  await ui.$eval(".more-exports", (element) => {
    if (element instanceof HTMLDetailsElement) element.open = true;
  });
  for (const [label, suffix] of [
    [en.downloadJournal, "json"],
    [en.downloadCaptions, "vtt"],
    [en.downloadGuide, "md"],
  ] as const) {
    // Labels come from the real built UI; no reconstructed text exports.
    const names = await ui.$$eval(".recording-row button", (buttons) =>
      buttons.map((item) => item.textContent),
    );
    assert(names.includes(label), `Export control ${label} must exist: ${names.join(", ")}`);
    await click(label);
    let file: string | undefined;
    for (let attempt = 0; attempt < 50; attempt++) {
      file = (await readdir(downloads)).find((name) => name.endsWith(`.${suffix}`));
      if (file) break;
      await pause(100);
    }
    assert(file, `Missing real .${suffix} download`);
    await copyFile(resolve(downloads, file), resolve(assets, `walkthrough.${suffix}`));
  }
  const exported = await Promise.all(
    ["walkthrough.json", "walkthrough.md", "walkthrough.vtt"].map((name) =>
      Bun.file(resolve(assets, name)).text(),
    ),
  );
  for (const text of exported) {
    assert(!text.includes("not-a-real-password") && !text.includes("fennel-sample-only"));
    assert(!/AIza[\w-]{30,}/.test(text), "No key in an export");
  }
  // Extract poster and a contact sheet from the actual decoded recording.
  const frames = await ui.$eval("video", async (video) => {
    const images: string[] = [];
    for (const fraction of [0.05, 0.3, 0.6, 0.9]) {
      video.currentTime = video.duration * fraction;
      await new Promise<void>((done) =>
        video.addEventListener("seeked", () => done(), { once: true }),
      );
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Missing canvas for decoded-frame privacy review");
      ctx.drawImage(video, 0, 0);
      images.push(canvas.toDataURL("image/webp", 0.85).split(",")[1] ?? "");
    }
    return images;
  });
  for (const [index, frame] of frames.entries())
    await Bun.write(resolve(cache, `frame-${index}.webp`), Buffer.from(frame, "base64"));
  // The poster is the first frame of the take, before the agent's first move.
  assert(frames[0]);
  await Bun.write(resolve(assets, "poster.webp"), Buffer.from(frames[0], "base64"));
  await rm(resolve(assets, "poster.png"), { force: true });
  return { width: media.width, height: media.height, duration: media.duration, mime: media.mime };
}

async function writeSource(
  browser: Awaited<ReturnType<typeof puppeteer.launch>>,
  saved: z.infer<typeof RecordingSchema>,
  media: Awaited<ReturnType<typeof exportFiles>>,
  modelCalls: number,
): Promise<void> {
  const files = [];
  for (const entry of await readdir(assets, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === "source.json") continue;
    const name = entry.name;
    const bytes = new Uint8Array(await Bun.file(resolve(assets, name)).arrayBuffer());
    files.push({
      name,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  const run = ai
    ? {
        source:
          "Real tab capture through the built Enarro extension, driven by a real model. Fennel is a made-up app served by scripts/proof-server.ts.",
        scripted: false,
        provider: "Google Gemini, the person's own key",
        model: MODEL,
        goal: GOAL,
        modelCalls,
        simulations:
          "Headless Chrome shows no permission prompt, so this script answered Chrome's host-permission prompt for the model's host. The script also played the person: it answered the agent, pressed Start recording, allowed each action and signed in at Fennel ID with made-up values while it had control. No capture or model response was simulated.",
      }
    : {
        source:
          "Real tab capture through the built Enarro extension. Local scripts/proof-server.ts pages only.",
        scripted: true,
        modelCalls: 0,
        simulations:
          "No capture, permission or provider responses simulated. Local fixture navigation responses delayed 1600 ms for readability. No screen picker exercised.",
      };
  await Bun.write(
    resolve(assets, "source.json"),
    JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        browser: await browser.version(),
        language: "en",
        ...run,
        realAccounts: false,
        audio: false,
        untouchedVideo: true,
        minimumHoldSeconds: durationSeconds,
        captureDurationMs: saved.durationMs,
        chunks: saved.chunks,
        bytes: saved.bytes,
        media: {
          width: media.width,
          height: media.height,
          durationSeconds: media.duration,
          mimeType: media.mime,
        },
        files,
      },
      null,
      2,
    ) + "\n",
  );
}
