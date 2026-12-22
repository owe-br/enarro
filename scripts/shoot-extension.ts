/**
 * Chrome Web Store screenshots (1280×800 PNGs in `docs/chrome-web-store/`), two per supported
 * language (`en`, `pt-BR`, `es`), each beside Fennel, a made-up app: the video templates a new chat
 * opens on (`screenshot-<language>-templates.png`), and a run on its last step
 * (`screenshot-<language>.png`), with its goal, its plan and the actions it has done.
 *
 *   bun run scripts/shoot-extension.ts
 *
 * Builds the extension, starts the local fixture server, loads the unpacked extension in a
 * disposable Chrome for Testing profile, asks the chat for a video of the fixture page, starts
 * recording and lets the agent do the plan's first two steps on its own.
 *
 * Example data only. The page is the local fixture, the OpenAI key and the sign-in password are
 * made-up strings, and every model reply is fake: this script answers each request the extension
 * sends, through a fetch stand-in inside the extension's worker. Every other request is refused,
 * and the host resolver keeps the browser offline. The fixture's own buttons are English.
 *
 * No extension API can capture the native side panel frame, so the panel is rendered at its
 * panel width (420×800) and drawn beside the fixture tab (860×800) where Chrome opens it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import puppeteer, { TargetType, type Browser, type Page, type WebWorker } from "puppeteer-core";
import { z } from "zod";
import { SnapshotSchema, type PageSnapshot } from "@enarro/shared";
import { PROOF_ORIGIN } from "../apps/extension/src/shared/fixture.ts";
import en from "../apps/extension/src/i18n/locales/en.json";
import es from "../apps/extension/src/i18n/locales/es.json";
import ptBR from "../apps/extension/src/i18n/locales/pt-BR.json";
import { savePreferences } from "./proof-helpers.ts";
import { createProofServer } from "./proof-server.ts";

const EXTENSION = fileURLToPath(new URL("../apps/extension", import.meta.url));
const DIST = join(EXTENSION, "dist", "chrome-mv3");
const { values } = parseArgs({ options: { "out-dir": { type: "string" } } });
const STORE =
  values["out-dir"] ?? fileURLToPath(new URL("../docs/chrome-web-store", import.meta.url));

const W = 1280;
const H = 800;
const PANEL_W = 420;
const PAGE_W = W - PANEL_W;

const PROVIDER_URL = "https://api.openai.com/v1/chat/completions";
/** Host access the headless run grants without Chrome's native prompt: the fake provider and the fixture. */
const GRANTS = ["https://api.openai.com/*", "http://localhost/*"];
/** A made-up connection. The worker's fetch stand-in answers it; nothing reaches OpenAI. */
const FAKE_CONNECTION = {
  provider: "openai",
  model: "demo-model",
  apiKey: "fake-key-not-a-real-secret",
};
/** Typed in the plan's sign-in field so the agent can fill the fixture's test password. */
const FAKE_PASSWORD = "fake-fixture-password";

/** What a person asks and the fake model's plan, written natively per language. */
const EXAMPLES = {
  en: {
    goal: "Show how to connect a calendar in Fennel.",
    plan: {
      title: "Connect a calendar in Fennel",
      steps: [
        "Open the calendar connection",
        "Sign in to Fennel ID",
        "Show the meetings in the week",
      ],
      sites: [],
      consequentialSteps: [],
    },
  },
  "pt-BR": {
    goal: "Mostre como conectar uma agenda no Fennel.",
    plan: {
      title: "Conectar uma agenda no Fennel",
      steps: ["Abrir a conexão da agenda", "Entrar no Fennel ID", "Mostrar as reuniões na semana"],
      sites: [],
      consequentialSteps: [],
    },
  },
  es: {
    goal: "Muestra cómo conectar un calendario en Fennel.",
    plan: {
      title: "Conectar un calendario en Fennel",
      steps: [
        "Abrir la conexión del calendario",
        "Iniciar sesión en Fennel ID",
        "Mostrar las reuniones en la semana",
      ],
      sites: [],
      consequentialSteps: [],
    },
  },
} as const;
type Locale = keyof typeof EXAMPLES;
const LOCALES = ["en", "pt-BR", "es"] as const satisfies readonly Locale[];
const STRINGS: Record<Locale, typeof en> = { en, "pt-BR": ptBR, es };

