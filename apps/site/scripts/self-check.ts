import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { escapeAttr, pageFile } from "@gusnips/vite";
import { themeScriptSource } from "@gusnips/vite/theme";
import { THEME } from "@enarro/shared";
import { HELP } from "@enarro/ui/help";
import { VIDEO_TEMPLATE_IDS, VIDEO_TEMPLATES, videoTemplateText } from "@enarro/shared/templates";
import {
  catalogs,
  filmChapters,
  isVideoPage,
  llmsFullUrl,
  locales,
  ogCard,
  ogFallback,
  origin,
  pages,
  renderPage,
  route,
  videoPages,
} from "../src/site.ts";
import sample from "../assets/sample/source.json";
import journal from "../assets/sample/walkthrough.json";
import { build, dist, redirects, securityHeaders, siteAssets } from "./build.ts";
import { preview } from "./preview.ts";

// The film's drawn panel quotes the extension, in every language. These are the strings that
// must stay byte-equal to it, and the made-up app's own limits.
async function readStrings(path: string): Promise<Record<string, string>> {
  const data: unknown = await Bun.file(path).json();
  assert(typeof data === "object" && data !== null, path);
  return Object.fromEntries(
    Object.entries(data).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function checkFilmCopy(
  locale: (typeof locales)[number],
  chat: Record<string, string>,
  providers: Record<string, string>,
): void {
  const film = catalogs[locale].home.film;
  const p = film.panel;
  const own = (key: string) => chat[key] ?? assert.fail(`${locale}: extension string ${key}`);
  const plain = (text: string) => text.replace(/\{\{(\w+)\}\}/g, "{$1}");
  const mirrored = [
    ["heading", "welcomeHeading"],
    ["recordWithoutAi", "recordWithoutAi"],
    ["placeholder", "composerPlaceholder"],
    ["changesPlaceholder", "changesPlaceholder"],
    ["newRecording", "newRecording"],
    ["thisTab", "thisTab"],
    ["screenOrWindow", "screenOrWindow"],
    ["hint", "answerChoicesHint"],
    ["sites", "planSites"],
    ["whatToRecord", "whatToRecord"],
    ["start", "approveAndRecord"],
    ["promise", "planReviewConsent"],
    ["earlierPlan", "earlierPlan"],
    ["recording", "recording"],
    ["takeOver", "takeOver"],
    ["stop", "stop"],
    ["giveBack", "giveBack"],
    ["planSummary", "planSummary"],
    ["progress", "planProgress"],
    ["stepAt", "planStepAt"],
    ["choosing", "runChoosing"],
    ["clicking", "stepClickLive"],
    ["clicked", "stepClickDone"],
    ["inControl", "youHaveControl"],
    ["takeoverHelp", "takeoverHelp"],
    ["handedOver", "stepHandedOver"],
    ["reportLabel", "exportModelReport"],
    ["reportHelp", "agentReportHelp"],
    ["captionsFile", "downloadCaptions"],
    ["guideFile", "downloadGuide"],
    ["guidePlan", "exportPlan"],
    ["guideNote", "exportPlanTimes"],
    ["guideFooter", "exportNotVerified"],
  ] as const satisfies readonly (readonly [keyof typeof p, string])[];
  for (const [siteKey, extensionKey] of mirrored)
    assert.equal(
      p[siteKey],
      plain(own(extensionKey)),
      `${locale}: panel.${siteKey} mirrors the extension`,
    );
  assert.equal(
    p.yourSteps,
    own("planAssigned_one").replace("{{count}}", "1"),
    `${locale}: the plan says which steps are the person's`,
  );
  assert.equal(p.model, `Sonnet 5.5 · ${providers.effortMedium}`, `${locale}: model chip`);
  assert.equal(
    p.planMeta,
    own("planMeta_other")
      .replace("{{count}}", "2")
      .replace("{{language}}", own(`language_${locale}`)),
    `${locale}: plan meta`,
  );
  const click = own("stepClick").replace("{{control}}", `“${film.app.connect}”`);
  assert.equal(p.planSteps[0], click, `${locale}: step 1 is the extension's click step`);
  assert.equal(p.planStepsV1[0], click);
  assert.equal(p.planSteps.length, 2, "The plan has two steps");
  assert.equal(p.planStepsV1.length, 2);
  assert.notEqual(p.planSteps[1], p.planStepsV1[1], `${locale}: the edit changes step 2`);
  const duration = /^\d+ \S+$/;
  const [before = "", after = ""] = own("stepControlTime").split("{{duration}}");
  assert(
    p.controlTime.startsWith(before) &&
      p.controlTime.endsWith(after) &&
      duration.test(p.controlTime.slice(before.length, p.controlTime.length - after.length)),
    `${locale}: hand-off time`,
  );
  assert.equal(
    p.finished,
    plain(own("runSummary_other"))
      .replace("{status}", own("agentComplete"))
      .replace("{count}", "2")
      .replace("{duration}", "0:41"),
    `${locale}: the summary row`,
  );
  assert(
    p.report.includes(`“${film.app.connectedTitle}”`),
    `${locale}: the report quotes the page`,
  );
  for (const title of [...film.app.native, ...film.app.imported])
    assert(title.length <= 11, `${locale}: Fennel event "${title}" fits its column`);
  assert(
    !JSON.stringify(catalogs[locale]).includes("Cedar"),
    `${locale}: one made-up app runs through the page`,
  );
}

/** What every page shares: its scripts, its theme control and mark, its theme color and its share card.
 * The card's description is the headline it shows: its language's home heading, or the English one
 * on the 404s, whose fallback card is English. */
function checkChrome(
  path: string,
  html: string,
  locale: (typeof locales)[number],
  expected: { film: boolean; card: string; alt: string },
): void {
  // Executable scripts: the kit's pre-paint file, the theme control, the film on the landing and the
  // help panel's loader on Portuguese pages.
  // Structured data blocks are data, never run, so they are not counted here.
  const scripts = (html.match(/<script[^>]*>/g) ?? []).filter(
    (tag) => !tag.includes("application/ld+json"),
  );
  assert.deepEqual(
    scripts,
    [
      '<script src="/assets/theme.js">',
      '<script type="module" src="/assets/theme-control.js">',
      ...(expected.film ? ['<script type="module" src="/assets/film.js">'] : []),
      ...(locale === HELP.locale ? ['<script type="module" src="/assets/help.js">'] : []),
    ],
    `${path}: only the theme files, the landing's film and the Portuguese help loader load`,
  );
  // The help pages exist only in Portuguese. Without the script the link goes to the help center.
  assert.equal(
    html.includes(`<a class="help" href="${HELP.url}" data-featury-open="search"`),
    locale === HELP.locale,
    `${path}: Help shows only in Portuguese`,
  );
  assert(!html.includes("</script><script"), `${path}: no inline script`);
  // The pre-paint file is a classic script at the end of <head>, after the stylesheet and the
  // theme-color tag it reads, with only the other scripts after it.
  const head = html.slice(0, html.indexOf("</head>"));
  assert(
    /<script src="\/assets\/theme\.js"><\/script>\s*(?:<script type="module" src="[^"]+"><\/script>\s*)+$/.test(
      head,
    ) &&
      head.indexOf("/assets/theme.js") > head.indexOf('name="theme-color"') &&
      head.indexOf("/assets/theme.js") > head.indexOf('rel="stylesheet"'),
    `${path}: the pre-paint script ends <head>`,
  );
  assert.deepEqual(
    html.match(/<meta name="theme-color"[^>]*>/g),
    [`<meta name="theme-color" content="${THEME.themeColor.light}">`],
    `${path}: one theme-color tag, which the script updates`,
  );
  assert(!html.includes("<picture"), `${path}: the mark is a light and dark pair, not a picture`);
  const marks = (tone: string) =>
    (html.match(new RegExp(`class="theme-${tone}-only"`, "g")) ?? []).length;
  assert(
    marks("light") > 0 && marks("light") === marks("dark"),
    `${path}: every product mark has a light and a dark picture`,
  );
  assert.equal(
    (html.match(/ data-theme-choice hidden>/g) ?? []).length,
    2,
    `${path}: the nav and footer theme controls wait for their script`,
  );
  for (const where of ["nav", "footer"])
    for (const mode of ["light", "dark", "system"] as const)
      assert(
        html.includes(`name="theme-${where}" value="${mode}">`) &&
          html.includes(`<span>${escapeAttr(catalogs[locale].common.themes[mode])}</span>`),
        `${path}: ${where} theme option ${mode} in ${locale}`,
      );
  const card = (name: string) =>
    new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)">`).exec(html)?.[1];
  const url = `${origin}/${expected.card}`;
  assert.equal(card("og:image"), url, `${path}: share card`);
  assert.equal(card("twitter:image"), url, `${path}: share card on X`);
  assert.equal(card("twitter:card"), "summary_large_image", `${path}: large card`);
  assert.equal(card("og:image:width"), "1200", `${path}: card width`);
  assert.equal(card("og:image:height"), "630", `${path}: card height`);
  assert.equal(card("og:image:alt"), escapeAttr(expected.alt), `${path}: the card's description`);
}

