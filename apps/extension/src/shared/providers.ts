import { PROVIDER_PRESETS, type Effort, type ProviderPresetId } from "@providerkit/core";

// Plan sign-ins (Google Antigravity, OpenCode Zen, ChatGPT, Claude, Kimi Coding, Grok, Meta
// Muse, GitHub Copilot), keyed presets that answer an extension's direct request, local servers
// and any OpenAI-compatible endpoint. Google and Anthropic keep their sign-ins for their own apps,
// and the setup says they may limit other use (PRODUCT.md).
export const PROVIDER_IDS = [
  "antigravity",
  "opencode",
  "chatgpt",
  "claude",
  "kimi-plan",
  "xai-plan",
  "meta",
  "github-copilot",
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "groq",
  "kimi",
  "deepseek",
  "mistral",
  "xai",
  "moonshot",
  "zai",
  "qwen",
  "opencode-go",
  "together",
  "fireworks",
  "cerebras",
  "ollama",
  "lmstudio",
  "custom",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
/** Providers that connect by signing in to the person's own plan instead of a key. */
export const SIGN_IN_PROVIDER_IDS = [
  "antigravity",
  "opencode",
  "chatgpt",
  "claude",
  "kimi-plan",
  "xai-plan",
  "meta",
  "github-copilot",
] as const satisfies readonly ProviderId[];
export type SignInProviderId = (typeof SIGN_IN_PROVIDER_IDS)[number];
export type KeyProviderId = Exclude<ProviderId, SignInProviderId>;
export const KEY_PROVIDER_IDS = PROVIDER_IDS.filter(
  (id): id is KeyProviderId => providerKind({ provider: id }) === "key",
);

export function isSignInProvider(id: ProviderId): id is SignInProviderId {
  return SIGN_IN_PROVIDER_IDS.some((item) => item === id);
}

/** How a provider connects. A signed-in provider fails with "Sign in again", not "Update key". */
export function providerKind(connection: { provider: ProviderId }): "sign-in" | "key" {
  return isSignInProvider(connection.provider) ? "sign-in" : "key";
}

/** Meta Muse has no @providerkit/core preset yet: TabRunner's Responses endpoint. */
export const META_BASE_URL = "https://api.meta.ai/v1";

interface ProviderInfo {
  name: string;
  /** Where people create a key. Absent for local servers and custom endpoints. */
  keyUrl?: string;
  /** Runs on this computer; a key is optional. */
  local?: true;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  // The plan's own name, so people recognize what they pay for.
  antigravity: { name: "Google Antigravity" },
  opencode: { name: "OpenCode Zen" },
  chatgpt: { name: "ChatGPT" },
  claude: { name: "Claude" },
  "kimi-plan": { name: "Kimi Coding" },
  "xai-plan": { name: "Grok" },
  meta: { name: "Meta Muse" },
  "github-copilot": { name: "GitHub Copilot" },
  openai: { name: "OpenAI", keyUrl: "https://platform.openai.com/api-keys" },
  anthropic: { name: "Anthropic", keyUrl: "https://console.anthropic.com/settings/keys" },
  google: { name: "Google Gemini", keyUrl: "https://aistudio.google.com/apikey" },
  openrouter: { name: "OpenRouter", keyUrl: "https://openrouter.ai/settings/keys" },
  groq: { name: "Groq", keyUrl: "https://console.groq.com/keys" },
  kimi: { name: "Kimi Coding", keyUrl: "https://platform.moonshot.ai/console/api-keys" },
  deepseek: { name: "DeepSeek", keyUrl: "https://platform.deepseek.com/api_keys" },
  mistral: { name: "Mistral", keyUrl: "https://console.mistral.ai/api-keys" },
  xai: { name: "xAI", keyUrl: "https://console.x.ai" },
  moonshot: { name: "Moonshot Kimi", keyUrl: "https://platform.moonshot.ai/console/api-keys" },
  zai: { name: "Z.ai", keyUrl: "https://z.ai/manage-apikey/apikey-list" },
  qwen: { name: "Qwen", keyUrl: "https://bailian.console.aliyun.com/" },
  "opencode-go": { name: "OpenCode Go", keyUrl: "https://opencode.ai/auth" },
  together: { name: "Together AI", keyUrl: "https://api.together.ai/settings/api-keys" },
  fireworks: { name: "Fireworks", keyUrl: "https://app.fireworks.ai/settings/users/api-keys" },
  cerebras: { name: "Cerebras", keyUrl: "https://cloud.cerebras.ai" },
  ollama: { name: "Ollama", local: true },
  lmstudio: { name: "LM Studio", local: true },
  custom: { name: "OpenAI-compatible" },
};

/** The @providerkit/core preset each provider speaks, with the package's own ids. */
const PRESET_OF = {
  antigravity: "antigravity",
  opencode: "opencode-zen",
  chatgpt: "chatgpt",
  claude: "claude",
  "kimi-plan": "kimi-plan",
  "xai-plan": "grok",
  "github-copilot": "github-copilot",
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  openrouter: "openrouter",
  groq: "groq",
  kimi: "kimi",
  deepseek: "deepseek",
  mistral: "mistral",
  xai: "xai",
  moonshot: "moonshot",
  zai: "zai",
  qwen: "qwen",
  "opencode-go": "opencode-go",
  together: "together",
  fireworks: "fireworks",
  cerebras: "cerebras",
  ollama: "ollama",
  lmstudio: "lmstudio",
  custom: "openai",
} as const satisfies Record<Exclude<ProviderId, "meta">, ProviderPresetId>;

export function providerPreset(id: Exclude<ProviderId, "meta">): ProviderPresetId {
  return PRESET_OF[id];
}

/**
 * Whether the provider's models look at a screenshot. Local servers, custom endpoints and hosts
 * that serve many text-only models get none, so a run never fails on an image.
 * ponytail: decided per provider, not per model. Upgrade: ProviderKit's resolveModelCapabilities.
 */
export function seesImages(id: ProviderId): boolean {
  return [
    "antigravity",
    "opencode",
    "chatgpt",
    "claude",
    "kimi-plan",
    "xai-plan",
    "meta",
    "github-copilot",
    "openai",
    "anthropic",
    "google",
    "kimi",
    "qwen",
  ].includes(id);
}

/** How long the model thinks before each step. Left unset, the provider's own default applies. */
export const EFFORT_LEVELS = ["low", "medium", "high", "max"] as const satisfies readonly Effort[];

/**
 * Whether a provider's requests carry an effort level. Local servers and custom endpoints don't:
 * most of their models don't think in levels. Antigravity's backend takes none (ProviderKit
 * never sends it there), so a picker for it would change nothing.
 */
export function takesEffort(id: ProviderId): boolean {
  return id !== "antigravity" && id !== "custom" && PROVIDERS[id].local !== true;
}

/** A key is required unless the endpoint is local or custom. */
export function needsKey(id: KeyProviderId): boolean {
  return !PROVIDERS[id].local && id !== "custom";
}

/** Local servers and custom endpoints may change the address; hosted presets may not. */
export function editableAddress(id: KeyProviderId): boolean {
  return id === "custom" || PROVIDERS[id].local === true;
}

export function presetBaseUrl(id: ProviderId): string | null {
  if (id === "custom") return null;
  if (id === "meta") return META_BASE_URL;
  return PROVIDER_PRESETS[providerPreset(id)].baseUrl;
}

/** HTTPS anywhere, or HTTP on this computer. No credentials in the address. */
export function validEndpoint(raw: string): boolean {
  try {
    const url = new URL(raw);
    // URL reports a bare "?" or "#" as empty, so check the raw text too.
    if (url.username || url.password || /[?#]/.test(raw)) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The Google model a first key starts with: the newest numbered Flash in the live list, because a
 * free key can use Flash and not Pro.
 */
export function googleStartModel(ids: readonly string[]): string | undefined {
  const version = (id: string) => Number(/^gemini-(\d+(?:\.\d+)?)-flash$/.exec(id)?.[1] ?? 0);
  const newest = ids.toSorted((a, b) => version(b) - version(a))[0];
  if (newest !== undefined && version(newest) > 0) return newest;
  return ids.find((id) => id === "gemini-flash-latest") ?? ids[0];
}
