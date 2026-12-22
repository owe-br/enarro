import { ANTIGRAVITY_USER_AGENT, OPENCODE_CLI_USER_AGENT } from "@providerkit/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { presetBaseUrl, PROVIDER_IDS, PROVIDERS } from "../../shared/providers.ts";
import { SIGN_IN_HOSTS } from "../../shared/sign-in.ts";
import {
  ANTIGRAVITY_HOSTS,
  installProviderRules,
  OLLAMA_ADDRESS,
  ORIGIN_FREE_HOSTS,
  stampAntigravityModelsUserAgent,
  stampAntigravityUserAgent,
} from "./provider-rules.ts";

// Ported from TabRunner's providers/__tests__/origin.test.ts (MIT): the rules themselves, and
// their boundaries. A custom endpoint and the person's own browsing keep their headers, so a rule
// can never hide who Enarro is from a host it was not going to call, or weaken a site's CSRF check.

type Rule = chrome.declarativeNetRequest.Rule;
const EXTENSION_ID = "eaacffipoingejpojffdiifkkgffbaib";
const updateSessionRules = vi.fn((_options: chrome.declarativeNetRequest.UpdateRuleOptions) =>
  Promise.resolve(),
);

beforeEach(() => {
  updateSessionRules.mockReset();
  updateSessionRules.mockResolvedValue(undefined);
  vi.stubGlobal("chrome", {
    runtime: { id: EXTENSION_ID },
    declarativeNetRequest: {
      updateSessionRules,
      ResourceType: { XMLHTTPREQUEST: "xmlhttprequest" },
      RuleActionType: { MODIFY_HEADERS: "modifyHeaders" },
      HeaderOperation: { REMOVE: "remove", SET: "set" },
    },
  });
});

const added = (call = 0): Rule[] => updateSessionRules.mock.calls[call]?.[0]?.addRules ?? [];
const userAgentOf = (rule: Rule | undefined) =>
  rule?.action.requestHeaders?.find((header) => header.header === "user-agent")?.value;
const strips = (rule: Rule) =>
  rule.action.requestHeaders?.every((header) => header.operation === "remove") === true;

/** The hostnames the shipped sign-ins reach, from the same table Chrome's prompt uses. */
const hostOf = (pattern: string) =>
  new URL(
    `https://${pattern
      .replace(/^https:\/\//, "")
      .replace(/^\*\./, "")
      .replace(/\/.*$/, "")}/`,
  ).hostname;
const shippedHostnames = [
  ...Object.values(SIGN_IN_HOSTS).flatMap(({ auth, models }) => [...auth, ...models].map(hostOf)),
  ...PROVIDER_IDS.filter((id) => id !== "custom" && !PROVIDERS[id].local)
    .map((id) => presetBaseUrl(id))
    .filter((url): url is string => url !== null)
    .map((url) => new URL(url).hostname),
];