/** The fake model's run on Fennel, each action on the control the page names. */
const ACTIONS = [
  { tool: "click", control: "Connect calendar", path: "/fennel", step: 1, completedStep: 0 },
  {
    tool: "fill",
    control: "Email",
    path: "/fennel/id",
    step: 2,
    completedStep: 1,
    text: "maya@fennel.example",
  },
  { tool: "credential", control: "Password", path: "/fennel/id", step: 2, completedStep: 1 },
  { tool: "click", control: "Continue", path: "/fennel/id", step: 2, completedStep: 1 },
] as const;
const DONE_LABEL = {
  click: "stepClickDone",
  fill: "stepFillDone",
  credential: "stepCredentialDone",
} as const;

const ResponseSchema = z.object({ ok: z.boolean(), error: z.string().optional() });
const WireSchema = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.string().nullable().optional() })),
});

function fail(...lines: string[]): never {
  throw new Error(lines.join("\n"));
}

/** A locale string with its {{placeholders}} filled, as i18next renders it. */
function filled(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values[key] ?? ""));
}

function chromeForTesting(): string {
  const override = process.env.ENARRO_TEST_CHROME;
  if (override && existsSync(override)) return override;
  const cache = join(homedir(), ".cache", "puppeteer", "chrome");
  const binary =
    process.platform === "darwin"
      ? "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
      : "chrome";
  const versions = existsSync(cache)
    ? readdirSync(cache).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    : [];
  for (const version of versions) {
    for (const build of readdirSync(join(cache, version))) {
      const path = join(cache, version, build, binary);
      if (existsSync(path)) return path;
    }
  }
  fail(
    "Chrome for Testing is not installed. Install it or set ENARRO_TEST_CHROME, then run again:",
    "  bunx @puppeteer/browsers install chrome@stable --path ~/.cache/puppeteer",
  );
}

/** One fake tool call, streamed the way OpenAI streams it. */
function toolCallStream(name: string, args: unknown): string {
  const chunks = [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: `call_fake_${crypto.randomUUID()}`,
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } },
  ];
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
}

/**
 * Fake host access and a fake model inside the worker. Each provider request waits until this
 * script answers it; anything else is refused.
 */
async function installFakeModel(worker: WebWorker): Promise<void> {
  await worker.evaluate(
    (grants, providerUrl) => {
      chrome.permissions.contains = ({ origins = [] }) =>
        Promise.resolve(origins.every((origin) => grants.includes(origin)));
      const requests: string[] = [];
      let arrived: (() => void) | undefined;
      let answer: ((body: string) => void) | undefined;
      Reflect.set(globalThis, "shotNextRequest", async (ms: number) => {
        if (!requests.length)
          await new Promise<void>((resolve) => {
            arrived = resolve;
            setTimeout(resolve, ms);
          });
        return requests.shift() ?? null;
      });
      Reflect.set(globalThis, "shotReply", (body: string) => {
        if (!answer) throw new Error("No fake model request is waiting.");
        answer(body);
        answer = undefined;
      });
      Reflect.set(globalThis, "fetch", (url: unknown, init?: RequestInit) => {
        const body = init?.body;
        if (url !== providerUrl || init?.method !== "POST" || typeof body !== "string" || answer)
          return Promise.reject(new Error("The screenshot run refuses every other request."));
        return new Promise<Response>((resolve) => {
          answer = (reply) =>
            resolve(new Response(reply, { headers: { "Content-Type": "text/event-stream" } }));
          requests.push(body);
          arrived?.();
        });
      });
    },
    GRANTS,
    PROVIDER_URL,
  );
}

