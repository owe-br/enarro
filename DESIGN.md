# Enarro: design

`PRODUCT.md` says what is true. This file is the shared look and behavior. Each app's `DESIGN.md` covers its own screens and, for the site, the landing brief.

## The world

A small film crew that lives in your browser. You brief it in a chat, it hands you a plan like a shot list, it rolls the camera while it works, and you get the take. The palette is the camera itself: a graphite body, neutral paper and white cards, with soft butter, sky, stone and rose tints for the parts of the conversation. The red recording dot is the only loud color, like the light on a camera that is rolling.

Chat-and-plan over a form-and-dashboard because the product's main act is a conversation that turns into a video. It is not a developer console, a gray SaaS dashboard, a neon AI toy or a video editor.

The signature is the viewfinder: the logo's four corner brackets and the red dot. Brackets frame the live take and empty places where a video will go. The red dot means recording, always with the word "Recording". Nothing else uses the red.

## Surfaces

- **Extension panel** (operate, narrow 320 to 600 px): the chat is home. Header icon buttons for New chat, Recordings and Settings. A run takes over the thread with a status bar for Stop and Take over. Hash routes: `#chat`, `#recordings`, `#recording/<slug>`, `#settings/<section>`.
- **Extension full page** (`library.html`, operate): the same app at full width for recordings, the voice-over editor and settings. New recordings still start from the panel, which is bound to a tab.
- **Capture page** (operate, one job): screen or window sharing for a run or a manual recording. It must stay open while recording.
- **Site** (persuade, then experience): the landing, one page per reviewed kind of video, legal pages (read mode) and 404.

Light and dark both ship and follow the system before first paint. Dark is the same room with the lights down: graphite layers and a near-white main button, not a separate theme. Its layers climb in even steps: ground, band (the wells, chips and tracks inside a card), surface (cards), hover, pressed, each at least 5 L* above the one before (pressed: 4). A tint or a status ground sits one step above the card it is on, and a card gets a 1 px `soft-line` edge, because a black shadow does not show on a dark ground. A quiet button sits one step above a card on `surface`; on a tint, a status ground or the start panel it would blend in, so there it is `surface` with the `line` edge.

## Tokens

`packages/ui/src/tokens.css` holds every color, type size, space, radius, shadow and motion value. `packages/ui/src/base.css` loads the font and sets native-control defaults. Apps import them and never declare their own palette. `scripts/check-contrast.ts` checks both themes; run it after any color change.

Roles:

- `ground` neutral paper page, `band` stone section or rail, `surface` white card, `surface-hover`, `surface-pressed`.
- `ink` text, `muted` secondary text, `line` control borders (3:1), `soft-line` decorative dividers.
- `primary` graphite filled action (near-white in dark) and its `primary-ink`. `quiet` stone filled secondary action and `quiet-ink`.
- `record`, `record-fill`, `record-ink`: only the recording state and Stop.
- `success`, `warning`, `error`, `info`, each with a `-ground`. Always with words or an icon.
- `tint-butter`, `tint-sky`, `tint-stone`, `tint-rose`: soft backgrounds for chat parts and site bands. Ink and muted text pass on all four. In dark, a big site area (a job band, the film's frame) takes 30% of its tint over the ground (`--area-*` in the site's CSS), so a whole section stays one step above the page instead of a slab of khaki, slate or brown.
- `dot-graphite`, `dot-blue`, `dot-gold`, `dot-rose` with `dot-ink`: the round feature icons.
- `media-matte`, `media-ink`: behind and over video.

## Type, shape and depth

Schibsted Grotesk, one variable family (400 to 900), bundled under `packages/ui/assets/fonts/` with its OFL license. No remote fonts. Headings 700 with -0.025em tracking. Display type gets lighter as it grows: the site's hero and section headings run 30 to 40 px at weight 520 and -0.03em, under the 700 of card titles. Body and controls 16/24, secondary 14/20, small 13/18 (labels and hints in dense panels, `--text-small`), meta 12/18. A card's document title is 22/28 (`--text-card-title`). Numbers that change use `tabular-nums`. System monospace only for code, keys and URLs people copy.

