# Enarro public site

The static site at [enarro.owe.com.br](https://enarro.owe.com.br): real HTML and CSS plus small first-party scripts. Portuguese pages also load featury's help panel. There is no form, account or analytics.

## Build and view

From the repository root:

```sh
bun run --cwd apps/site build
bun run --cwd apps/site preview
```

Open `http://127.0.0.1:43128/en`. The output is `apps/site/dist`. No environment file or key is needed.

## Pages

Each page exists in `/en`, `/pt-BR` and `/es`:

| Route          | Page                                                                           |
| -------------- | ------------------------------------------------------------------------------ |
| `/<locale>`    | Home, with the example film                                                    |
| `/videos/<id>` | `google-oauth`, `meta-app-review`, `tiktok-app-review` and `slack-marketplace` |
| `/privacy`     | Privacy policy                                                                 |
| `/terms`       | Terms of use                                                                   |

`/` redirects to `/en`. Every language has its own 404 page, and the top-level `404.html` turns off Cloudflare Pages' single-page fallback, so a missing page is a real 404.

## Source

- `src/site.ts`: the templates, the route list and the film's chapter marks.
- `src/locales/*.json`: all the words, in three languages. A change lands in all three together.
- `src/style.css`: layouts, the drawn product pieces and the film's timeline.
- `src/film.ts`, `src/theme-control.ts`, `src/help.ts`: the scripts.
- `assets/sample`: a real recording and its exports.

The review pages take what to have ready and what to check from `packages/shared/src/templates`, the same words the extension shows. What each reviewer wants to see comes from the platform's own page, linked on ours with the date we read it. Read that page again before you change a rule.

The film is a labelled example with a made-up app, Fennel, not recorded evidence. It is HTML, SVG and paused CSS keyframes, and `src/film.ts` sets their time from one playhead. [DESIGN.md](DESIGN.md) has the chapters and the rules.

## Checks

```sh
bun run --cwd apps/site typecheck
bun run --cwd apps/site lint
bun run --cwd apps/site self-check
bun run --cwd apps/site smoke
```

`self-check` builds the site and checks routes, metadata, links, 404s, HTML escaping, the security headers, share cards, structured data, `llms.txt`, and that the film uses the extension's own words.

`smoke` opens the built site in Chrome for Testing, with the network blocked: every page in two sizes and both themes, then the film, the menus, the theme, print, reduced motion and the keyboard. Set `ENARRO_TEST_CHROME` if Chrome for Testing isn't under `~/.cache/puppeteer/chrome`. Both checks run by hand.

## Record the sample again

Build the extension, then run this with a Google key:

```sh
ENARRO_SAMPLE_GEMINI_KEY=... bun apps/site/scripts/record-sample.ts --ai
```

A real model plans and drives Enarro on Fennel in a disposable Chrome profile, and the script plays the person. Each attempt is a paid model run, and the script stops after three. It writes the files and their hashes to `assets/sample` and frames for review to `~/.cache/enarro/site/sample/`. Look at the frames and play the video before you publish it.

Without `--ai`, the script records the scripted local pages with no model. `--duration-seconds` and `--out-dir` make a long capture for testing.

## Deploy

Start **Deploy site** from the Actions tab, on `main`. It builds, uploads to Cloudflare Pages and checks the result.
