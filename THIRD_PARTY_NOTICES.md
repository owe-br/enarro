# Third-party notices

## TabRunner

Browser-control code and observation patterns under `apps/extension/src/modules/browser` are adapted from [tabrunner/tabrunner](https://github.com/tabrunner/tabrunner), revision `eea7c4d451febb7d0789e8744ad41ebed1372043`. The plan sign-in redirect capture and the one-token-source-per-sign-in pattern in `apps/extension/src/modules/agent/sign-in.ts`, the Claude sign-in and plan request shape in `claude.ts`, the header rules in `provider-rules.ts`, and the provider brand glyphs in `apps/extension/src/ui/ProviderMark.tsx` are adapted from its `modules/providers/oauth.ts`, `credential.ts`, `claude-oauth.ts`, `anthropic.ts`, `http.ts`, `origin.ts` and `ui/ProviderIcon.tsx` at revision `71a445d`.

MIT License

Copyright (c) 2026 Gus

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Mediabunny

Narration exports use unmodified [Mediabunny 1.65.0](https://github.com/Vanilagy/mediabunny/tree/v1.65.0), revision `cd6612380c7e3f1261d74b9b550e6fc3b65a53bc`, under MPL-2.0. The extension includes its license and source links under `third-party/`. The [published package](https://registry.npmjs.org/mediabunny/-/mediabunny-1.65.0.tgz) includes the original source files and notices.

## Schibsted Grotesk

The shared styles in `packages/ui` bundle the upright Latin variable font from [`@fontsource-variable/schibsted-grotesk` 5.3.0](https://registry.npmjs.org/@fontsource-variable/schibsted-grotesk/-/schibsted-grotesk-5.3.0.tgz). Fontsource identifies the upstream as Google Fonts Schibsted Grotesk v7, last modified 2025-09-05. The font is licensed under SIL Open Font License 1.1. Copyright 2023 The Schibsted-Grotesk Project Authors.

`packages/ui/assets/fonts/schibsted-grotesk-latin-wght-normal.woff2` is an unmodified 46,752-byte file, with weights 400 through 900. It covers English, Brazilian Portuguese and Spanish. Its SHA-256 is `4c8b93f431d462c696e12b9d6a033feb3394d36e66e781357c496b95d8a75e05`. The full license is in `packages/ui/assets/fonts/OFL.txt`; archive integrity and source paths are in `packages/ui/assets/fonts/SOURCE.json`. No package scripts were run and no remote font request is needed.

The share cards, the Chrome Web Store tile and the lockup in `brand/` are drawn by `scripts/gen-brand-assets.ts` with two static copies of the same font, because its renderer reads neither woff2 nor variable fonts. They are cut from the [Google Fonts variable file](https://github.com/google/fonts/blob/main/ofl/schibstedgrotesk/SchibstedGrotesk%5Bwght%5D.ttf) (SHA-256 `6ceeadf6be8e1fd7687011c7fa38ed0edd1abe967a0b73d97caec183552e823d`) at weights 400 and 700, then reduced to the Latin characters English, Brazilian Portuguese and Spanish use. `brand/fonts` holds the two files, the license and `SOURCE.json` with the exact steps.

## Lucide icons

`packages/ui/src/icons.ts` copies outline icon node data from [`lucide-static` 1.66.0](https://registry.npmjs.org/lucide-static/-/lucide-static-1.66.0.tgz) (`icon-nodes.json`), unmodified apart from dropping React keys.

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## Dependencies and reference research

Installed dependencies keep their own license files. Enarro's mark in brand/mark.svg is original project artwork.

No Cap, ShareX, unresolved-license extension, OpenScreen wallpaper or third-party cursor artwork is copied into this first build. OpenScreen was studied as a future MIT media-logic reference; its native runtime is not included. See docs/research.md before adding code or assets from any reference.
