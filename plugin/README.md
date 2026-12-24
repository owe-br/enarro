# Enarro plugin

Lets Claude Code, Codex, Cursor and other MCP clients ask the Enarro Chrome extension to record real product demos, tutorials and app-review videos, then save the recordings locally.

## What you need

1. The Enarro Chrome extension, with your AI set up in it. See [enarro.owe.com.br](https://enarro.owe.com.br).
2. **Enable the bridge** turned on in Enarro under **Settings -> MCP**. It stays off until you turn it on. Right below it, **Let AI apps record without asking** (on by default) lets an ordinary plan record and save with no click; turn it off to start each one yourself in Enarro's chat.
3. [bun](https://bun.sh). The plugin starts the shared local bridge with `bunx enarro-mcp`.

## Install

```bash
claude plugin install enarro --marketplace owe-br/plugins
```

The plugin starts the bridge and adds the skill that tells Claude when to ask Enarro for a video.

## Or register only the MCP server

This gives Claude the same tools without the skill:

```bash
claude mcp add --scope user enarro -- bunx enarro-mcp@latest
```

Use one or the other, not both, or Claude lists the same tools twice. To remove the manual setup:

```bash
claude mcp remove --scope user enarro
```

Call `health` first. It says whether Enarro is connected, which AI is ready and what to fix if something is missing.

## Where your data goes

The bridge runs locally on `127.0.0.1` and shares one process across your MCP clients.

- `request_recording` sends only the goal, the site, optional instructions and optional steps to Enarro. With **Let AI apps record without asking** on, Enarro plans and records on the sites Chrome lets it open, and the person sees it (a notification, the run in Enarro's panel, Chrome's debugging bar) and can take over or stop. On Enarro 0.3.4 and newer, setup steps, actions on the person's behalf and pop-ups wait for plan approval. With the switch off, each request waits in Enarro.
- Planning and browser actions run inside Enarro using the AI provider the person selected there. Your API keys and saved passwords never cross the MCP bridge. An AI app can send the sign-in of a test account, for that video only.
- `save_recording` writes only this session's completed video into the private mode-700 local recordings folder (mode 600 per file). With the switch off, the person allows each video in Enarro first.

See the [privacy policy](https://enarro.owe.com.br/privacy) and [terms of use](https://enarro.owe.com.br/terms).
