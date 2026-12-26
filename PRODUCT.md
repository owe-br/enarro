# Enarro

Enarro is a free, open source Chrome extension that records videos of software. It has no account, no server and nothing to sell. Everything runs in the browser with the person's own AI.

## Who it's for

People who need to show how a piece of software works. First, developers whose app waits for a review that asks for a video: Google OAuth verification, Meta App Review, TikTok and Slack Marketplace. Then founders, product managers, support and docs writers who make product demos, help videos and release notes. Enarro cannot promise that any reviewer accepts a video.

## What it does

You pick a kind of video or tell Enarro what it should show, in your own words. Its AI agent asks a short question when something is unclear, then writes a plan: the steps, in order, and the sites it will open. Edit the goal, ask for changes to a step or write one reply to revise the whole plan. While you review the plan, all steps start checked for Enarro. Uncheck a step to do it yourself. A plan can start with steps before recording, such as signing in to the app and to another site the video uses: the agent does those first, and the video starts after them. When you press Start, the agent does its part of the plan in your real browser and records the tab or screen while it works: it opens pages, clicks, types, signs in with the account you named and accepts the consent screens the plan names. Before the camera rolls, review the steps that act as you (sign in, grant access, send, publish, pay, delete). Approve them together or ask for changes. The plan stays next to the reply box. It shows which steps you chose and checks off results that the agent reports it verified or you mark done. For your steps the agent waits until you confirm you finished. The agent also hands control to you for two-factor codes, CAPTCHAs and a password you didn't add, and asks before a payment, a message or a deletion the plan doesn't name. If the agent starts the same short route a third time, Enarro blocks that action. If it tries the same route again, you get control. You can also take over at any moment. When you give control back, you can tell Enarro what you already did. It reads the page again before acting. If the agent gets stuck and asks for help during the video, Enarro pauses the recording until you give control back. The video keeps running during approval, steps you chose to do yourself and any time you take control on your own.

You get a real video file (MP4/H.264 when the browser can encode it, WebM otherwise), captions (.vtt) and a written guide (.md) built from the steps, in the video's language. When the plan includes captions, the preview and main download show those words on the video for steps with recorded times. The original video and separate .vtt file stay available under More files. You can add voice-over line by line, from your own audio files or a voice provider of your own. The narrated copy can put the captions directly on the picture for social posts, or keep them as a track that viewers can turn off. Both export on this computer.

Success for the person: a usable video of the real product, made by describing it, in minutes, without rehearsing clicks.

AI is the product. Recording without AI is the second door: record a tab or your screen yourself. People who never want AI can make that the default and never connect a provider.

## Why this one

It knows what each reviewer asks for: a template carries the platform's own rules into the plan, says what to have ready and what to check before sending. The agent works inside the person's own browser, with their own sessions, and the camera is part of the same tool. The plan comes from a conversation, so a vague idea ("show how to invite a teammate") becomes concrete steps before anything is recorded. The video keeps normal waits and failures. When the agent needs help, the log shows the pause and how long it lasted. That time stays out of the video. Other AI demo recorders exist (Clueso, Tella, Demosmith); Enarro does not claim to be first or only.

## How people use it

No analytics yet. Frequencies below are guesses.

- Make a demo or help video for their own app, from a template or from scratch: open the app, open Enarro, describe the video, answer a question, press Start, type a two-factor code if asked, download. (guess: the most common job)
- Record an app-review video: pick its template. The plan follows the platform's rules, and the video records the screen when the address bar must show. The agent signs in with the account the person names and accepts the consent screens the plan marks; the person types two-factor codes. Each template links to the platform's own page.
- Ask for a recording from an AI app (Claude Code, Cursor, Codex) through the local MCP bridge (`apps/mcp`). The bridge is off until the person turns it on. With "Let AI apps record without asking" on (the default once the bridge is on), ordinary plans can finish with no click. Setup, actions on your behalf and popups wait for your approval, in a small window that opens over your work. For the other plans, Enarro plans (or takes the AI app's own steps), records and lets the AI app save the file, with the AI the person chose. The person sees it happen (the run in the panel, a Chrome notification, Chrome's debugging bar) and can watch, take over or stop. A site Chrome has not allowed, a screen to pick, a question from the AI or a click that acts for the person on a step the AI app did not mark waits for the person, with a notification. An AI app that sends its own steps marks the ones that act for the person (`consequentialSteps`), may send `setupSteps` that Enarro does before the recording starts (Enarro 0.1.9 or newer) and a caption for each step (`captions`, Enarro 0.2.0 or newer), and asks for screen recording to show the address bar or a separate popup window. A tab recording follows the tabs the run controls. With the switch off, the request waits in Enarro's chat; the person starts it and separately allows the file to be saved.
- Record by hand, without AI, when they just want a quick capture.
- Add voice-over and captions afterwards. (guess: rarer)

