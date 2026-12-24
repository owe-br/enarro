import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOgImages, pageFile, robotsTxt, sitemapXml, writeDist } from "@gusnips/vite";
import { themeScriptSource } from "@gusnips/vite/theme";
import { THEME } from "@enarro/shared";
import {
  alternates,
  llmsFullText,
  llmsText,
  locales,
  ogCard,
  ogFallback,
  origin,
  pages,
  renderPage,
  route,
} from "../src/site.ts";

const root = resolve(import.meta.dirname, "..");
export const dist = resolve(root, "dist");
const ui = fileURLToPath(new URL("../", import.meta.resolve("@enarro/ui/base.css")));
/** English is the default. The plugin links the policies without a language. */
export const redirects = new Map([
  ["/", "/en"],
  ["/privacy", "/en/privacy"],
  ["/terms", "/en/terms"],
]);
// The one third party is featury: the help panel behind the nav's Help link.
export const securityHeaders = {
  "Cache-Control": "public, max-age=0, must-revalidate, no-transform",
  // A .com.br address has no built-in HTTPS rule, so browsers learn it here.
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self' https://widget.featury.app; connect-src https://widget.featury.app; frame-src https://widget.featury.app; style-src 'self'; img-src 'self'; font-src 'self'; media-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; manifest-src 'self'",
};
/** Written by `bun run icons` into this app's assets folder. */
const siteIcons = [
  "favicon.ico",
  "apple-touch-icon.png",
  "site.webmanifest",
  "web-app-manifest-192x192.png",
  "web-app-manifest-512x512.png",
  "web-app-manifest-maskable-512x512.png",
];
export const siteAssets = [
  "assets/style.css",
  "assets/theme.js",
  "assets/theme-control.js",
  "assets/film.js",
  "assets/help.js",
  "assets/favicon.svg",
  "favicon.ico",
  ...siteIcons.map((name) => `assets/${name}`),
  ogFallback,
  ...locales.map(ogCard),
  "assets/ui/mark-light.svg",
  "assets/ui/mark-dark.svg",
  "assets/ui/fonts/schibsted-grotesk-latin-wght-normal.woff2",
  "assets/ui/fonts/OFL.txt",
  "assets/ui/fonts/SOURCE.json",
  "assets/sample/walkthrough.mp4",
  "assets/sample/walkthrough.vtt",
  "assets/sample/walkthrough.md",
  "assets/sample/walkthrough.json",
  "assets/sample/poster.webp",
  "assets/sample/source.json",
];

export async function build(): Promise<void> {
  await rm(dist, { recursive: true, force: true });
  await mkdir(resolve(dist, "assets"), { recursive: true });
  const entries = [];
  for (const locale of locales) {
    await mkdir(resolve(dist, locale), { recursive: true });
    for (const page of pages) {
      const path = route(locale, page);
      await Bun.write(resolve(dist, pageFile(path)), renderPage(locale, page));
      entries.push({
        loc: origin + path,
        changefreq: "monthly",
        priority: page === "home" ? "1.0" : "0.3",
        alternates: alternates(page),
      });
    }
    await Bun.write(resolve(dist, locale, "404.html"), renderPage(locale, "notFound"));
  }
  // A real top-level 404 disables Cloudflare Pages' implicit SPA fallback, including for missing assets.
  await Bun.write(resolve(dist, "404.html"), renderPage("en", "notFound"));
  await Bun.write(resolve(dist, "sitemap.xml"), sitemapXml(entries));
  await Bun.write(resolve(dist, "robots.txt"), robotsTxt({ origin, sitemaps: ["/sitemap.xml"] }));
  await Bun.write(
    resolve(dist, "_redirects"),
    [...redirects].map(([from, to]) => `${from} ${to} 302\n`).join(""),
  );
  await Bun.write(
    resolve(dist, "_headers"),
    `/*
${Object.entries(securityHeaders)
  .map(([name, value]) => `  ${name}: ${value}`)
  .join("\n")}
/404
  X-Robots-Tag: noindex
/*/404
  X-Robots-Tag: noindex
`,
  );
  const tokens = await Bun.file(resolve(ui, "src/tokens.css")).text();
  const base = (await Bun.file(resolve(ui, "src/base.css")).text())
    .replace('@import "./tokens.css";', "")
    .replaceAll("../assets/fonts/", "./ui/fonts/");
  const local = (await Bun.file(resolve(root, "src/style.css")).text()).replace(
    '@import "@enarro/ui/base.css";',
    "",
  );
  const cssPath = resolve(dist, "assets/style.css");
  await Bun.write(cssPath, `${tokens}\n${base}\n${local}`);
  await mkdir(resolve(dist, "assets/ui/fonts"), { recursive: true });
  for (const name of ["schibsted-grotesk-latin-wght-normal.woff2", "OFL.txt", "SOURCE.json"])
    await copyFile(resolve(ui, "assets/fonts", name), resolve(dist, "assets/ui/fonts", name));
  for (const name of ["mark-light.svg", "mark-dark.svg"])
    await copyFile(resolve(ui, "assets", name), resolve(dist, "assets/ui", name));
  // The recording and its exports, the fallback share card and the home card of each language
  // live in this app's assets folder (`bun run og` writes the cards) and go to dist unchanged.
  for (const path of siteAssets.filter((path) => /^assets\/(sample\/|og[./])/.test(path))) {
    await mkdir(dirname(resolve(dist, path)), { recursive: true });
    await copyFile(resolve(root, path), resolve(dist, path));
  }
  await copyFile(resolve(root, "../../brand/icon.svg"), resolve(dist, "assets/favicon.svg"));
  for (const name of siteIcons)
    await copyFile(resolve(root, "assets", name), resolve(dist, "assets", name));
  // Browsers ask for /favicon.ico on their own, before they read any page.
  await copyFile(resolve(root, "assets/favicon.ico"), resolve(dist, "favicon.ico"));
  const bundled = await Bun.build({
    entrypoints: [cssPath],
    minify: true,
    external: ["*.woff2"],
  });
  if (!bundled.success)
    throw new AggregateError(bundled.logs, "Could not build the shared site stylesheet");
  const stylesheet = bundled.outputs.find((output) => output.path.endsWith(".css"));
  if (!stylesheet) throw new Error("The site build did not emit a stylesheet");
  await Bun.write(cssPath, await stylesheet.arrayBuffer());
  // Three first-party modules, served under script-src 'self': the theme control, the landing film
  // and the Help link's loader. The theme file is the kit's pre-paint script, written from the
  // shared THEME.
  await Bun.write(resolve(dist, "assets/theme.js"), themeScriptSource(THEME));
  for (const name of ["theme-control", "film", "help"]) {
    const built = await Bun.build({
      entrypoints: [fileURLToPath(import.meta.resolve(`../src/${name}.ts`))],
      minify: true,
      target: "browser",
      format: "esm",
    });
    const output = built.outputs.find((file) => file.path.endsWith(".js"));
    if (!built.success || !output)
      throw new AggregateError(built.logs, `Could not build ${name}.js`);
    await Bun.write(resolve(dist, `assets/${name}.js`), await output.arrayBuffer());
  }
  await writeDist(dist, "llms.txt", llmsText());
  await writeDist(dist, "llms-full.txt", llmsFullText());
  // Last, once the pages and the cards are both in dist: every card a page names is a file.
  const cards = await assertOgImages(dist, origin);
  console.log(
    `Built ${entries.length} public pages and localized 404s in ${dist} (${cards} share card links checked)`,
  );
}

if (import.meta.main) await build();