describe("installProviderRules", () => {
  it("removes Origin and Referer from every shipped host and from local Ollama", async () => {
    await installProviderRules();
    const stripping = added().filter(strips);
    expect(stripping.map((rule) => rule.action.requestHeaders)).toEqual([
      [
        { header: "origin", operation: "remove" },
        { header: "referer", operation: "remove" },
      ],
      [
        { header: "origin", operation: "remove" },
        { header: "referer", operation: "remove" },
      ],
    ]);
    expect(stripping[0]?.condition.requestDomains).toEqual(ORIGIN_FREE_HOSTS);
    expect(stripping[0]?.condition.requestDomains).toContain("api.anthropic.com");
    expect(stripping[1]?.condition.regexFilter).toBe(OLLAMA_ADDRESS);
  });

  it("touches only the extension's own calls, never a tab's or a website worker's", async () => {
    await installProviderRules();
    for (const rule of added()) {
      // A worker request belongs to no tab; a page's never can. A website's service worker has no
      // tab either, so the initiator must be this extension.
      expect(rule.condition.tabIds).toEqual([-1]);
      expect(rule.condition.initiatorDomains).toEqual([EXTENSION_ID]);
      expect(rule.condition.resourceTypes).toEqual(["xmlhttprequest"]);
    }
  });

  it("names only shipped provider and sign-in hosts, never a custom endpoint, a wildcard or a website", async () => {
    await installProviderRules();
    const domains = added().flatMap((rule) => rule.condition.requestDomains ?? []);
    expect(domains.length).toBeGreaterThan(0);
    for (const domain of domains) {
      expect(domain).toMatch(/^[a-z0-9.-]+\.[a-z]+$/);
      expect(shippedHostnames).toContain(domain);
    }
    expect(ORIGIN_FREE_HOSTS.every((host) => shippedHostnames.includes(host))).toBe(true);
    expect(ORIGIN_FREE_HOSTS).not.toContain("localhost");
    expect(ORIGIN_FREE_HOSTS).not.toContain("example.com");
  });

  it("matches Ollama's default address and nothing else on this computer", () => {
    const ollama = new RegExp(OLLAMA_ADDRESS);
    for (const url of [
      "http://localhost:11434/v1/chat/completions",
      "http://127.0.0.1:11434/api/tags",
    ])
      expect(ollama.test(url), url).toBe(true);
    for (const url of [
      // LM Studio and any other local server keep their headers.
      "http://localhost:1234/v1/chat/completions",
      "http://localhost:114340/v1",
      "http://localhost.example.com:11434/v1",
      "https://localhost:11434/v1",
      "https://site.example/?next=http://localhost:11434/",
    ])
      expect(ollama.test(url), url).toBe(false);
  });

  it("starts Antigravity on its Hub User-Agent, which sign-in sends", async () => {
    await installProviderRules();
    const rule = added().find((item) => userAgentOf(item));
    expect(userAgentOf(rule)).toBe(ANTIGRAVITY_USER_AGENT);
    expect(rule?.condition.requestDomains).toEqual(ANTIGRAVITY_HOSTS);
    expect(
      SIGN_IN_HOSTS.antigravity.models.map((host) => new URL(host.replace("/*", "/")).hostname),
    ).toEqual(ANTIGRAVITY_HOSTS);
  });

  it("sends OpenCode's CLI User-Agent to Zen inference and Console sign-in only", async () => {
    await installProviderRules();
    const zen = added().filter((item) => item.condition.urlFilter !== undefined);
    expect(zen.map((rule) => rule.condition.urlFilter)).toEqual([
      "||opencode.ai/inference/",
      "||opencode.ai/console/auth/",
    ]);
    for (const rule of zen) expect(userAgentOf(rule)).toBe(OPENCODE_CLI_USER_AGENT);
  });

  it("replaces its own rules on every worker start instead of adding more", async () => {
    await installProviderRules();
    await installProviderRules();
    const ids = added().map((rule) => rule.id);
    expect(updateSessionRules.mock.calls[1]?.[0]).toMatchObject({ removeRuleIds: ids });
  });
});

describe("Antigravity User-Agent", () => {
  it("stamps the Hub User-Agent for every model and for models listing", async () => {
    await stampAntigravityUserAgent("gemini-4-argon-high");
    await stampAntigravityUserAgent("gemini-3.8-flash-medium");
    await stampAntigravityModelsUserAgent();
    expect(userAgentOf(added(0)[0])).toBe(ANTIGRAVITY_USER_AGENT);
    expect(userAgentOf(added(1)[0])).toBe(ANTIGRAVITY_USER_AGENT);
    expect(userAgentOf(added(2)[0])).toBe(ANTIGRAVITY_USER_AGENT);
    // It replaces its own rule rather than piling up a second one.
    expect(updateSessionRules.mock.calls[1]?.[0]?.removeRuleIds).toEqual([added(1)[0]?.id]);
  });

  it("lets the call go out when Chrome refuses the rule", async () => {
    updateSessionRules.mockRejectedValueOnce(new Error("rule limit"));
    await expect(stampAntigravityUserAgent("gemini-4-argon")).resolves.toBeUndefined();
  });
});