## What it can and can't do

### AI

- The first AI starts from one Google key, which also reads the voice-over. The panel links to the page that creates it for free, and one field is all there is to fill.
- Every other provider is a press away, in one list in this order: **Subscription** (sign in with a Google Antigravity, ChatGPT, Claude, OpenCode Zen, Kimi Coding, Grok, Meta Muse or GitHub Copilot plan), **API key** (hosted ProviderKit presets: OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Moonshot (Kimi), Kimi Coding, Z.ai, Qwen, OpenCode Go, Together, Fireworks and Cerebras), **On this computer** (Ollama, LM Studio) and **Other** (any OpenAI-compatible endpoint). Several can stay saved, and the person picks which one new videos use.
- Plan sign-ins reuse each vendor's own coding-app sign-in, so the vendor's page names that app: Antigravity on Google's page, Codex on OpenAI's, possibly Claude Code on Claude's, Kimi Coding, Grok CLI, Muse Code and GitHub Copilot Chat on theirs. Google and Anthropic keep these sign-ins for their own apps, so they may limit or suspend an account that uses one here, and that account is the person's own. The setup says "Google may limit use outside its own apps." and "Anthropic may limit use outside its own apps."
- A sign-in is remembered on this device until the person signs out. Requests go straight from the browser to the vendor and count against the person's plan, the same limits their own use of that plan has: Google's Cloud Code Assist hosts for Antigravity, chatgpt.com for ChatGPT, api.anthropic.com for Claude, and each other vendor's own host. Every plan loads its live model list from the account, never a hardcoded one. The chat's AI picker can also show usage for ChatGPT, Claude and Kimi Coding plans: the percentage used for each window the provider returns, and when it resets if the provider supplies a time. An Antigravity sign-in on a Google account with no Cloud Code Assist project signs it up for Google's free tier (ProviderKit's flow does this); if Google refuses, the sign-in fails with "This account can't use Google Antigravity yet."
- To be accepted, a few providers need headers a browser can't set on its own requests: Claude's sign-in and local Ollama refuse a browser `Origin`, Antigravity serves each model to the client its User-Agent names, and OpenCode Zen answers only OpenCode's own User-Agent. Session header rules change exactly that, on the extension's own requests to those hosts only.
- Choose a saved AI, model and thinking effort (Automatic, Low, Medium, High, Max) in the chat footer or Settings. A change applies to the next reply. The current request finishes where it started. The new provider receives the conversation and page content. A higher setting takes more time and can use more of the plan or API budget. Google Antigravity, local servers and custom endpoints have no thinking effort choice.
- API keys stay in this browser: for the session by default, or remembered on this device when the person chooses. Requests go straight from the browser to that provider, which bills the person's account even when a run is stopped.
- When a plan needs preparation, it has two lists: before recording and in the video. Each step has a short title. Open it to read the full instructions and any caption, even while Enarro works. After Start, progress replaces the checkboxes. An arrow points to the current step. A check means the agent or you confirmed the result. The other steps keep an open circle, even if the agent moved on. To change the goal during a run, take control and stop before creating a new plan. The original video stays in the library if recording already started. A new local plan does not continue an AI app's request or undo what changed on the site. At the end, open Plan and history to see the steps and the log.
- The approved plan is the permission. After Start the agent clicks, types, opens pages, signs in and accepts the consent screens the plan names without asking. Before Start, the plan card marks the steps that act as the person with consequences. A click on a control named like pay, buy, send, post, publish, delete, remove, transfer, authorize or grant (English, Portuguese and Spanish) on a step the plan did not mark asks first, for that one action. That list is a safety net, not a guarantee. The agent never solves CAPTCHAs or two-factor checks, and never repeats an action whose result is uncertain.
- Passwords typed in Enarro's password fields are filled by the extension, each only on its own site of the plan (up to 4, one per site). A password saved for a site (Settings, Passwords, or Remember on this device before Start) stays like an AI key: for the browser session, or on this device when remembered. Every run on that site uses it when nothing was typed, runs an AI app starts on its own included. The model only sees which sites have one. AI apps never see them. An AI app can send the sign-in of a test account, which Enarro uses for that video only. The email or username is not a secret: the agent types it.
- When you review a plan that uses multiple sites and tabs, following tabs opened by a site starts checked. Start asks Chrome for navigation access together with the sites. This grants access to navigation across tabs. Enarro checks only for tabs its clicks open on plan sites. Uncheck it to handle those tabs yourself for this video. You can also remove the browser permission there. A separate window, an uncertain target or a site outside the plan still needs the person.
- Sites: the current tab's site is always allowed. The plan lists any other site the agent needs, and Chrome asks for access to those when Start is pressed. A plan belongs to its sites, not to one tab: Start works from any tab on one of them, and the run uses that tab.
- A run has 30 working minutes. The time it waits for the person doesn't count, up to 60 minutes in all.
- Instructions saved in Settings, AI go with every new plan.