/** The next request the extension sent to the fake model, as its JSON body. */
async function nextModelRequest(worker: WebWorker, what: string): Promise<string> {
  const body = z
    .string()
    .nullable()
    .parse(await worker.evaluate("shotNextRequest(15000)"));
  return body ?? fail(`The extension sent no model request for ${what} within 15 seconds.`);
}

async function modelReply(worker: WebWorker, name: string, args: unknown): Promise<void> {
  await worker.evaluate(`shotReply(${JSON.stringify(toolCallStream(name, args))})`);
}

/** The newest page the extension showed the model: a page read or an action's result. */
function latestPage(body: string): PageSnapshot {
  for (const message of WireSchema.parse(JSON.parse(body)).messages.toReversed()) {
    if (!message.content || !["user", "tool"].includes(message.role)) continue;
    let value: unknown;
    try {
      value = JSON.parse(message.content);
    } catch {
      continue; // The prompt and plain replies are text, not a page.
    }
    const page =
      SnapshotSchema.safeParse(value).data ??
      z.object({ page: SnapshotSchema }).safeParse(value).data?.page;
    if (page) return page;
  }
  fail("The fake model request carries no page.");
}

/** Sends one runtime message from an extension page and fails with the extension's own code. */
async function send(page: Page, message: unknown, what: string): Promise<void> {
  const response = ResponseSchema.parse(
    await page.evaluate((body) => chrome.runtime.sendMessage(body), message),
  );
  if (!response.ok) fail(`Could not ${what}: ${response.error ?? "no error code"}.`);
}

/** Clicks a control in the middle of the panel, clear of the sticky header and composer. */
async function tap(page: Page, selector: string): Promise<void> {
  await page.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
  await page.click(selector);
}

