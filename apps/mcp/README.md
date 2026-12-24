# enarro-mcp

The local MCP server for [Enarro](https://enarro.owe.com.br). Let Claude Code, Cursor, Codex or any MCP client ask the Enarro Chrome extension to record real browser videos.

```text
request_recording(goal: "Show how to invite a teammate", site: "https://app.example.com")
```

With **Let AI apps record without asking** on in Enarro (the default once the bridge is on), an ordinary plan can finish with no click. From Enarro 0.3.4, plans with setup, actions on your behalf or a pop-up wait for your approval before starting. From 0.3.20, Enarro asks in a small window that opens over what you are doing. Enarro opens the site, plans with the AI you chose in Enarro (a subscription sign-in, an API key or a local model), records while it drives the browser and lets your AI app save the file. You see it happen (a notification, the run in Enarro's panel, Chrome's debugging bar) and can watch, take over or stop at any moment.

Some things still wait for you, and `get_status` says which: a site Chrome has not let Enarro open yet, a screen recording (you pick what to share), a question from the AI, or a click outside the plan's marked steps that would act for you (send, pay, post, delete, accept). A notification tells you.

From Enarro 0.3.12, if the agent gets stuck on its part, `get_status` tells you why and whether the video is paused. It distinguishes an account the agent could not verify from one missing in the account selector. The agent’s full message stays in Enarro. Giving control back resumes the video. Approvals, manual steps and taking control yourself keep recording. Nothing is recorded during setup.

With the switch off, a request puts a card in Enarro's side panel chat. You review it, plan with your chosen AI and start recording in Enarro; the agent then does the plan's steps itself and asks only when it needs you. Saving the video back to disk needs a separate check box.

## How it fits together

```text
MCP client A -> stdio proxy A -+
                               +-> shared local broker <- WebSocket <- Enarro extension
MCP client B -> stdio proxy B -+                                              |
                                                                              v
                                                                       your Chrome tabs
```

Each MCP client starts a small stdio proxy (`enarro-mcp`). Proxies discover or start one shared local broker on `127.0.0.1:43129` (by default). Multiple clients share that single bridge without port conflicts, while each client keeps its own session and can only inspect, stop or save its own recording requests.

The extension dials out to the broker because a Chrome MV3 service worker cannot listen on a socket. When the bridge is off, the extension dials nothing and sets no alarms. Once you turn it on, a 30-second alarm keeps the link ready and reconnects automatically whenever an MCP client starts.

## Setup

Requires [bun](https://bun.sh) and the Enarro Chrome extension.

1. Turn on **Enable the bridge** in Enarro under **Settings -> MCP**.
2. Connect your AI app. In Claude Code, install the plugin. It starts the bridge and adds the skill that tells Claude when to ask Enarro for a video:

```bash
claude plugin install enarro --marketplace owe-br/plugins
```

Or add only the MCP server, without the skill. `--scope user` makes it work in every project:

```bash
claude mcp add --scope user enarro -- bunx enarro-mcp@latest
```

Use one or the other, not both, or Claude lists the same tools twice. To remove the manual setup:

```bash
claude mcp remove --scope user enarro
```

In Codex:

```bash
codex mcp add enarro -- bunx enarro-mcp@latest
```

In Antigravity (its app, IDE and command line share this setting):

```bash
agy mcp add enarro bunx enarro-mcp@latest
```

In Gemini CLI:

```bash
gemini mcp add --scope user enarro bunx enarro-mcp@latest
```

In Cursor or another MCP client, add it to the config file:

```json
{
  "mcpServers": {
    "enarro": {
      "command": "bunx",
      "args": ["enarro-mcp@latest"]
    }
  }
}
```

3. Call `health`. It reports whether Enarro is connected, which AI is ready and what to do if anything is missing.

The broker starts with the first client and exits after 10 seconds idle once the last client closes.

## Configuration

| Variable / Flag                                            | Default                            | What it does                                                                                 |
| ---------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `ENARRO_MCP_PORT` / `--port`                               | `43129`                            | Shared local WebSocket port. Must match Settings -> MCP.                                     |
| `ENARRO_EXTENSION_ID` / `--extension-id`                   | `eaacffipoingejpojffdiifkkgffbaib` | Extension ID accepted by the broker. Change only for a custom build with another ID.         |
| `ENARRO_MCP_RUNTIME_DIR` / `--state-dir`                   | `~/.cache/enarro/mcp`              | Private mode-700 folder for broker metadata and exported videos (respects `XDG_CACHE_HOME`). |
| `ENARRO_MCP_MAX_RECORDING_BYTES` / `--max-recording-bytes` | `536870912` (512 MiB)              | Maximum exported video size in bytes.                                                        |

Clients sharing a port must use matching settings. A settings mismatch leaves the running broker alone, and the client's `health` tool says what to change.

When a newer client on the same protocol starts, it asks an older broker to hand over. The broker agrees only when no recording needs it: no request is running or waiting for you, no video is being written, and no finished video has waited less than 30 minutes to be saved. It then stops, and the newer client starts its own. While a recording needs the old broker, the newer client uses it and takes over when the recording ends. Clients and brokers on different protocols never hand over: the client's `health` says what to update. A broker from 0.1.9 or older cannot hand over, so it stays until every client that uses it has restarted.

When your computer wakes, the broker gives clients time to reconnect to their existing sessions. If the broker stops, crashes or hands over, your app stays connected to its local proxy, but the new broker starts a new session. It cannot take over requests from the previous session. A call in progress returns an error and is never sent again. Check `get_status` first. If it reports `unknown-request`, check the chat and recordings in Enarro before requesting another video. Clients from 0.1.9 or older cannot do this, so reconnect them once (in Claude Code, `/mcp`).

## Tools

- `health()` checks whether Enarro is connected, reports the extension ID, version, AI readiness and whether a recording is running, and explains how to fix a missing link. Call this first.
- `video_template(id?)` returns the rules for a common kind of video, to read before you plan it: `google-oauth`, `meta-app-review`, `tiktok-app-review`, `slack-marketplace`, `tour`, `how-to`, `release` or `bug`. For a review it includes the platform's own page, what to have ready and what to check before sending. Without an `id` it lists them.
- `request_recording(goal, site?, instructions?, title?, steps?, setupSteps?, captions?, consequentialSteps?, sites?, logins?, capture?)` sends one request to Enarro. `site` is the page to start on; without it the request waits for you in the chat. Send `title` and `steps` (up to 30, each up to 1,000 characters) when you already know what the video shows: Enarro runs them instead of planning. Use a short action title, then a colon and any details, for example `Check the account: Open the account list and confirm the selected account`. `consequentialSteps` lists, by number from 1, the steps that act for you: send, pay, post, delete, sign in or accept a consent screen. The plan shows them as "On your behalf". Approve them together before the recording starts. A click like that on any other step stops and waits for you. `setupSteps` lists what must happen before the video and stay out of it, such as signing in to the app and to Instagram for an App Review video. Enarro does those first, off camera, with the same rules as the steps: each may sign in or accept a consent screen named in the approved plan, and a two-factor code still waits for you. Then it starts recording at step 1. Send them only with `steps`; both together hold up to 30. They need Enarro 0.1.9 or newer. An older Enarro gets nothing, and the call says to update Enarro, or to do the setup by hand and send the request again without `setupSteps`. `captions` holds one caption per step, in the same order (up to 160 characters each, `""` for a step without one): what the viewer reads on screen while that step plays, such as the permission it shows and why the app needs it. Put captions there, not in the step text, and write them in the language the viewers read. Open a step on the plan to read its caption. From Enarro 0.3.15, `save_recording` includes visible captions on the video for steps with recorded times. The original, optional .vtt file and voice-over draft stay in Enarro. Earlier versions save the original video. Without `captions`, the caption file names each action Enarro takes. They need Enarro 0.2.0 or newer. An older Enarro gets nothing, and the call says to update Enarro or to send the request again without `captions`. `logins` holds the sign-in of a test or demo account, one per site of the plan (`site`, `username`, `password`). Enarro uses it for this video only, and its AI never sees the password. They need Enarro 0.3.21 or newer. For your own accounts, save the site's password once in Enarro (**Settings -> Passwords**, or **Remember on this device** when you type one before a recording), and every run on that site signs in with it, the ones your AI app starts on its own included. Without one, Enarro hands the sign-in to you, and `get_status` names the site that needs a password. `sites` lists other sites the video opens, the setup's sites included (up to 11). `capture` is `tab` (the default) or `screen`. A run starts with one tab on `site`. Write "Open a tab on [site]" when a step needs a separate tab. The agent can call `open_tab`. A tab recording follows tabs the agent opens without asking you to pick what to share. From 0.3.11, reviewed multi-site plans follow tabs opened by the site by default. Start asks Chrome for navigation access across tabs along with access to the sites. Enarro checks only for tabs its clicks open on plan sites. Uncheck the option to handle new tabs yourself for this video. You can also remove the browser grant there. Include the sign-in and return sites in the plan. If access is off, Chrome cannot verify which tab opened or the site opens a separate window, you take over and that page stays out of a tab recording. Use `screen` to show the address bar or the popup window itself. Chrome asks you to pick a window or screen; Enarro uses its own window for the run. Enarro 0.2.0 and older still need `screen` to follow tabs. Enarro uses its configured language. One active request runs at a time; a second request gets a busy error without leaking the other session's details.
- `get_status(requestId, waitSeconds?)` reads only this session's request: its state, what happens next or what it waits for, and the plan step being recorded ("Step 2 of 5: ..."). Pass `waitSeconds` (0 to 55) to block until the status changes instead of polling. Includes the saved file path and SHA-256 checksum once export finishes.
- `stop(requestId)` asks Enarro to stop only this session's request without deleting video. Repeated calls never send a second stop command.
- `save_recording(requestId)` saves only this session's completed video. With the switch on it works as soon as the video is complete, unless Enarro typed a password while it recorded: the video may show it, so the user watches it and checks the export box first. Otherwise you check the export box in Enarro first; until then it returns `needs_user` and exports nothing.

Exports go only into `<state-dir>/recordings` with random filenames and mode `600`. MP4 and WebM headers must match the reported format. Chunks are at most 256 KiB, written one acknowledged chunk at a time, and finalized atomically without overwriting existing files.

## Security

The broker listens only on `127.0.0.1`. Its local HTTP endpoint requires a per-broker random bearer token stored in a mode-600 file inside a mode-700 folder and rejects unexpected `Host` or `Origin` headers. Its WebSocket checks `Host`, the configured `chrome-extension://<id>` `Origin`, the `hello` extension ID and protocol version 3.

These checks do not protect against software running under your own OS user account or root, which can already read your local files and Chrome profile. Only connect MCP clients you trust: with **Let AI apps record without asking** on, any of them can start a recording on the sites Chrome lets Enarro open and save the video. Turn the switch off to approve each one in Enarro. Your own passwords (you save them in Enarro, not in your AI app), two-factor codes and sites Chrome has not allowed stay with you either way.

## Check locally

From `apps/mcp`:

```sh
bun run smoke.ts
bunx vitest run src/bridge.test.ts src/handover.test.ts
bun run lint
bun run typecheck
bun run build
bun src/package-check.ts
```