### Voice

- One provider list in Settings, Voice: **Google Gemini**, **ElevenLabs**, **Deepgram** and any server that follows OpenAI's speech format (address, model, voice name and an optional key). The first Google key sets up the voice too. Google speaks with one of its Gemini speech models and 30 voice names, Kore by default. ElevenLabs lists the voices on the person's account. In Deepgram a voice is its own model, so there is no model to pick. Another server's address is https anywhere, or http on this computer only, and Chrome's site-access prompt names the host. The voice per line is chosen in the voice-over editor.
- The words of each line go straight from the browser to that provider, which bills the person's account, also when Stop is pressed. Enarro shows no price. The editor shows the characters in each line before the press and the measured seconds of the clip after it. The setup says "With a free Google key, Google may read and use what you send to improve its products." and "Deepgram may use the text you send to improve its voices."
- One press is one paid request. A reply that never arrives shows as "may still bill this line" and is never sent again. A line that contains the key is refused before anything is sent. One request runs at a time.
- The key follows the AI key rules: for the browser session by default, on this device when the person chooses, never in a model request, chat entry, log, recording or export. The person sees the provider, the model, the voice, the address and whether a key is saved. Changing a saved provider with the key field empty keeps the saved key (for another server, only at the same address). "Use my Google key from AI" copies a saved Google key once. Plan sign-ins (Antigravity, ChatGPT, Claude) do not speak: they are for planning only.
- Test the voice connection to hear one short sentence in Enarro's current language. Each test sends it to the selected provider, which may charge. In the same library tab, a matching test sample can be played again in Settings or in the editor without sending anything. It must match the connection, voice and language. Each Gemini voice has a sample bundled with Enarro, which plays when the person picks it. ElevenLabs and Deepgram voices play the provider's own sample. Enarro makes no claim about pronunciation.
- You place each line against the original recording. In the narrated copy the picture waits when the voice needs more time, including on the last frame. Later steps and their captions move together. The voice plays at its own speed; making another copy does not generate speech or repeat a browser action. The original remains available at its recorded speed.
- Enarro decodes the audio that comes back and measures its length, whoever made it. A clip can be up to 180 s and 32 MiB, and a line up to 2,000 characters. A line whose words change after its voice was made is marked out of date and blocks the export until the person fixes it.

### Capture

