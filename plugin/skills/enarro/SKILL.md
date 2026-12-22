---
name: enarro
description: |
  Request real browser video recordings (product demos, how-to tutorials, release demos, app-review recordings) from the user's Enarro Chrome extension over its local MCP bridge. Use when the user asks to record a video, capture a browser demo, make a walkthrough recording, or save an Enarro recording.
---

# Enarro

Enarro records real browser videos inside the user's Chrome. You do not drive the browser yourself: you send a recording request, Enarro's agent drives the browser with the AI the user chose in Enarro while it records, and you save the finished video file locally.

When the user lets AI apps record without asking (on by default in Enarro), ordinary plans can finish with no click. From Enarro 0.3.4, plans with setup, actions on the user's behalf or a pop-up wait for the user to approve the plan or ask for changes. Enarro then opens the site, plans (or runs your steps), records and lets you save the file. The user sees it happen and can take over or stop. When the switch is off, the request waits in Enarro's chat for the user.

## The tools

| Tool                                                                                                                           | Use it for                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `health`                                                                                                                       | First call, and after any connection error. Reports connection, port, extension ID/version, AI readiness and any fix needed.                                                   |
| `video_template(id?)`                                                                                                          | Read the rules for a common kind of video before you plan it: `google-oauth`, `meta-app-review`, `tiktok-app-review`, `slack-marketplace`, `tour`, `how-to`, `release`, `bug`. |
| `request_recording(goal, site?, instructions?, title?, steps?, setupSteps?, captions?, consequentialSteps?, sites?, capture?)` | Send one recording request. Always send `site` (the page to start on). Send `title` and `steps` when you know what the video shows: Enarro runs them instead of planning.      |
| `get_status(requestId, waitSeconds?)`                                                                                          | Follow your request: state, what happens next or what it waits for, and the step being recorded. Pass `waitSeconds: 30` (max 55) instead of tight polling.                     |
| `stop(requestId)`                                                                                                              | Ask Enarro to stop your own active request without deleting video. Never affects other recordings.                                                                             |
| `save_recording(requestId)`                                                                                                    | Save your completed video to the local private recordings folder.                                                                                                              |

## The loop

```text
health()                                  <- confirm Enarro is connected and an AI is ready
request_recording(goal, site, steps?, setupSteps?, captions?, consequentialSteps?, capture?, ...)
while state is not complete/stopped/failed/unknown:
    get_status(requestId, waitSeconds=30) <- blocks until something changes
    if the message says it waits for the user (a site to allow, a screen to pick,
    a question, a click to approve, a two-factor code, a password to save, the chat):
        tell the user, in their words, what Enarro is waiting for
if state is complete:
    save_recording(requestId)             <- starts the local export
    if it returns needs_user: ask the user to allow export in Enarro (Settings -> MCP), then call it again
    get_status(requestId, waitSeconds=30) <- returns the local file path and SHA-256
```

## Rules that matter