/** Fonts loaded, entrance animations finished and two frames painted, each wait bounded. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const bounded = (work: Promise<unknown>, ms: number) =>
      Promise.race([work, new Promise((done) => setTimeout(done, ms))]);
    await document.fonts.ready;
    const finite = document
      .getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => undefined));
    await bounded(Promise.all(finite), 2_000);
    await bounded(
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
      1_000,
    );
  });
}

async function composite(browser: Browser, page64: string, panel64: string): Promise<Buffer> {
  const page = await browser.newPage();
  const png = await page.evaluate(
    async (left64, right64, w, h, panelW) => {
      const load = (base64: string) =>
        new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          image.onload = () => resolve(image);
          image.onerror = () =>
            reject(new Error("Could not decode the browser screenshot. Run ext:shots again."));
          image.src = `data:image/png;base64,${base64}`;
        });
      const [left, right] = await Promise.all([load(left64), load(right64)]);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("No 2D canvas in this Chrome.");
      ctx.drawImage(left, 0, 0);
      ctx.fillStyle = "#7e8794";
      ctx.fillRect(w - panelW - 1, 0, 1, h);
      ctx.drawImage(right, w - panelW, 0);
      return canvas.toDataURL("image/png").split(",")[1] ?? "";
    },
    page64,
    panel64,
    W,
    H,
    PANEL_W,
  );
  await page.close();
  return Buffer.from(png, "base64");
}

async function shoot(locale: Locale): Promise<void> {
  const example = EXAMPLES[locale];
  const strings = STRINGS[locale];
  const browser = await puppeteer.launch({
    executablePath: chromeForTesting(),
    headless: true,
    enableExtensions: true,
    args: [
      `--lang=${locale}`,
      // Keeps the disposable browser offline even if the fetch stand-in were lost.
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
    ],
  });
  try {
    const installedId = await browser.installExtension(DIST);
    const extension = [...(await browser.extensions()).values()].find(
      (item) => item.id === installedId,
    );
    if (!extension) fail(`The Enarro extension did not start from ${DIST}.`);
    const extensionUrl = (path: string) => `chrome-extension://${extension.id}/${path}`;

    const workerTarget = await browser.waitForTarget(
      (target) =>
        target.type() === TargetType.SERVICE_WORKER && target.url().startsWith(extensionUrl("")),
      { timeout: 10_000 },
    );
    const worker = await workerTarget.worker();
    if (!worker) fail("The Enarro service worker did not start.");
    await installFakeModel(worker);

    const fixture = await browser.newPage();
    await fixture.setViewport({ width: PAGE_W, height: H });
    await fixture.goto(`${PROOF_ORIGIN}/fennel`, { waitUntil: "load" });

    const panel = await browser.newPage();
    await panel.setViewport({ width: PANEL_W, height: H });
    await panel.emulateMediaFeatures([
      { name: "prefers-color-scheme", value: "light" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ]);
    // Headless Chrome cannot answer the native host prompt. Stand in for that one boundary.
    await panel.evaluateOnNewDocument((grants) => {
      chrome.permissions.request = ({ origins = [] }) =>
        Promise.resolve(origins.every((origin) => grants.includes(origin)));
    }, GRANTS);
    await panel.goto(extensionUrl("sidepanel.html#chat"), { waitUntil: "load" });
    await savePreferences(panel, { language: locale });
    await send(
      panel,
      { target: "agent", type: "save-connection", connection: FAKE_CONNECTION, remember: false },
      "save the fake OpenAI connection",
    );
    // The toolbar click binds the panel to the fixture tab, as a person's click would.
    await fixture.bringToFront();
    await extension.triggerAction(fixture);
    await panel.bringToFront();
    await panel.evaluate("chrome.sidePanel.setOptions({ enabled: false })");
    await panel.reload({ waitUntil: "load" });
    // Ready when the chat is in this language, bound to the fixture and using the fake provider.
    await panel
      .waitForFunction(
        (language, model) =>
          document.documentElement.lang === language &&
          document.querySelector(".welcome .site-chip") !== null &&
          document.querySelector(".composer .ai-chip")?.textContent.includes(model) === true,
        { timeout: 10_000 },
        locale,
        FAKE_CONNECTION.model,
      )
      .catch(async () => {
        const state = await panel.evaluate(() => ({
          lang: document.documentElement.lang,
          site: document.querySelector(".welcome .site-chip")?.textContent ?? null,
          ai: document.querySelector(".composer .ai-chip")?.textContent ?? null,
        }));
        fail(`The ${locale} chat is not ready for the fake OpenAI run: ${JSON.stringify(state)}`);
      });

    const save = async (name: string): Promise<void> => {
      await fixture.bringToFront();
      await settle(fixture);
      const page64 = await fixture.screenshot({ encoding: "base64" });
      await panel.bringToFront();
      await settle(panel);
      const panel64 = await panel.screenshot({ encoding: "base64" });
      mkdirSync(STORE, { recursive: true });
      const out = join(STORE, `${name}.png`);
      writeFileSync(out, await composite(browser, page64, panel64));
      console.log(`Wrote ${out}`);
    };
    await panel.waitForSelector("[data-template]", { timeout: 10_000 });
    await save(`screenshot-${locale}-templates`);

    await panel.type("#chat-input", example.goal);
    await panel.keyboard.press("Enter");
    const planning = await nextModelRequest(worker, "the plan");
    if (!planning.includes('"submit_plan"'))
      fail(`The ${locale} chat's first model request is not the planning turn.`);
    await modelReply(worker, "submit_plan", example.plan);

    // The plan's sign-in field holds the made-up password the credential step fills.
    await panel.waitForSelector('[data-action="start-recording"]:not(:disabled)', {
      timeout: 15_000,
    });
    await tap(panel, '.start-panel[data-status="approval"] details.password-row > summary');
    await panel.type('input[name="enarro-website-password"]', FAKE_PASSWORD);
    await tap(panel, '[data-action="start-recording"]');

    for (const action of ACTIONS) {
      const page = latestPage(await nextModelRequest(worker, action.control));
      if (new URL(page.url).pathname !== action.path)
        fail(`The agent should be on ${action.path} for ${action.control}, not ${page.url}.`);
      const control = page.controls.find((item) => item.name === action.control);
      if (!control) fail(`The fixture page ${action.path} has no control named ${action.control}.`);
      await modelReply(worker, action.tool, {
        ref: control.ref,
        step: action.step,
        completedStep: action.completedStep,
        ...("text" in action ? { text: action.text } : {}),
      });
    }
    // The last step only looks at the result. The next request stays open, so the run is still on it.
    const steps = example.plan.steps;
    const result = latestPage(await nextModelRequest(worker, "the result"));
    if (new URL(result.url).pathname !== "/fennel/connected")
      fail(`The agent should end on /fennel/connected, not ${result.url}.`);
    await modelReply(worker, "observe", { step: steps.length, completedStep: steps.length - 1 });
    await nextModelRequest(worker, "the last step");

    const expected = {
      goal: example.goal,
      count: filled(strings.planStepsMarked, { done: steps.length - 1, total: steps.length }),
      bar: `${filled(strings.planProgress, { current: steps.length, total: steps.length })}: ${steps[steps.length - 1]}`,
      rows: ACTIONS.map(({ tool, control }) => filled(strings[DONE_LABEL[tool]], { control })),
    };
    // Rows are written to the recording's log as each action returns; give the last one a moment.
    await panel
      .waitForFunction(
        (count) => document.querySelectorAll(".chat .trail .journal li:not(.live)").length >= count,
        { timeout: 5_000 },
        ACTIONS.length,
      )
      .catch(() => undefined);
    const shown = await panel.evaluate(() => ({
      goal: document.querySelector(".composer .plan-goal .goal-text")?.textContent,
      count: document.querySelector('.composer .run-plan [data-part="plan"] .plan-phase-count')
        ?.textContent,
      bar: document.querySelector('.live-bar [role="status"]')?.textContent,
      rows: [...document.querySelectorAll(".chat .trail .journal li:not(.live)")].map(
        (row) => row.querySelector(".journal-step")?.firstChild?.textContent,
      ),
    }));
    if (JSON.stringify(shown) !== JSON.stringify(expected))
      fail(
        `The ${locale} chat does not show the run in progress.`,
        `  expected ${JSON.stringify(expected)}`,
        `  shown    ${JSON.stringify(shown)}`,
      );

    // Keep the pointer off the panel's buttons so none of them shows its hover color.
    await panel.mouse.move(1, H - 1);
    await settle(panel);
    const framed = await panel.evaluate(() => {
      // Clear focus so every language looks the same.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const bar = document.querySelector(".live-bar")?.getBoundingClientRect();
      const dock = document.querySelector(".composer")?.getBoundingClientRect();
      const rows = [...document.querySelectorAll(".chat .trail .journal li")];
      if (!bar || !dock || !rows[0]) return null;
      window.scrollBy(0, rows[0].getBoundingClientRect().top - bar.bottom - 12);
      const top = rows[0].getBoundingClientRect().top;
      const bottom = rows.at(-1)?.getBoundingClientRect().bottom ?? Infinity;
      return { fits: top >= bar.bottom && bottom <= dock.top, bar, dock, top, bottom };
    });
    if (!framed?.fits)
      fail(
        `The ${locale} log does not fit between the recording bar and the plan in one ${H} px panel:`,
        `  ${JSON.stringify(framed)}`,
      );

    await save(`screenshot-${locale}`);
  } finally {
    await browser.close();
  }
}

async function main(): Promise<void> {
  execFileSync(process.execPath, ["run", "build"], { cwd: EXTENSION, stdio: "inherit" });
  const server = createProofServer();
  try {
    for (const locale of LOCALES) await shoot(locale);
  } finally {
    await server.stop();
  }
}

if (import.meta.main) await main();