- Desktop Chromium. Verified in Chrome for Testing (automated) and Brave (the user's manual check).
- Tab recording shows the page only: no address bar, other tabs or separate popup windows. Screen or window recording shows browser chrome and anything else on that screen, and may show Chrome's "started debugging" bar while the agent works. Never hide capture or security indicators or ask for browser flags.
- Video only. No microphone or tab audio while recording; voice-over is added afterwards.
- Tab recording continues when the panel closes. Screen recording belongs to its own capture page; closing that page ends it.
- Chrome lets Enarro capture a tab only after a click on Enarro's button in that tab, and not after the tab moves to another site. A recording an AI app starts with nobody clicking records the tab through the agent's debugger session instead (Chrome's "started debugging" bar is up): 30 frames a second, the page only, and the tab comes to the front because Chrome paints only a visible tab. Screen and window recording always need the person's pick in Chrome's dialog. A screen or window recording opens a new window for the run with only its tabs, so the person's other tabs and the side panel stay out of the video; the steps before recording happen there too, before Chrome's dialog opens.
- Partial recordings are kept and labelled. Stop waits for the last data, so a saved file is complete. "Saved" never means "the task worked".

### Language

One language per video. The plan, the agent's messages, captions, guide and voice-over all use the language the video was started in (Enarro's language setting). There is no separate caption, narration or tool language. A plan's own captions are the one exception: they keep the language their author wrote them in, so an AI app can caption a Portuguese run in English for Meta's reviewers, and Enarro's planner writes them in the video's language unless the person asks for another. Enarro does not translate the website being recorded.

### Storage and availability

- Recordings, chats and settings live in the extension's local storage until the person deletes them. Removing the extension deletes them all. There is no upload and no share link: the person downloads the file and puts it where the reviewer or the reader needs it.
- The site (enarro.owe.com.br) has a home page and one page per reviewed kind of video, in three languages, built from the same templates the extension uses. In Portuguese, a Help link in the top bar opens the help center (help.featury.app/olhary/enarro) in a featury panel beside the link, and featury receives what the person searches for or comments on there. The help pages exist only in Portuguese.
- Free, under the MIT license. No plans, prices or paid features.
- People install it from the Chrome Web Store, which has had the version without an account since 2026-12-26 (0.4.1). Each version is also a zip on the GitHub releases page.

## Voice and brand

The name is Enarro (from "narrar", to narrate); the domain is enarro.owe.com.br. Talk like a helpful teammate: short sentences, plain verbs, the real numbers and names. A child should follow what a button does; a junior developer should follow the first example without looking anything up.

Describe what happens, at the moment it matters ("Messages and page text go to OpenAI to plan and drive this video."). Never add reassurances about things nobody asked about ("we never upload", "we don't keep your key"): they plant a worry. No hype, no exclamation marks, no em dashes, sentence case everywhere.

English, Brazilian Portuguese and Spanish ship together, each written natively. pt-BR uses the written imperative ("grave", "escolha", "comece").

## Proof on hand

- A real 19-second sample recording with its exact exports: `apps/site/assets/sample/`. A real model drove it on a made-up app served from this repository, and `source.json` says how it was made.
- Controlled browser proofs with fake services: `docs/recording-proof.md`. A real Gemini key made one short voice test in the packaged build. No ElevenLabs or Deepgram voice has been made with a real key.
- No customers, testimonials, logos, usage numbers or review approvals exist. Never invent them.

## Principles

1. Talk first, record once. The conversation settles the plan before the camera starts. A consequential action is never replayed for a cleaner take.
2. The person stays in charge: the plan they approve, with its sites and the steps that act as them marked, is the permission, and they can take over or stop at any moment.
3. Keep it true. A plan, a logged action, the footage and the agent's report are different things; none of them alone proves the task worked.
4. AI first, never AI only. Recording by hand always works and can be the default.
5. Reuse before building: ProviderKit for models, TabRunner's browser modules, the @gusnips packages.

## Accessibility

WCAG 2.2 AA. Keyboard access with visible focus, 44 px targets, labels on every field, 4.5:1 text contrast in both themes, forced colors, zoom and long translations. Status never relies on color alone. Live status announces changes without reading a timer every second. Reduced motion keeps every state and result readable.