Radius ladder: 8 px small controls and chips inside cards, 12 px buttons and fields, 18 px cards and chat bubbles, 28 px big panels and site bands, pill for tags and the composer's chips. Inner radius equals outer minus padding.

Depth: flat rows with `soft-line` dividers for lists people scan. Cards that float (chat bubbles, plan and result cards, menus, the composer) use `--shadow-rest` and no border. Menus and dialogs use `--shadow-layer`. Never a border and a shadow together. In dark, both shadows begin with the 1 px edge (`--card-edge`, a `soft-line` ring), so a card is still one thing, and no component writes its own dark border (the exception: the screens drawn inside the site's film keep a `line` ring on their sign-in card and file rows). The plan and its start panel have a `soft-line` edge and no shadow, because a shadow does not show on the dark surfaces.

Buttons: `primary` for the one main action on a screen, `quiet` for the rest, text buttons for low-stakes links, `record-fill` only for Start recording and Stop. 44 px tall minimum. Icon-only buttons are 44 px round with an `aria-label` and a tooltip.

## Icons

One set: Lucide outlines (ISC license), path data in `packages/ui/src/icons.ts`, drawn at 1.75 px stroke with round caps. React apps render them through a small local `Icon` component; the site inlines the same paths. Round feature icons are a 40 to 56 px `dot-*` circle with a `dot-ink` glyph. No emoji as icons.

## Components

Share CSS and icon data, not a React framework. Extension parts live in `apps/extension/src/ui/`, the site is HTML, SVG and CSS. Native inputs, `<details>`, `<dialog>` and `<video>` come before any dependency.

The conversation pieces have one look everywhere, including the site's illustrations:

- **Message**: the person's messages sit right in a `tint-stone` bubble; the agent's sit left on `surface` with the mark as its avatar.
- **Plan card**: two blocks. The plan is a title and numbered steps (a real sequence). While it waits, the start panel under it holds the source choice, the sites, the tab it will use and one Start recording button beside Change the plan. A newer plan replaces older ones, which collapse to one line.
- **Approval card**: the exact action and site in words, Allow as the main button, Take over beside it.
- **Result card**: the video thumbnail inside viewfinder brackets, duration and size, Play, Download and Open.

## States

- **Loading**: keep the layout and show the shape; delay any spinner by 300 ms and keep it at least 400 ms once shown. The agent's "thinking" is three soft dots in its bubble, with a Stop button.
- **Empty**: viewfinder brackets around the next step's words and its button. A new chat shows "What should the video show?" with the video templates.
- **Recording**: solid red dot, "Recording" and elapsed time in tabular figures. The dot never pulses.
- **Takeover**: show “Paused” and hold the video timer when the agent gets stuck. Give control back resumes recording. For an approval, a manual step or Take over, keep the recording indicator on.
- **Saved**: the result card. "Saved" means the file is complete, not that the task worked.
- **Interrupted**: open brackets, the reason, and the partial video when one exists.
- **Error**: what failed, why and what to do, beside the thing that failed, with Retry when a retry can work. Typed text always survives.

Reduced motion: every state rests in its final frame; nothing travels or scales.

## Motion

Things arrive like cards being dealt: a new message or card rises 8 px and fades in over `--duration-arrive` with `--ease-settle`; a plan's steps follow 40 ms apart. Presses scale to 0.97 in 120 ms. Menus and drawers use the layer timing. The recording dot, Stop, approval text and a playing video never move. Only `transform` and `opacity` animate.

## Rules

- The chat rule: the panel opens on the chat. Manual recording is one tap away, never the home, unless the person chose "Record without AI" as their default in Settings.
- The no-reassurance rule: never write what Enarro does not do. Say what happens, where it matters, once.
- The one-language rule: a video's language is saved when its plan starts. No caption or narration language setting.
- The red rule: red means the camera: Start recording, the live dot and Stop. Errors use `error`, not `record`.
- The four-sources rule: plan, logged action, footage and the agent's report stay separate; no green check claims the task worked.
- The true-example rule: site and store examples show what the product can do, labelled as examples. No invented customers, numbers or logos.
- English, pt-BR and Spanish land together, each written natively.