/** A PNG's size, from its header. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(0), 0x89504e47, "a PNG signature");
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

assert.deepEqual(
  [...videoPages],
  VIDEO_TEMPLATE_IDS.filter((id) => VIDEO_TEMPLATES[id].kind === "review"),
  "Every review template has its page",
);
await build();
const shippedVtt = await Bun.file(resolve(dist, "assets/sample/walkthrough.vtt")).text();
const server = preview(0);
try {
  for (const locale of locales) {
    for (const page of pages) {
      const path = route(locale, page);
      const response = await fetch(new URL(path, server.url));
      assert.equal(response.status, 200, path);
      for (const [name, value] of Object.entries(securityHeaders))
        assert.equal(response.headers.get(name), value);
      const html = await response.text();
      assert.equal(html, await Bun.file(resolve(dist, pageFile(path))).text());
      assert(html.includes(`<html lang="${locale}">`), `${path}: document language`);
      assert(html.includes(`rel="canonical" href="${origin}${path}"`), `${path}: canonical`);
      for (const alternate of locales) {
        assert(
          html.includes(`hreflang="${alternate}" href="${origin}${route(alternate, page)}"`),
          `${path}: reciprocal language alternate`,
        );
      }
      assert(html.includes(`hreflang="x-default" href="${origin}${route("en", page)}"`));
      if (page === "home") {
        const root = resolve(import.meta.dirname, "../../extension/src/i18n");
        checkFilmCopy(
          locale,
          await readStrings(resolve(root, "locales", `${locale}.json`)),
          await readStrings(resolve(root, "providers", `${locale}.json`)),
        );
      }
      checkChrome(path, html, locale, {
        film: page === "home",
        card: ogCard(locale),
        alt: catalogs[locale].home.heading,
      });
      const structured = [
        ...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g),
      ];
      assert.equal(
        structured.length,
        page === "home" ? 2 : 0,
        `${path}: structured data on the landing only`,
      );
      assert(
        !JSON.stringify(catalogs[locale]).includes(String.fromCodePoint(0x2014)),
        `${path}: no em dash in any copy`,
      );
      assert(!/<style|\sstyle=|\son\w+=/i.test(html), `${path}: no inline style or event handlers`);
      assert(html.includes('href="#main"'), `${path}: native skip link`);
      assert(!html.includes("studio.enarro.app"), `${path}: no link to the closed Studio`);
      if (page === "home") {
        const store =
          'href="https://chromewebstore.google.com/detail/eaacffipoingejpojffdiifkkgffbaib"';
        assert(
          html.includes(`class="button primary large" ${store}`) &&
            html.includes(`class="button inverse large" ${store}`),
          "Opening and closing main buttons add Enarro to Chrome",
        );
        assert(
          !html.includes('class="button quiet large" href="#how"') &&
            html.includes('class="button on-deep large" href="https://github.com/owe-br/enarro"'),
          "The opening has one button; the closing links the source code",
        );
        assert(
          html.includes('<section class="film" id="how"'),
          "The film is the How it works target",
        );
        assert(
          html.includes('<div class="stage" aria-hidden="true">'),
          "The drawn stage is decorative",
        );
        assert(html.includes('<div class="film-controls" hidden>'), "Controls wait for the script");
        assert.deepEqual(
          filmChapters.map((chapter) => chapter.id),
          ["describe", "answer", "plan", "watch", "take-over", "video"],
        );
        for (const chapter of filmChapters) {
          const still = "still" in chapter ? ` data-still="${chapter.still}"` : "";
          assert(
            html.includes(
              `<li class="chapter" id="${chapter.id}" data-start="${chapter.start}"${still}>`,
            ),
            `${chapter.id}: chapter words sit in the HTML with a link target`,
          );
        }
        assert(!html.includes('role="tab'), "Chapters are native list items, not fake tabs");
        assert(
          html.includes(escapeAttr(catalogs[locale].home.film.label)),
          "The example is labelled",
        );
        // The caption excerpt is the shipped .vtt's own first cue, time and words.
        const [cueTiming = "", ...cueWords] =
          shippedVtt
            .split(/\n\n+/)
            .find((block) => block.includes("-->"))
            ?.split("\n") ?? [];
        assert(
          html.includes(
            `<ol lang="en"><li><span class="cue-time">${cueTiming.split(" --> ")[0]}</span><span>${escapeAttr(cueWords.join(" "))}</span>`,
          ),
          "Caption excerpt comes from the .vtt",
        );
        // Structured data: the app and the questions the page shows, compared whole, so a rating,
        // review or user count (none exist) cannot slip in.
        const home = catalogs[locale].home;
        const [app, faq] = structured.map((block): unknown => JSON.parse(block[1] ?? ""));
        assert.deepEqual(
          app,
          {
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: "Enarro",
            description: home.description,
            url: origin + path,
            applicationCategory: "MultimediaApplication",
            softwareRequirements: "Desktop Chrome or another Chromium browser",
            isAccessibleForFree: true,
            license: "https://opensource.org/license/mit",
          },
          `${path}: the SoftwareApplication data`,
        );
        assert.deepEqual(
          faq,
          {
            "@context": "https://schema.org",
            "@type": "FAQPage",
            mainEntity: home.faq.items.map((item) => ({
              "@type": "Question",
              name: item.q,
              acceptedAnswer: { "@type": "Answer", text: item.a },
            })),
          },
          `${path}: the FAQ data holds the questions the page shows`,
        );
        assert.equal(
          (html.match(/<details><summary>/g) ?? []).length,
          home.faq.items.length,
          `${path}: every question in the data is on the page`,
        );
        assert(!html.includes("autoplay"));
        assert(!html.includes(" loop"));
        assert(
          html.includes('preload="none"'),
          "Sample media is not loaded before a reader chooses it",
        );
      } else if (isVideoPage(page)) {
        const { before, after } = videoTemplateText(page, locale);
        const { shows, heading } = catalogs[locale].videos.items[page];
        assert(html.includes('class="video-page"'), `${path}: video page template`);
        for (const text of [heading, ...shows, ...before, ...after])
          assert(html.includes(escapeAttr(text)), `${path}: "${text}" is on the page`);
        assert(
          html.includes(`href="${VIDEO_TEMPLATES[page].source}"`),
          `${path}: links the reviewer's own rules`,
        );
      } else {
        const content = catalogs[locale][page];
        assert(html.includes('class="reading"'), `${path}: legal reading template`);
        assert(html.includes(escapeAttr(content.notice)), `${path}: policy date`);
        assert(
          !JSON.stringify(content).includes(String.fromCodePoint(0x2014)),
          `${path}: no em dash in legal copy`,
        );
        assert(html.includes("OPENWINGS AUTOMACAO COMERCIAL LTDA."), `${path}: legal operator`);
        assert(html.includes("63.852.648/0001-06"), `${path}: company registration`);
        assert(html.includes("82630-494"), `${path}: operator address`);
        const contact = '<a href="mailto:contato@openwings.com.br">contato@openwings.com.br</a>';
        assert(html.includes(contact), `${path}: working privacy and support email link`);
        const plainHtml = html.replaceAll(contact, "contato@openwings.com.br");
        assert.equal(
          (html.match(/<h2>/g) ?? []).length,
          content.sections.length,
          `${path}: every legal section is rendered`,
        );
        for (const section of content.sections) {
          assert(html.includes(`<h2>${escapeAttr(section.heading)}</h2>`));
          for (const text of section.paragraphs)
            assert(
              plainHtml.includes(`<p>${escapeAttr(text)}</p>`),
              `${path}: complete policy text`,
            );
        }
        for (const language of locales)
          assert(
            html.includes(`href="${route(language, page)}" lang="${language}"`),
            `${path}: language links keep the legal page`,
          );
      }
      assert(!html.includes('content="noindex"'), `${path}: public page is indexable`);
      assert.equal((html.match(/<h1(?:\s|>)/g) ?? []).length, 1, `${path}: one main heading`);
      for (const match of html.matchAll(/(?:href|src)="(\/[^"#]*)(?:#[^"]*)?"/g)) {
        assert(match[1]);
        const target = await fetch(new URL(match[1], server.url));
        assert.equal(target.status, 200, `${path}: local link ${match[1]}`);
      }
    }
    const notFound = await fetch(new URL(`/${locale}/missing-page`, server.url));
    assert.equal(notFound.status, 404);
    const html = await notFound.text();
    assert(html.includes(`<html lang="${locale}">`));
    assert(html.includes('name="robots" content="noindex"'));
    assert(!html.includes('rel="canonical"'));
    assert(!html.includes('rel="alternate"'));
    assert(!html.includes("application/ld+json"), `${locale} 404: no structured data`);
    checkChrome(`/${locale}/missing-page`, html, locale, {
      film: false,
      card: ogFallback,
      alt: catalogs.en.home.heading,
    });
    assert(html.includes(catalogs[locale].notFound.heading));
  }
  for (const path of ["/missing-page", "/assets/missing.js", "/en/assets/missing.css", "/404"]) {
    const response = await fetch(new URL(path, server.url));
    assert.equal(response.status, 404, `${path}: no successful SPA fallback`);
    assert.equal(response.headers.get("X-Robots-Tag"), "noindex");
  }
  for (const path of [
    "/%2f..%2fpackage.json",
    "/assets/%5c..%5cpackage.json",
    "/%00",
    "/%E0%A4%A",
  ]) {
    const response = await fetch(new URL(path, server.url));
    assert.equal(response.status, 400, `${path}: reject invalid or escaping paths`);
  }
  for (const [from, to] of redirects) {
    const response = await fetch(new URL(from, server.url), { redirect: "manual" });
    assert.equal(response.status, 302, `${from}: redirects`);
    assert.equal(new URL(response.headers.get("location") ?? "", server.url).pathname, to);
    assert((await fetch(new URL(to, server.url))).ok, `${from}: leads to a page`);
  }
  const trailing = await fetch(new URL("/pt-BR/privacy/", server.url), { redirect: "manual" });
  assert.equal(trailing.status, 308);
  assert.equal(new URL(trailing.headers.get("location") ?? "").pathname, "/pt-BR/privacy");

  const sitemap = await Bun.file(resolve(dist, "sitemap.xml")).text();
  assert.equal((sitemap.match(/<url>/g) ?? []).length, locales.length * pages.length);
  assert(!sitemap.includes("404"));
  assert(!sitemap.includes("studio.enarro.app"));
  for (const locale of locales)
    for (const page of pages)
      assert(sitemap.includes(`<loc>${origin}${route(locale, page)}</loc>`));
  assert((await Bun.file(resolve(dist, "robots.txt")).text()).includes(`${origin}/sitemap.xml`));
  // llms.txt: what Enarro is, then every public page, and nothing else. It names no store: the
  // project docs say the extension is not in one yet.
  const llms = await Bun.file(resolve(dist, "llms.txt")).text();
  assert(llms.startsWith("# Enarro\n\n> "), "llms.txt opens with the name and a summary");
  assert(!llms.includes(String.fromCodePoint(0x2014)), "llms.txt: no em dash");
  const linked = [...llms.matchAll(/\]\((\S+?)\)/g)].map((match) => match[1] ?? "");
  for (const locale of locales)
    for (const page of pages) assert(linked.includes(origin + route(locale, page)), page);
  assert(!/web store/i.test(llms), "llms.txt makes no claim about a store listing");
  for (const url of linked)
    assert(url === llmsFullUrl || sitemap.includes(`<loc>${url}</loc>`), `llms.txt link ${url}`);
  // llms-full.txt: the home page's words in every language, from the same catalogs.
  const llmsFull = await Bun.file(resolve(dist, "llms-full.txt")).text();
  assert(linked.includes(llmsFullUrl), "llms.txt points to llms-full.txt");
  assert(!llmsFull.includes(String.fromCodePoint(0x2014)), "llms-full.txt: no em dash");
  for (const locale of locales) {
    const home = catalogs[locale].home;
    for (const words of [home.heading, home.faq.items[0]?.a ?? "", home.mcp.body])
      assert(llmsFull.includes(words), `llms-full.txt has the ${locale} home page: ${words}`);
  }
  const llmsResponse = await fetch(new URL("/llms.txt", server.url));
  assert.equal(llmsResponse.status, 200);
  assert.equal(await llmsResponse.text(), llms, "llms.txt is served as built");
  // The kit's pre-paint file is written from the shared THEME, byte for byte.
  assert.equal(
    await Bun.file(resolve(dist, "assets/theme.js")).text(),
    themeScriptSource(THEME),
    "assets/theme.js is the kit's script for the shared theme",
  );
  for (const path of [ogFallback, ...locales.map(ogCard)])
    assert.deepEqual(
      pngSize(new Uint8Array(await Bun.file(resolve(dist, path)).arrayBuffer())),
      { width: 1200, height: 630 },
      `${path}: a 1200 x 630 card`,
    );
  assert(await Bun.file(resolve(dist, "404.html")).exists(), "Pages must not use SPA fallback");
  assert.equal(await Bun.file(resolve(dist, "index.html")).exists(), false);

  for (const path of siteAssets) {
    const response = await fetch(new URL(`/${path}`, server.url));
    assert.equal(response.status, 200, path);
    const expected = new Uint8Array(await Bun.file(resolve(dist, path)).arrayBuffer());
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      expected,
      `${path}: exact asset bytes`,
    );
  }
  for (const file of sample.files) {
    const bytes = new Uint8Array(
      await Bun.file(resolve(dist, "assets/sample", file.name)).arrayBuffer(),
    );
    assert.equal(bytes.length, file.bytes);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      file.sha256,
      `${file.name}: actual recording/export hash`,
    );
  }
  // The page says a model planned and drove the sample, in English, without sound: source.json,
  // written by record-sample.ts --ai, must say the same.
  assert.equal(sample.language, "en");
  assert.equal(sample.scripted, false, "The sample copy describes an AI-driven run");
  assert(sample.modelCalls > 0, "An AI-driven sample made model calls");
  assert.equal(sample.audio, false);
  assert.equal(journal.recording.source, "tab");
  assert.equal(journal.recording.status, "complete");
  assert(
    journal.entries.some((entry) => entry.url.endsWith("/fennel/connected")),
    "The run reached Fennel's connected calendar",
  );
  const vtt = await Bun.file(resolve(dist, "assets/sample/walkthrough.vtt")).text();
  const guide = await Bun.file(resolve(dist, "assets/sample/walkthrough.md")).text();
  assert(vtt.startsWith("WEBVTT\n"));
  const firstCue = vtt
    .split(/\n\n+/)
    .find((block) => block.includes("-->"))
    ?.split("\n")
    .slice(1)
    .join(" ");
  assert(firstCue && guide.includes(firstCue), "The captions and the guide name the same steps");
  for (const text of [JSON.stringify(journal), vtt, guide])
    assert(!/fennel-sample-only|AIza[\w-]{30,}/.test(text), "No password or key in the exports");
  const home = await Bun.file(resolve(dist, "en.html")).text();
  assert(
    home.includes(`width="${sample.media.width}" height="${sample.media.height}"`),
    "The player has the recording's own shape",
  );
  assert(
    home.includes(
      escapeAttr(
        catalogs.en.home.sample.facts.replace(
          "{seconds}",
          String(Math.round(sample.media.durationSeconds)),
        ),
      ),
    ),
    "The facts line gives the recording's real length",
  );
  const css = await Bun.file(resolve(dist, "assets/style.css")).text();
  assert(!css.includes("@import"), "Shared CSS is combined, not left as a missing runtime import");
  assert(/url\(["']?\.\/ui\/fonts\/schibsted-grotesk-latin-wght-normal\.woff2["']?\)/.test(css));
  assert(!css.includes("data:"), "The CSP must not need inline fonts or images");
  assert(css.includes("@property --rec"), "The film timer is a seekable CSS counter");
  assert(css.includes("@property --u"), "The stage scales by one registered length");
  assert(css.includes("@media (scripting:none),print"), "Without the script the stage rests");
  // Each typed word takes its delay from an nth-child rule, so the longest sentence needs one.
  const typedWords = Math.max(
    ...locales.flatMap((locale) =>
      [catalogs[locale].home.film.panel.prompt, catalogs[locale].home.film.panel.reply].map(
        (sentence) => sentence.split(" ").length,
      ),
    ),
  );
  assert(
    css.includes(`.typed span:nth-child(${typedWords})`),
    `The typing timeline has a delay for every one of ${typedWords} words`,
  );
  // A misspelt keyframes name makes its animation vanish without an error, so every name an
  // `animation` declaration uses must have a @keyframes rule.
  const source = await Bun.file(new URL("../src/style.css", import.meta.url)).text();
  const defined = new Set([...source.matchAll(/@keyframes\s+([\w-]+)/g)].map((match) => match[1]));
  const timing = new Set(["none", "linear", "ease", "ease-in", "ease-out", "ease-in-out"]);
  const used = new Set<string>();
  for (const [, value = ""] of source.matchAll(/(?<![-\w])animation:([^;]+);/g)) {
    let depth = 0;
    let part = "";
    const parts: string[] = [];
    for (const character of value) {
      if (character === "(") depth++;
      if (character === ")") depth--;
      if (character === "," && depth === 0) {
        parts.push(part);
        part = "";
      } else part += character;
    }
    parts.push(part);
    for (const entry of parts) {
      const name = entry
        .replace(/\([^)]*\)/g, "")
        .split(/\s+/)
        .find((token) => /^[a-z][\w-]*$/.test(token) && !timing.has(token));
      if (name) used.add(name);
    }
  }
  assert.deepEqual(
    [...used].filter((name) => !defined.has(name)),
    [],
    "Every animation names a @keyframes rule that exists",
  );
  assert(used.size > 60, "The timeline's animations were found");
  // Dark is written twice, like the tokens: for the person's choice (:root[data-theme="dark"]) and
  // for a page the theme script has not reached, which follows the system. The two must hold the
  // same rules, and no other prefers-color-scheme rule may exist, so nothing follows the system
  // against the person's choice. Both are for the screen only, so paper stays light: no dark rule
  // may sit outside `@media screen`.
  const darkMedia =
    /@media screen and \(prefers-color-scheme: dark\) \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g;
  const screenMedia = /@media screen \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g;
  const plain = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const outside = plain.replace(darkMedia, "").replace(screenMedia, "");
  assert(!outside.includes("prefers-color-scheme"), "Every dark media rule is a system fallback");
  assert(
    !outside.includes('[data-theme="dark"]'),
    "Every chosen-dark rule is inside @media screen, so print stays light",
  );
  const rulesOf = (text: string) =>
    [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
      ([, selector = "", body = ""]) =>
        `${selector.replace(/\s+/g, " ").trim()} { ${body.replace(/\s+/g, " ").trim()} }`,
    );
  const unprefixed = (rule: string) =>
    rule
      .replaceAll(':where(:root[data-theme="dark"]) ', "")
      .replaceAll(":where(:root:not([data-theme])) ", "")
      .replace(':root[data-theme="dark"]', ":root")
      .replace(":root:not([data-theme])", ":root");
  const chosenDark = [...plain.matchAll(screenMedia)]
    .flatMap(([, inner = ""]) => rulesOf(inner))
    .filter((rule) => rule.includes('[data-theme="dark"]'));
  const systemDark = [...plain.matchAll(darkMedia)].flatMap(([, inner = ""]) => rulesOf(inner));
  assert(chosenDark.length > 5, "The site's dark rules were found");
  assert.deepEqual(
    systemDark.map(unprefixed),
    chosenDark.map(unprefixed),
    "The system dark rules match the chosen dark rules",
  );
  assert(
    systemDark.every((rule) => /^(?::where\()?:root:not\(\[data-theme\]\)/.test(rule)),
    "Every system dark rule applies only before the theme script has run",
  );
  const film = await Bun.file(resolve(dist, "assets/film.js")).text();
  assert(film.includes("getAnimations"), "The film script seeks the CSS timeline");
  assert(
    !/fetch\(|XMLHttpRequest|localStorage|document\.cookie/.test(film),
    "The film makes no requests",
  );
  const headers = await Bun.file(resolve(dist, "_headers")).text();
  assert(headers.includes(securityHeaders["Content-Security-Policy"]));
  assert(
    !/unsafe-inline|unsafe-eval|https:|\*/.test(
      securityHeaders["Content-Security-Policy"].replaceAll("https://widget.featury.app", ""),
    ),
    "featury's help panel is the one third party",
  );
  assert.equal(
    await Bun.file(resolve(dist, "_redirects")).text(),
    "/ /en 302\n/privacy /en/privacy 302\n/terms /en/terms 302\n",
  );

  const copy = structuredClone(catalogs.en);
  const hostile = '<script>alert("x")</script> & $\' "quoted"';
  copy.home.heading = hostile;
  copy.home.title = hostile;
  copy.home.film.chapters[0] = { title: hostile, body: hostile };
  // The run trail fills the plan's title and steps into its templates before escaping them.
  copy.home.film.panel.planTitle = hostile;
  copy.home.film.panel.planSteps[0] = hostile;
  // The structured data repeats the description and the questions, so they cannot close a script.
  copy.home.description = hostile;
  copy.home.faq.items[0] = { q: hostile, a: hostile };
  const escaped = renderPage("en", "home", copy);
  assert(!escaped.includes("<script>"));
  assert.equal(
    (escaped.match(/<script/g) ?? []).length,
    5,
    "Hostile copy adds no script: the theme file, the control, the film and two data blocks",
  );
  assert(
    escaped.includes(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; $' &quot;quoted&quot;",
    ),
  );
  assert(escaped.includes(`<title>&lt;script&gt;`));
  console.log(
    "Site self-check passed: every page, language metadata, local links, share cards, structured data, llms.txt, the theme scripts and control, real 404s and HTML escaping.",
  );
} finally {
  await server.stop(true);
}
