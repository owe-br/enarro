# Enarro

Enarro is a Chrome extension that records videos of software. You say what the video should show. An AI plans the steps, does them in your browser and records the result.

```text
Show how to invite a teammate.
```

You read the plan and press Start. You get an MP4 (WebM when the browser can't make MP4), captions and a written guide.

It is free and open source. There is no account: you connect your own AI, and your videos stay on your computer.

## Install

Open [Enarro in the Chrome Web Store](https://chromewebstore.google.com/detail/eaacffipoingejpojffdiifkkgffbaib) and press **Add to Chrome**. It needs desktop Chrome or another Chromium browser, version 118 or newer.

A new version can reach GitHub some days before the store. To install it from the zip:

1. Download `enarro-<version>-chrome.zip` from the [latest release](https://github.com/owe-br/enarro/releases/latest) and unzip it.
2. Open `chrome://extensions` and turn on Developer mode.
3. Press **Load unpacked** and pick the unzipped folder.

## Record your first video

1. Open the site you want to show and click Enarro in the toolbar.
2. Paste a Google key. The panel links to the page that creates one for free. The same key plans the video and reads the voice-over aloud.
3. Pick a kind of video, or write what it should show.
4. Read the plan. Ask for changes, or press Start.
5. Watch it work. It hands you the browser for two-factor codes and CAPTCHAs, and you can take over or stop at any time.

To record without AI, choose **Record without AI** and use the site yourself.

## Videos for app reviews

Some platforms ask for a video before they approve your app. Enarro knows what each one wants to see:

| Review                    | Guide                                                 |
| ------------------------- | ----------------------------------------------------- |
| Google OAuth verification | https://enarro.owe.com.br/en/videos/google-oauth      |
| Meta App Review           | https://enarro.owe.com.br/en/videos/meta-app-review   |
| TikTok app review         | https://enarro.owe.com.br/en/videos/tiktok-app-review |
| Slack Marketplace         | https://enarro.owe.com.br/en/videos/slack-marketplace |

There are templates for a product tour, a how-to, a release demo and a bug report too. The reviewers decide on their own, so watch the video before you send it.

## Use another AI

Open **Settings**, then **AI**.

- **A key**: OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Moonshot (Kimi), Kimi Coding, Z.ai, Qwen, OpenCode Go, Together, Fireworks or Cerebras.
- **A plan you already pay for**: Google Antigravity, ChatGPT, Claude, OpenCode Zen, Kimi Coding, Grok, Meta Muse or GitHub Copilot. Google and Anthropic may limit their use outside their own apps.
- **A model on your computer**: Ollama or LM Studio.
- **Anything else** that follows OpenAI's API format.

Your messages and the text of the pages go straight from your browser to the AI you choose, and that provider bills you. A key lasts until you close the browser unless you tick **Remember the key on this device**. Enarro doesn't encrypt the keys it keeps.

## Add a voice

Open **Settings**, then **Voice**. Use a key from Google Gemini, ElevenLabs or [Deepgram](https://console.deepgram.com/signup?jump=keys), or any speech server that follows OpenAI's format. Each line you generate is one request to that provider.

## Ask for a video from Claude Code, Codex or Cursor

Turn on **Enable the bridge** in **Settings**, **MCP**. Then, in Claude Code:

```sh
claude plugin install enarro --marketplace owe-br/plugins
```

The [MCP guide](apps/mcp/README.md) covers the other apps.

## Good to know

- A tab recording leaves out the address bar and other tabs. Pick a screen or window when the video needs them.
- Recordings have no microphone or tab sound. You add the voice-over afterwards.
- Removing the extension deletes your recordings. Download the ones you want to keep.
- A finished recording doesn't prove the task worked. Watch it before you share it.

## Build it yourself

You need [bun](https://bun.sh) 1.4.2 or newer.

```sh
bun install
bun run --cwd apps/extension build
```

Load `apps/extension/dist/chrome-mv3` with **Load unpacked**. After another build, reload the extension on `chrome://extensions`.

| Folder            | What it is                                       |
| ----------------- | ------------------------------------------------ |
| `apps/extension`  | The Chrome extension                             |
| `apps/mcp`        | `enarro-mcp`, the bridge for AI apps             |
| `apps/site`       | [enarro.owe.com.br](https://enarro.owe.com.br)   |
| `packages/shared` | Contracts and templates all three use            |
| `packages/ui`     | Colors, type, icons and the font                 |
| `plugin`          | The plugin for Claude Code and other AI apps     |
| `scripts`         | Checks in a real browser, brand assets, releases |

[AGENTS.md](AGENTS.md) explains the architecture and the checks. [PRODUCT.md](PRODUCT.md) says what Enarro does, and [docs/recording-proof.md](docs/recording-proof.md) says what has been tested.

To propose a change, open a pull request. To report a problem, [open an issue](https://github.com/owe-br/enarro/issues): when a run fails, the panel's **Details** has the exact cause, with your keys removed.

## License

[MIT](LICENSE). Code and fonts from other projects are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
