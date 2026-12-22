import {
  ANTIGRAVITY_USER_AGENT,
  antigravityUserAgent,
  OPENCODE_CLI_USER_AGENT,
} from "@providerkit/core";
import { presetBaseUrl, PROVIDER_IDS, PROVIDERS } from "../../shared/providers.ts";
import { SIGN_IN_HOSTS } from "../../shared/sign-in.ts";

/**
 * Header rules for the extension's own requests to the AI the person connected.
 *
 * Chrome stamps every worker fetch with `Origin: chrome-extension://<id>` and ignores a
 * User-Agent set on fetch. Four shipped connections need otherwise:
 * - Subscription tokens refuse a browser Origin (Anthropic's per-organization CORS gate answers a
 *   plan token with 401). Without Origin and Referer the call looks like the vendor's own CLI,
 *   for every shipped provider and sign-in host, never a custom endpoint the person typed.
 * - Ollama: its default allowed origins have no extension scheme, so it refuses the call.
 * - Google Antigravity: Cloud Code Assist serves each model to the client it expects, and tells
 *   them apart by User-Agent.
 * - OpenCode Zen: its free tier and Console sign-in only answer OpenCode's own CLI User-Agent.
 *
 * Every rule matches only requests this extension makes (its own id as initiator, no tab) to
 * these hosts. A custom endpoint, a website and the person's own tabs keep their headers.
 *
 * ponytail: ported from TabRunner's providers/origin.ts (MIT), narrowed to the hosts Enarro ships
 * and to `initiatorDomains`, because a website's service worker has no tab either. One User-Agent
 * rule for the whole worker is enough while an installation runs one agent at a time.
 */

/** `chrome.tabs.TAB_ID_NONE`: a request that belongs to no tab, as the worker's own do. */
const TAB_ID_NONE = -1;
const ORIGIN_RULE_ID = 1;
const OLLAMA_RULE_ID = 2;
const ANTIGRAVITY_RULE_ID = 3;
const ZEN_RULE_ID = 4;
const ZEN_CONSOLE_RULE_ID = 5;

function hostedPatternHost(pattern: string): string | undefined {
  try {
    const host = new URL(pattern.replace("*.", "")).hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return undefined;
    return host;
  } catch {
    return undefined;
  }
}

/** Every shipped provider and sign-in host, never a local server or a custom endpoint. */
function shippedHosts(): string[] {
  const patterns = Object.values(SIGN_IN_HOSTS).flatMap(({ auth, models }) => [...auth, ...models]);
  for (const id of PROVIDER_IDS) {
    if (id === "custom" || PROVIDERS[id].local) continue;
    const base = presetBaseUrl(id);
    if (base) patterns.push(base);
  }
  return [
    ...new Set(patterns.map(hostedPatternHost).filter((host): host is string => Boolean(host))),
  ].sort();
}

/** The model and sign-in hosts of every shipped provider and plan. */
export const ORIGIN_FREE_HOSTS = shippedHosts();
/** Ollama's default address, by both names. LM Studio's port and other local servers don't match. */
export const OLLAMA_ADDRESS = String.raw`^http://(localhost|127\.0\.0\.1):11434/`;
/** Where Antigravity's models run: the daily host first, then the production one. */
export const ANTIGRAVITY_HOSTS = [
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
];

type Rule = chrome.declarativeNetRequest.Rule;
type Match = Pick<
  chrome.declarativeNetRequest.RuleCondition,
  "requestDomains" | "regexFilter" | "urlFilter"
>;

function ownRequests(match: Match): chrome.declarativeNetRequest.RuleCondition {
  return {
    ...match,
    resourceTypes: [chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST],
    // Session rules only: dynamic and static rules can't name tabs.
    tabIds: [TAB_ID_NONE],
    initiatorDomains: [chrome.runtime.id],
  };
}

function withoutOrigin(id: number, match: Match): Rule {
  const remove = chrome.declarativeNetRequest.HeaderOperation.REMOVE;
  return {
    id,
    priority: 1,
    action: {
      type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
      requestHeaders: [
        { header: "origin", operation: remove },
        { header: "referer", operation: remove },
      ],
    },
    condition: ownRequests(match),
  };
}

function userAgentRule(id: number, userAgent: string, match: Match): Rule {
  return {
    id,
    priority: 1,
    action: {
      type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
      requestHeaders: [
        {
          header: "user-agent",
          operation: chrome.declarativeNetRequest.HeaderOperation.SET,
          value: userAgent,
        },
      ],
    },
    condition: ownRequests(match),
  };
}

/** The User-Agent Cloud Code Assist expects for `model`. Every model gets the Hub User-Agent. */
function antigravityRule(userAgent: string): Rule {
  return userAgentRule(ANTIGRAVITY_RULE_ID, userAgent, { requestDomains: ANTIGRAVITY_HOSTS });
}

/** OpenCode Zen answers OpenCode's own CLI only, on its inference paths and Console sign-in. */
function zenRule(): Rule {
  return userAgentRule(ZEN_RULE_ID, OPENCODE_CLI_USER_AGENT, {
    urlFilter: "||opencode.ai/inference/",
  });
}
function zenConsoleRule(): Rule {
  return userAgentRule(ZEN_CONSOLE_RULE_ID, OPENCODE_CLI_USER_AGENT, {
    urlFilter: "||opencode.ai/console/auth/",
  });
}

/** Install once per worker start. Session rules outlive a worker restart; this replaces them. */
export async function installProviderRules(): Promise<void> {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [
      ORIGIN_RULE_ID,
      OLLAMA_RULE_ID,
      ANTIGRAVITY_RULE_ID,
      ZEN_RULE_ID,
      ZEN_CONSOLE_RULE_ID,
    ],
    addRules: [
      withoutOrigin(ORIGIN_RULE_ID, { requestDomains: ORIGIN_FREE_HOSTS }),
      withoutOrigin(OLLAMA_RULE_ID, { regexFilter: OLLAMA_ADDRESS }),
      // Sign-in finds the person's project with the Hub User-Agent.
      antigravityRule(antigravityUserAgent("")),
      // Zen's free tier and Console sign-in see the OpenCode CLI.
      zenRule(),
      zenConsoleRule(),
    ],
  });
}

async function applyAntigravityUserAgent(userAgent: string): Promise<void> {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ANTIGRAVITY_RULE_ID],
      addRules: [antigravityRule(userAgent)],
    });
  } catch {
    // Google answers with what it serves that client; a refused model reads as a model error.
  }
}

/**
 * Send the User-Agent Antigravity expects for `model` on the next calls: a run sets it before each
 * turn, a sign-in sets the Hub User-Agent. If Chrome refuses the update, the call goes out with the last one.
 */
export async function stampAntigravityUserAgent(model: string): Promise<void> {
  await applyAntigravityUserAgent(antigravityUserAgent(model));
}

/**
 * Send the Hub User-Agent before querying `v1internal:fetchAvailableModels`, so Cloud Code Assist
 * returns the full live model catalog.
 */
export async function stampAntigravityModelsUserAgent(): Promise<void> {
  await applyAntigravityUserAgent(ANTIGRAVITY_USER_AGENT);
}
