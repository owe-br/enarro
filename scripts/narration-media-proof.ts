// Native media check for narration export. Records synthetic video with Chrome's MediaRecorder,
// exports it with synthetic speech-shaped WAV clips and verifies the result. No extension, account,
// model or external service is involved. Use --timing-focused to run just the two picture-hold cases.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";

function testChrome(): string {
  const override = process.env.ENARRO_TEST_CHROME;
  if (override && existsSync(override)) return override;
  const directory = resolve(homedir(), ".cache/puppeteer/chrome");
  for (const version of existsSync(directory) ? readdirSync(directory).sort().reverse() : []) {
    const path = resolve(
      directory,
      version,
      "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
    if (existsSync(path)) return path;
  }
  throw new Error("Chrome for Testing is missing. Set ENARRO_TEST_CHROME to its executable path.");
}

const build = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "narration-media-proof.page.ts")],
  target: "browser",
  format: "esm",
  splitting: true,
});
if (!build.success) throw new AggregateError(build.logs, "The proof page did not build.");
const files = new Map<string, Blob>();
for (const output of build.outputs) files.set(`/${output.path.replace(/^\.\//, "")}`, output);
const entry = build.outputs.find((output) => output.kind === "entry-point");
if (!entry) throw new Error("The proof page has no entry point.");

// A saved recorder fixture is optional. The generated 89-frame/221-seek fixture always runs,
// so a fresh checkout also reproduces the tail-edit regression without a private cache file.
const timingFocused = process.argv.includes("--timing-focused");
const fixturePath = timingFocused ? undefined : process.env.ENARRO_NARRATION_MP4_FIXTURE;
if (fixturePath && !existsSync(fixturePath))
  throw new Error("ENARRO_NARRATION_MP4_FIXTURE does not exist.");
const fixtureHash = async () =>
  fixturePath
    ? createHash("sha256")
        .update(new Uint8Array(await Bun.file(fixturePath).arrayBuffer()))
        .digest("hex")
    : null;
const originalFixtureHash = await fixtureHash();

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") {
      return new Response(
        `<!doctype html><meta charset="utf-8"><title>Narration proof</title><script type="module" src="/${entry.path.replace(/^\.\//, "")}"></script>`,
        { headers: { "content-type": "text/html" } },
      );
    }
    if (path === "/saved-fixture.mp4" && fixturePath) return new Response(Bun.file(fixturePath));
    const file = files.get(path);
    return file
      ? new Response(file, { headers: { "content-type": "text/javascript" } })
      : new Response("Not found", { status: 404 });
  },
});

const evidence = resolve(
  homedir(),
  timingFocused ? ".cache/enarro/narration-timing" : ".cache/enarro/narration/audio-edit-check",
  `native-${new Date().toISOString().replaceAll(":", "-")}`,
);
mkdirSync(evidence, { recursive: true });

const report: Record<string, unknown> = {};
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
let failed = false;
try {
  browser = await puppeteer.launch({
    executablePath: testChrome(),
    userDataDir: resolve(evidence, "chrome-profile"),
    headless: true,
    protocolTimeout: 180_000,
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  report.chrome = await browser.version();
  const page = await browser.newPage();
  page.on("pageerror", (error) => {
    failed = true;
    console.error("page error", error);
  });
  // Block anything that is not the local proof server.
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (request.url().startsWith(server.url.origin)) void request.continue();
    else void request.abort();
  });
  await page.goto(server.url.href);
  await page.waitForFunction(() => "proof" in window);
  if (timingFocused || !process.env.ENARRO_NARRATION_AUDIO_ONLY) {
    for (const format of ["mp4", "webm"] as const) {
      console.log(`Checking ${format} narration holds`);
      try {
        const { sourceBase64, outputBase64, fittingBase64, burnedBase64, vtt, ...timing } =
          await page.evaluate((value) => window.proof.timing(value), format);
        report[`timing-${format}`] = timing;
        for (const [kind, data] of [
          ["source", sourceBase64],
          ["held", outputBase64],
          ["fitting", fittingBase64],
          ["burned", burnedBase64],
        ] as const)
          writeFileSync(resolve(evidence, `timing-${kind}.${format}`), Buffer.from(data, "base64"));
        writeFileSync(resolve(evidence, `timing-${format}.vtt`), vtt);
      } catch (error) {
        failed = true;
        const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
        report[`timing-${format}`] = { error: message };
        console.error(`${format} timing failed: ${message}`);
      }
    }
  }
  if (!timingFocused) {
    const {
      sourceBase64: audioSource,
      editSourceBase64: audioEdit,
      ...audioEdits
    } = await page.evaluate(() => window.proof.audioEdits());
    report.audioEdits = audioEdits;
    writeFileSync(resolve(evidence, "ordinary-aac.m4a"), Buffer.from(audioSource, "base64"));
    writeFileSync(resolve(evidence, "tail-edit-aac.m4a"), Buffer.from(audioEdit, "base64"));
    report.trimmedClips = await page.evaluate(() => window.proof.trimmedClips());
  }
  for (const type of timingFocused || process.env.ENARRO_NARRATION_AUDIO_ONLY
    ? []
    : [
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8",
        "video/mp4;codecs=avc1.42E01E",
        "generated-mp4-89",
        ...(fixturePath ? ["saved-mp4-89"] : []),
      ]) {
    console.log(`Checking ${type}`);
    const saved = type === "saved-mp4-89";
    const generated = type === "generated-mp4-89";
    const supported =
      saved || generated || (await page.evaluate((value) => window.proof.supported(value), type));
    if (!supported) throw new Error(`Expected Chrome encoder unavailable: ${type}`);
    const narrated = saved
      ? await page.evaluate(() => window.proof.savedFixture())
      : generated
        ? await page.evaluate(() => window.proof.generatedFixture())
        : await page.evaluate((value) => window.proof.run(value), type);
    const {
      outputBase64,
      sourceBase64,
      metadataSourceBase64,
      metadataOutputBase64,
      editSourceBase64,
      ...summary
    } = narrated;
    const extension = saved || generated || type.startsWith("video/mp4") ? "mp4" : "webm";
    const codec = saved || generated ? type : (type.split(";")[1]?.split("=")[1] ?? "video");
    const artifacts = [
      [`narrated-${codec}.${extension}`, outputBase64],
      [`source-${codec}.${extension}`, sourceBase64],
      [`metadata-source-${codec}.${extension}`, metadataSourceBase64],
      [`metadata-output-${codec}.${extension}`, metadataOutputBase64],
      [`tail-trim-source-${codec}.${extension}`, editSourceBase64],
    ];
    for (const [name, data] of artifacts) {
      if (!name || !data) continue;
      writeFileSync(resolve(evidence, name), Buffer.from(data, "base64"));
    }
    if (!narrated.passed) failed = true;
    report[type] = { supported: true, passed: narrated.passed, narrated: summary };
  }
} catch (error) {
  failed = true;
  report.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  try {
    await browser?.close();
  } finally {
    await server.stop(true);
  }
}
const finalFixtureHash = await fixtureHash();
report.originalFixture = {
  path: fixturePath,
  before: originalFixtureHash,
  after: finalFixtureHash,
};
if (originalFixtureHash !== finalFixtureHash) failed = true;
writeFileSync(resolve(evidence, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify({ chrome: report.chrome, passed: !failed, error: report.error ?? null }, null, 2),
);
console.log(`Evidence: ${evidence}`);
if (failed) process.exit(1);
