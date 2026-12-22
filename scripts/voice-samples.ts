// Makes the fixed voice samples the extension plays when someone picks a Gemini voice:
// the same sentence for every voice, in each language, so voices are easy to compare.
// One paid Gemini request per missing sample; samples already made are skipped.
//
//   GEMINI_API_KEY=... bun scripts/voice-samples.ts
//
// The WAV replies wait in ~/.cache/enarro/voice-samples so a stopped run resumes without paying
// again. Chrome for Testing encodes them to Ogg Opus (mediabunny over WebCodecs), mono, 24 kbps.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import puppeteer from "puppeteer-core";
import { NarrationVoiceSchema } from "@enarro/shared/narration";
import { ProviderError } from "@providerkit/core";
import { createSpeechProvider } from "@providerkit/core/speech";

// Written like a product demo's voice-over, the thing these voices will read.
const SENTENCES = {
  en: "Click New project and give it a name. That's it: your project now shows up in the list.",
  "pt-BR": "Clique em Novo projeto e dê um nome. Pronto: o seu projeto já aparece na lista.",
  es: "Haz clic en Nuevo proyecto y ponle un nombre. Listo: tu proyecto ya aparece en la lista.",
} as const;

declare global {
  interface Window {
    encodeSample(wavBase64: string): Promise<string>;
  }
}

const root = resolve(import.meta.dir, "..");
const output = resolve(root, "apps/extension/public/voice-samples");
const cache = resolve(homedir(), ".cache/enarro/voice-samples");
const apiKey = process.env.GEMINI_API_KEY?.trim();
const voices = NarrationVoiceSchema.options;

const missing = Object.keys(SENTENCES).flatMap((language) =>
  voices
    .filter((voice) => !existsSync(resolve(output, language, `${voice}.ogg`)))
    .map((voice) => ({ language: language as keyof typeof SENTENCES, voice })),
);
console.log(`${missing.length} samples to make`);

for (const { language, voice } of missing) {
  const wav = resolve(cache, language, `${voice}.wav`);
  if (existsSync(wav)) continue;
  if (!apiKey) throw new Error("Set GEMINI_API_KEY to make the missing samples.");
  const speech = createSpeechProvider("google", { apiKey, voice, format: "wav" });
  // A rate limit is refused before any audio is made, so waiting and asking again bills nothing.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const reply = await speech.synthesize({ text: SENTENCES[language] });
      mkdirSync(resolve(cache, language), { recursive: true });
      writeFileSync(wav, reply.bytes);
      console.log(`made ${language}/${voice}`);
      break;
    } catch (error) {
      const limited = error instanceof ProviderError && error.kind === "rate";
      if (!limited || attempt === 6) throw error;
      console.log(`rate limited on ${language}/${voice}, waiting 30 s`);
      await Bun.sleep(30_000);
    }
  }
}

const bundle = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "voice-samples-encoder.ts")],
  target: "browser",
});
const encoder = await bundle.outputs[0]?.text();
if (!encoder) throw new Error("The encoder bundle is empty.");

const chromeRoot = resolve(homedir(), ".cache/puppeteer/chrome");
const chrome =
  process.env.ENARRO_TEST_CHROME ??
  readdirSync(chromeRoot)
    .sort()
    .reverse()
    .map((version) =>
      resolve(
        chromeRoot,
        version,
        "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      ),
    )
    .find((path) => existsSync(path));
if (!chrome) throw new Error("Chrome for Testing is missing. Set ENARRO_TEST_CHROME.");
// WebCodecs needs a secure context: a blank page on loopback is one, a data: page is not.
const blank = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => new Response("<title>encoder</title>", { headers: { "content-type": "text/html" } }),
});
const browser = await puppeteer.launch({ executablePath: chrome, headless: true });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${blank.port}/`);
  await page.addScriptTag({ content: encoder });
  for (const { language, voice } of missing) {
    const wav = readFileSync(resolve(cache, language, `${voice}.wav`)).toString("base64");
    const ogg = await page.evaluate((data) => window.encodeSample(data), wav);
    mkdirSync(resolve(output, language), { recursive: true });
    writeFileSync(resolve(output, language, `${voice}.ogg`), Buffer.from(ogg, "base64"));
    console.log(`encoded ${language}/${voice}`);
  }
} finally {
  await browser.close();
  await blank.stop();
}
