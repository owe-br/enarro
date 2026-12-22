import { z } from "zod";
import { SIGN_IN_PROVIDER_IDS, type SignInProviderId } from "./providers.ts";

/**
 * The hosts each sign-in reaches: the sign-in servers, which also renew the token, and where its
 * models run. Chrome asks for all of them on the Sign in click. Antigravity runs on Google's daily
 * host and falls back to the production one; its sign-in finds the person's project there too.
 * Copilot serves each plan from its own host under githubcopilot.com.
 */
export const SIGN_IN_HOSTS: Record<
  SignInProviderId,
  { auth: readonly string[]; models: readonly string[] }
> = {
  antigravity: {
    auth: ["https://oauth2.googleapis.com/*"],
    models: [
      "https://daily-cloudcode-pa.googleapis.com/*",
      "https://cloudcode-pa.googleapis.com/*",
    ],
  },
  opencode: { auth: ["https://opencode.ai/*"], models: ["https://opencode.ai/*"] },
  chatgpt: { auth: ["https://auth.openai.com/*"], models: ["https://chatgpt.com/*"] },
  claude: { auth: ["https://api.anthropic.com/*"], models: ["https://api.anthropic.com/*"] },
  "kimi-plan": { auth: ["https://auth.kimi.ai/*"], models: ["https://api.kimi.ai/*"] },
  "xai-plan": { auth: ["https://auth.x.ai/*"], models: ["https://cli-chat-proxy.grok.com/*"] },
  meta: { auth: ["https://auth.meta.com/*"], models: ["https://api.meta.ai/*"] },
  "github-copilot": {
    auth: ["https://github.com/*", "https://api.github.com/*"],
    models: ["https://*.githubcopilot.com/*"],
  },
};

/** Every host one sign-in needs, for Chrome's prompt. */
export function signInPermissions(provider: SignInProviderId): string[] {
  const { auth, models } = SIGN_IN_HOSTS[provider];
  return [...new Set([...auth, ...models])];
}

const SignInProviderSchema = z.enum(SIGN_IN_PROVIDER_IDS);
const SignInFailureSchema = z.enum([
  "denied",
  "expired",
  "interrupted",
  "network",
  "rate-limited",
  "busy",
  // The account has no plan the sign-in can use (Antigravity found no project).
  "setup",
  "failed",
]);
export type SignInFailure = z.infer<typeof SignInFailureSchema>;

/** What the UI shows of a sign-in. The page it waits on, never a code or a token. */
export const SignInStateSchema = z.discriminatedUnion("state", [
  // A cancelled reconnect also returns to idle and may still have the old account signed in.
  z.object({ state: z.literal("idle"), connected: SignInProviderSchema.optional() }).strict(),
  z
    .object({
      state: z.literal("waiting"),
      provider: SignInProviderSchema,
      url: z.url({ protocol: /^https$/ }),
      // Device-code sign-ins show this code on the vendor's approval page.
      userCode: z.string().max(64).optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("failed"),
      provider: SignInProviderSchema,
      reason: SignInFailureSchema,
    })
    .strict(),
]);
export type SignInState = z.infer<typeof SignInStateSchema>;

export const SignInModelSchema = z
  .object({ id: z.string().min(1).max(160), name: z.string().max(160).optional() })
  .strict();
export type SignInModel = z.infer<typeof SignInModelSchema>;

export const UsageProviderSchema = z.enum(["chatgpt", "claude", "kimi-plan"]);
export type UsageProvider = z.infer<typeof UsageProviderSchema>;

const UsageWindowSchema = z
  .object({
    period: z.enum(["fiveHour", "weekly", "primary", "secondary"]),
    usedPercent: z.number().min(0).max(100),
    resetsAt: z.number().int().positive().max(8.64e15).optional(),
  })
  .strict();

export const PlanUsageSchema = z.array(UsageWindowSchema).min(1).max(2);
export type PlanUsage = z.infer<typeof PlanUsageSchema>;

export const ProviderRequestSchema = z.discriminatedUnion("type", [
  z.object({ target: z.literal("provider"), type: z.literal("status") }).strict(),
  z
    .object({
      target: z.literal("provider"),
      type: z.literal("sign-in"),
      provider: SignInProviderSchema,
    })
    .strict(),
  z.object({ target: z.literal("provider"), type: z.literal("show-sign-in") }).strict(),
  z.object({ target: z.literal("provider"), type: z.literal("cancel-sign-in") }).strict(),
  z
    .object({
      target: z.literal("provider"),
      type: z.literal("models"),
      provider: SignInProviderSchema,
    })
    .strict(),
  z
    .object({
      target: z.literal("provider"),
      type: z.literal("usage"),
      provider: UsageProviderSchema,
      refresh: z.boolean(),
    })
    .strict(),
  z
    .object({
      target: z.literal("provider"),
      type: z.literal("choose-model"),
      provider: SignInProviderSchema,
      model: z.string().trim().min(1).max(160),
    })
    .strict(),
]);
export type ProviderRequest = z.infer<typeof ProviderRequestSchema>;