- **Call `health` first.** If Enarro is not connected, relay the exact fix from `health` (turn on **Enable the bridge** in Enarro under **Settings -> MCP** and open the side panel once).
- **Start from a template.** For a video a platform reviews (Google OAuth verification, Meta App Review, TikTok, Slack Marketplace), or a tour, how-to, release demo or bug report, call `video_template` first. Follow its `rules` in your steps and captions, send the `capture` it names, tell the user what to have ready (`haveReady`), and go through `checkAfter` with them once the video is saved.
- **Send the site.** Without `site`, Enarro cannot record on its own and the request waits in the chat.
- **Plan only the scenes the user asked for.** When you know the flow, write short steps in order, one action each ("Open Team", "Click Invite"). Add `sites` for every other site the video opens, such as a sign-in page.
- For a message delivery demo, show the same existing message on both ends. If the user asks for a reply, plan one reply and show it arriving. Don't require an automatic reply, a specific author or an extra test message unless the user asks.
- **Mark the steps that act for the user.** List in `consequentialSteps` the numbers (from 1) of the steps that send, pay, post, delete, sign in or accept a consent screen. The plan lists them as "On your behalf" and waits for the user to approve them together. A click like that on any other step stops and waits for the user, so an unmarked "Click Allow" step is not hands-free.
- **Caption each step for the viewer.** Put each step's caption in `captions`, one per step in the same order (`""` for a step without one, up to 160 characters each), not in the step text. Write them in the language the viewers read, such as English for Meta's App Review, whatever language the user's Enarro uses. From 0.3.15, `save_recording` includes the captions on the video for steps with recorded times. Wait for `complete` while Enarro adds them. The original video and optional .vtt file stay in Enarro. Earlier versions save only the original video. They need Enarro 0.2.0 or newer; if the call returns `update-needed`, tell the user to update Enarro, or send the request again without `captions`.
- **Keep the setup out of the video.** Use `setupSteps` only for work the video needs but shouldn't show, such as signing in if the user is signed out. Enarro does those first, off camera, including any sign-in and consent screens the user approved, then records `steps` from step 1. Send them only with `steps` (both together hold up to 30), and list their sites in `sites`. They need Enarro 0.1.9 or newer; `health` shows the version. If the call returns `update-needed`, tell the user to update Enarro, or to do the setup by hand and then send the request again without `setupSteps`.
- **Pick what to record.** A run starts with one tab on `site`. Say "Open a tab on [site]" when a step needs another tab. The agent can use `open_tab`. `capture: "tab"` (the default) follows the tabs the agent opens and records only the pages. Include all sign-in and return sites. From 0.3.11, reviewed multi-site plans follow verified site tabs by default with browser access. Verify the result in the return tab, not on a stale page. If the video needs a connection, check its current status for the intended app and account. Never reconnect an account that is already connected. A separate window or an unverified tab needs the user and stays out of a tab recording. Use `capture: "screen"` to show the address bar or the popup window itself. The user picks what to share in Chrome. On Enarro 0.2.0 and older, use `screen` for a multi-tab recording too.
- **Send demo sign-ins in `logins`, and nothing else.** When the video signs in to a test or demo account that the user gave you or the project already holds (seed data, a test environment), send it in `logins`: one `{ site, username, password }` per site, and each site must be `site` or one of `sites`. Enarro uses it for this video only, types it on that site's sign-in, and its AI never sees the password. It needs Enarro 0.3.21 or newer; if the call returns `update-needed`, send the request again without `logins`. Never put a password anywhere else, never ask the user for a personal password or API key, and never copy one to the clipboard. For the user's own accounts, Enarro uses the password the browser already filled, or one the user saved in Enarro (**Settings -> Passwords**) with its account, unattended runs included. If a sign-in needs a password Enarro doesn't have, Enarro hands it to the user and `get_status` names the site: tell the user to save that site's password in the browser or in Enarro, or to sign in on the page now. Two-factor codes and CAPTCHAs stay with the user.
- **Say what is waiting.** Relay the blocker and next step from `get_status`. An unverified account is not necessarily missing. Do not ask the user to sign in or switch accounts just because an account check failed. From Enarro 0.3.12 the video pauses when the agent gets stuck, not for approvals, manual steps or a voluntary takeover. Giving control back resumes it. From 0.3.13, Enarro waits for a slow tab before asking for help. When a tab read still needs a retry, use the same tab and request. A change between saved AIs applies to the next model call. Setup records nothing. Keep following the same request.
- **Keep the original request.** From 0.3.14, Enarro waits up to a minute for the starting tab. If `get_status` returns `awaiting_user` with `hold.reason` set to `failed`, read `error.code` and the next step. The request is still open. For `browser-timeout`, wait for that page to load, then ask the user to choose "Plan this video" on the same card. Never send a second request.
- **Never repeat uncertain commands.** If a call times out or disconnects, call `health` and `get_status` first instead of calling `request_recording` or `stop` again.
- **Report the file.** Once saved, give the exact local file path and SHA-256 checksum.
