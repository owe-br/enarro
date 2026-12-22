import { z } from "zod";
import type { Credential } from "../../shared/agent.ts";
import { PlanUsageSchema, type PlanUsage, type UsageProvider } from "../../shared/sign-in.ts";

// These are the same subscription endpoints TabRunner uses. Their wire formats aren't public
// contracts, so read each window separately and never guess a percentage or window length.
const URLS: Record<UsageProvider, string> = {
  claude: "https://api.anthropic.com/api/oauth/usage",
  chatgpt: "https://chatgpt.com/backend-api/wham/usage",
  "kimi-plan": "https://api.kimi.ai/coding/v1/usages",
};
const ClaudeUsage = z.object({
  five_hour: z.unknown().optional(),
  seven_day: z.unknown().optional(),
});
const ClaudeWindow = z.object({
  utilization: z.number().min(0).max(100),
  resets_at: z.unknown().optional(),
});
const ChatGptUsage = z.object({
  rate_limit: z.object({
    primary_window: z.unknown().optional(),
    secondary_window: z.unknown().optional(),
  }),
});
const ChatGptWindow = z.object({
  used_percent: z.number().min(0).max(100),
  reset_at: z.number().optional().catch(undefined),
  resets_at: z.number().optional().catch(undefined),
  limit_window_seconds: z.unknown().optional(),
});
/** Kimi serializes quota numbers as strings and names the reset `resetTime`. */
const KimiNumber = z
  .union([z.number(), z.string()])
  .transform((value) => (typeof value === "string" ? Number(value.trim()) : value))
  .pipe(z.number());
const KimiWindow = z.object({
  limit: KimiNumber.optional(),
  used: KimiNumber.optional(),
  remaining: KimiNumber.optional(),
  resetTime: z.union([z.string(), z.number()]).optional(),
  reset_at: z.union([z.string(), z.number()]).optional(),
});
const KimiUsage = z.object({
  limits: z.unknown().optional(),
  usage: z.unknown().optional(),
});
const KimiLimits = z.array(z.object({ detail: z.unknown().optional() }));

function resetTime(ms: number): { resetsAt?: number } {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? { resetsAt: ms } : {};
}

function parseUsage(provider: UsageProvider, body: unknown): PlanUsage {
  const windows: PlanUsage = [];
  if (provider === "claude") {
    const usage = ClaudeUsage.safeParse(body).data;
    for (const [period, raw] of [
      ["fiveHour", usage?.five_hour],
      ["weekly", usage?.seven_day],
    ] as const) {
      const window = ClaudeWindow.safeParse(raw).data;
      if (window)
        windows.push({
          period,
          usedPercent: window.utilization,
          ...resetTime(typeof window.resets_at === "string" ? Date.parse(window.resets_at) : NaN),
        });
    }
  } else if (provider === "chatgpt") {
    const usage = ChatGptUsage.safeParse(body).data?.rate_limit;
    for (const [slot, raw] of [
      ["primary", usage?.primary_window],
      ["secondary", usage?.secondary_window],
    ] as const) {
      const window = ChatGptWindow.safeParse(raw).data;
      if (!window) continue;
      const seconds = window.limit_window_seconds;
      const period = seconds === 18_000 ? "fiveHour" : seconds === 604_800 ? "weekly" : slot;
      windows.push({
        period,
        usedPercent: window.used_percent,
        ...resetTime((window.reset_at ?? window.resets_at ?? NaN) * 1_000),
      });
    }
  } else {
    const parsed = KimiUsage.safeParse(body);
    const windowsFor = (raw: unknown, period: "fiveHour" | "weekly") => {
      const window = KimiWindow.safeParse(raw).data;
      if (window?.limit === undefined || window.limit <= 0) return;
      const used =
        window.used ?? (window.remaining !== undefined ? window.limit - window.remaining : NaN);
      if (!Number.isFinite(used)) return;
      const reset = window.resetTime ?? window.reset_at;
      const at = typeof reset === "string" ? Date.parse(reset) : (reset ?? NaN) * 1_000;
      windows.push({
        period,
        usedPercent: Math.max(0, Math.min(100, Math.round((used / window.limit) * 100))),
        ...resetTime(at),
      });
    };
    if (parsed.success) {
      const limits = KimiLimits.safeParse(parsed.data.limits).data;
      windowsFor(limits?.[0]?.detail, "fiveHour");
      windowsFor(parsed.data.usage, "weekly");
    }
  }
  const usage = PlanUsageSchema.safeParse(windows);
  if (!usage.success) throw new Error("provider-usage-unavailable");
  return usage.data;
}

export async function fetchPlanUsage(
  provider: UsageProvider,
  credential: Credential,
): Promise<PlanUsage> {
  const headers = new Headers({
    Authorization: `Bearer ${credential.accessToken}`,
    Accept: "application/json",
  });
  if (provider === "claude") headers.set("anthropic-beta", "oauth-2025-04-20");
  else if (credential.chatgptAccountId)
    headers.set("ChatGPT-Account-Id", credential.chatgptAccountId);
  const reply = await fetch(URLS[provider], {
    headers,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  }).catch(() => {
    throw new Error("provider-network");
  });
  if (reply.status === 401) throw new Error("provider-signed-out");
  if (reply.status === 429) throw new Error("provider-usage-limited");
  if (!reply.ok) throw new Error("provider-usage-unavailable");
  const body: unknown = await reply.json().catch(() => undefined);
  return parseUsage(provider, body);
}
