import { z } from "zod";
import type { Language } from "./preferences.ts";
import en from "./templates/en.json" with { type: "json" };
import es from "./templates/es.json" with { type: "json" };
import ptBR from "./templates/pt-BR.json" with { type: "json" };

/**
 * Ready-made kinds of video. One list feeds the chat's cards, the MCP tool and the site. The
 * reviewers' rules come from the page in `source`, read again whenever they change here.
 */
export const VIDEO_TEMPLATE_IDS = [
  "google-oauth",
  "meta-app-review",
  "tiktok-app-review",
  "slack-marketplace",
  "tour",
  "how-to",
  "release",
  "bug",
] as const;
export const VideoTemplateIdSchema = z.enum(VIDEO_TEMPLATE_IDS);
export type VideoTemplateId = z.infer<typeof VideoTemplateIdSchema>;

interface VideoTemplate {
  /** Who asks for it: a platform's review team, or anyone who watches. */
  kind: "review" | "general";
  icon:
    | "lock"
    | "users"
    | "film"
    | "messageCircle"
    | "compass"
    | "listChecks"
    | "play"
    | "circleAlert";
  /** The reviewer's own page. */
  source?: string;
  /** "display" when the video needs the address bar, which a tab recording leaves out. */
  capture?: "display";
  /** What the planner must follow, in English. The person never reads it. */
  rules: string;
}

export const VIDEO_TEMPLATES: Record<VideoTemplateId, VideoTemplate> = {
  "google-oauth": {
    kind: "review",
    icon: "lock",
    source:
      "https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification",
    capture: "display",
    rules: `This video goes to Google's OAuth verification team. They check that the consent screen matches the submission and that the app uses every scope it asks for.
- Ask which scopes the app requests, unless the user already named them. If the project has more than one OAuth client or more than one way to connect, each one needs its own scenes.
- Start in the user's app, before the Google connection exists. Click the app's own button that connects or signs in with Google.
- On Google's consent screen, first switch the language at the bottom left to English when it shows another one. Stay there long enough to read the app name and every requested scope. The address bar must be visible with the OAuth client ID in it. Then allow.
- After that, plan at least one step per scope: the feature in the app that needs it, used for real, and its result. When a scope writes data, also show the result in the Google product.
- Write the captions in English. Each scope's caption names the scope and says what the app does with it.`,
  },
  "meta-app-review": {
    kind: "review",
    icon: "users",
    source: "https://developers.facebook.com/docs/app-review/submission-guide/screen-recordings",
    rules: `This video goes to Meta's App Review. The reviewer repeats these steps, one permission at a time.
- Ask which permission or feature this video is for, unless the user already named it. Plan one permission per video.
- Start signed out of the app. Put signing out in setup when needed. Then show the whole login, from the app's login button to the end.
- Show the person granting the permission: the Facebook or Instagram dialog, the choice of page or account, and the final button.
- Then use the feature that needs the permission, and show what the app does with the data. When the app publishes or changes something, also show the result on Facebook or Instagram.
- Use the app in English when it has an English version. Write the captions in English and say what each button does when its label is not in English.
- Click visible controls instead of using the keyboard. No narration: the reviewers do not listen to audio.`,
  },
  "tiktok-app-review": {
    kind: "review",
    icon: "film",
    source: "https://developers.tiktok.com/doc/app-review-guidelines",
    capture: "display",
    rules: `This video goes to TikTok's app review. It must show the complete flow of the integration, in the real website where it will be used.
- Ask which products and scopes the app requests, unless the user already named them. Every one of them must be clearly used in the video.
- Start on the app's own website with its address visible. The domain must be the one given in the submission.
- Show connecting the TikTok account, with the whole consent screen, then each product and scope in use and its result.
- An app that was never approved must be shown with TikTok's sandbox. Say so in the plan when the user has not mentioned it.
- Write the captions in English. Each one names the product or scope on screen.
- Keep the video short: the file limit is 50 MB.`,
  },
  "slack-marketplace": {
    kind: "review",
    icon: "messageCircle",
    source: "https://docs.slack.dev/slack-marketplace/slack-marketplace-review-guide/",
    rules: `This video goes to the Slack Marketplace review team. They want a complete demo, not a polished one.
- For a new app, show in this order: installing it with the full OAuth flow, the setup, every feature working from start to end, and uninstalling it.
- For an update, show only the new features and scopes. Ask which case this is, unless the user already said it.
- Use Slack in the browser at app.slack.com, in a workspace with made-up data.
- Never show a code editor or a terminal. No intro, no outro and nothing that is still in development.
- Write the captions in English. Say what each scope is used for when its feature is on screen.`,
  },
  tour: {
    kind: "general",
    icon: "compass",
    rules: `This is a product tour for someone who just signed up.
- Aim for about one minute and 4 to 7 steps, one area of the app per step.
- Start on the first screen a new person sees. Show what each area is for, with real content on screen instead of empty pages.
- End on the thing the person should do first.`,
  },
  "how-to": {
    kind: "general",
    icon: "listChecks",
    rules: `This is a how-to video for a help page. It teaches one task.
- Ask which task, unless the user already named it. Leave everything else out.
- Start where the person would be before the task, and show every click in order, without shortcuts.
- End by showing that the task worked.
- Captions say what to do, as instructions to the viewer.`,
  },
  release: {
    kind: "general",
    icon: "play",
    rules: `This is a short demo of something new, for release notes or a post.
- Ask which feature is new, unless the user already named it.
- Aim for about 30 seconds and 3 to 5 steps. Show the result early, then how to get there.
- Put signing in and any preparation in setup, off camera.
- Captions say what the viewer can do now that they could not do before.`,
  },
  bug: {
    kind: "general",
    icon: "circleAlert",
    rules: `This video shows a bug to the people who will fix it.
- Ask what goes wrong and how to make it happen, unless the user already said it.
- Start from a clean state and show every step that leads to the problem. Do not hide waits, errors or failed clicks.
- When the problem shows, stay on it long enough to read the message.
- The bug is the expected result: reaching it completes the plan. Do not work around it.
- Captions say what was expected and what happened instead.`,
  },
};

export interface VideoTemplateText {
  name: string;
  /** One line on the card: what the video is for. */
  summary: string;
  /** The words that start the request. The person completes them. */
  starter: string;
  /** What to have ready before asking for the video. */
  before: string[];
  /** What to check, and what to do with the file, once it is recorded. */
  after: string[];
}

const TEXT: Record<Language, Record<VideoTemplateId, VideoTemplateText>> = {
  en,
  "pt-BR": ptBR,
  es,
};

export function videoTemplateText(id: VideoTemplateId, language: Language): VideoTemplateText {
  return TEXT[language][id];
}
