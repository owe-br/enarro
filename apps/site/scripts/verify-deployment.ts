import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pageFile } from "@gusnips/vite";
import { locales, pages, route } from "../src/site.ts";
import { siteAssets } from "./build.ts";

const origin = process.argv[2] ?? "";
if (!origin || !/^https:\/\/[0-9a-f]{8,}\.enarro\.pages\.dev$/.test(origin))
  throw new Error("Pass the immutable Enarro Pages deployment URL.");
const dist = resolve(import.meta.dirname, "../dist");
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
async function verify(): Promise<void> {
  for (const locale of locales)
    for (const page of pages) {
      const path = route(locale, page);
      const response = await fetch(origin + path, { signal: AbortSignal.timeout(15_000) });
      const body = new Uint8Array(await response.arrayBuffer());
      const expected = new Uint8Array(await Bun.file(resolve(dist, pageFile(path))).arrayBuffer());
      if (response.status !== 200 || hash(body) !== hash(expected))
        throw new Error(`The deployed ${path} differs from this build.`);
    }
  for (const path of [
    ...siteAssets.map((path) => `/${path}`),
    "/sitemap.xml",
    "/robots.txt",
    "/llms.txt",
  ]) {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(15_000) });
    const expected = new Uint8Array(await Bun.file(resolve(dist, path.slice(1))).arrayBuffer());
    if (
      response.status !== 200 ||
      hash(new Uint8Array(await response.arrayBuffer())) !== hash(expected)
    )
      throw new Error(`The deployed ${path} is missing or stale.`);
  }
  for (const path of ["/missing-page", "/es/missing-page", "/assets/not-found.js"]) {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(15_000) });
    if (response.status !== 404)
      throw new Error(`Expected a real 404 for ${path}, got ${response.status}.`);
  }
}
for (let attempt = 1; ; attempt += 1) {
  try {
    await verify();
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    await new Promise((done) => setTimeout(done, 5000));
  }
}
console.log(`Verified every public page, assets and 404s at ${origin}.`);
