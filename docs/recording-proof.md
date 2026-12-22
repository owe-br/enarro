# What has been tested

What was checked, how, and what still isn't. A controlled check uses Chrome for Testing 151 on macOS with a throwaway profile, local pages and fake AI, voice and app services. It doesn't show how a real model or a real website behaves.

## By hand

In Brave, on 2026-10-29: recording a tab, recording a window with its address bar, playing the video and canceling Chrome's share dialog all worked. A popup the site opened showed up in the window recording on that machine. That isn't guaranteed on every system.

## In a controlled browser

| Check                                                                                        | Last full pass |
| -------------------------------------------------------------------------------------------- | -------------- |
| Chat, question, plan, Start, clicks, typing, password fill, takeover, Stop and the saved MP4 | 2026-12-10     |
| A request from an AI app with no click, from the request to the saved file                   | 2026-12-10     |
| The extension's worker restarted while a run waits for an answer or for Start                | 2026-11-01     |
| Voice-over editor, caption times and the exported copy, in MP4 and WebM                      | 2026-11-26     |
| A person's own voice: every failure, Stop, lost replies and where the key goes               | 2026-11-04     |
| Two minutes of tab recording: 128 seconds of video in three saved pieces                     | 2026-10-31     |

The account and Enarro's server were removed in December 2026, and the first screen, the Deepgram voice and the video templates were added. After that, the voice cases ran again on 2026-12-22, Deepgram included: every case passed, and the script then hung while it closed its own browser. The full browser check has not run on that version yet.

With a real Gemini key, on 2026-11-04, the packaged extension made one short voice test (2.24 s of audio in 5 s). A line of 1,889 characters took 38.8 s for 102.4 s of audio.

## Not tested yet

- A real run in the packaged build after the account was removed, from pasting a real Google key to the finished video.
- A real ElevenLabs or Deepgram key, or a real OpenAI-compatible speech server.
- Chrome's own permission prompts. Headless Chrome can't show them, so the checks answer them.
- The plan sign-ins (ChatGPT, Claude, Google Antigravity, OpenCode Zen, Kimi Coding, Grok, Meta Muse and GitHub Copilot) in the packaged build, and whether their servers accept the header rules in `provider-rules.ts`.
- Screen and window recordings while the agent works, with the address bar, a separate popup and Chrome's debugging notice in the picture.
- Recordings of an hour or more, a full disk, denied system permissions and a worker restart while recording.
- An unattended tab recording longer than 5 minutes, or one whose window is behind another app.
- Edge, Windows, Linux and a browser that can't encode H.264.
- How the voices sound. Nobody has checked pronunciation in any language.

## What Chrome does

Facts we measured in Chrome for Testing 151, so nobody has to find them again:

- Tab capture without a size gives an 800 by 600 frame with black bars. Enarro asks for the tab's own size.
- Attaching the debugger shows Chrome's notice, and every tab gets 56 px shorter. A size read before the notice lands makes the video letterboxed, so `prepareBrowser` waits for it.
- Chrome gives a tab stream 10 seconds to deliver its first frame. A slow first frame ends in `Timeout starting video source`. A stream ID used after 11 seconds fails at once.
- `tabCapture` works only on a tab where the person clicked Enarro, and stops working when that tab moves to another site. Access to the site doesn't count as the click.
- `Page.startScreencast` sends a frame only when the page changes: 25 to 32 a second on an animated page, 4 to 9 in 5 seconds on a still one. The offscreen page repaints the last frame, which gave a steady 30 fps.

## Run the checks

```sh
bun run --cwd apps/extension build
bun run proof:browser
bun scripts/narration-browser-proof.ts            # voice-over editor, voices and export
bun scripts/narration-browser-proof.ts --voice    # voices only, about 4 minutes
```

They use Chrome for Testing from `~/.cache/puppeteer/chrome`, or the one in `ENARRO_TEST_CHROME`. Regular Chrome ignores unpacked test extensions. Reports and screenshots go to `~/.cache/enarro/extension/`. Set `ENARRO_EXTENSION_DIST` to test another build.
