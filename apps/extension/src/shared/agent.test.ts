import { describe, expect, it } from "vitest";
import { ActionSchema, OriginSchema, PlanSchema, RunDraftSchema } from "@enarro/shared";
import {
  ConnectionSchema,
  connectionOrigin,
  connectionSecrets,
  KeyConnectionSchema,
  ProviderSchema,
} from "./agent.ts";
import {
  KEY_PROVIDER_IDS,
  PROVIDER_IDS,
  PROVIDERS,
  needsKey,
  providerKind,
  SIGN_IN_PROVIDER_IDS,
} from "./providers.ts";
import { signInPermissions } from "./sign-in.ts";

function connects(connection: Record<string, unknown>): boolean {
  return ConnectionSchema.safeParse({ model: "test-model", apiKey: "", ...connection }).success;
}

const signIn = {
  provider: "chatgpt",
  model: "gpt-6-sol",
  credential: { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 1 },
};

describe("agent trust boundaries", () => {
  it("normalizes approved sites while rejecting credentials and non-web schemes", () => {
    expect(OriginSchema.parse("https://EXAMPLE.com/path?token=private")).toBe(
      "https://example.com",
    );
    expect(OriginSchema.parse("http://localhost:43127/start")).toBe("http://localhost:43127");
    for (const value of [
      "file:///etc/passwd",
      "chrome://settings",
      "https://user:password@example.com",
      "not a URL",
    ])
      expect(OriginSchema.safeParse(value).success).toBe(false);
  });
  it("accepts OpenCode Go connections and maps its origin", () => {
    expect(ProviderSchema.parse("opencode-go")).toBe("opencode-go");
    expect(connectionOrigin({ provider: "opencode-go" })).toBe("https://opencode.ai");
    expect(
      ConnectionSchema.parse({
        provider: "opencode-go",
        model: "muse-spark-1.3-contributor",
        apiKey: "go-key",
      }),
    ).toEqual({
      provider: "opencode-go",
      model: "muse-spark-1.3-contributor",
      apiKey: "go-key",
    });
  });
  it("requires a key for hosted presets and lets local servers and custom endpoints omit it", () => {
    for (const provider of KEY_PROVIDER_IDS) {
      const baseUrl = provider === "custom" ? { baseUrl: "https://llm.example.com/v1" } : {};
      expect(connects({ provider, apiKey: "key", ...baseUrl }), provider).toBe(true);
      expect(connects({ provider, apiKey: " ", ...baseUrl }), provider).toBe(!needsKey(provider));
    }
    expect(KEY_PROVIDER_IDS.filter((provider) => !needsKey(provider))).toEqual([
      "ollama",
      "lmstudio",
      "custom",
    ]);
    expect(connects({ provider: "unknown", apiKey: "key" })).toBe(false);
  });
  it("connects plans only by signing in, never with a key", () => {
    expect(PROVIDER_IDS.filter((provider) => providerKind({ provider }) === "sign-in")).toEqual([
      "antigravity",
      "opencode",
      "chatgpt",
      "claude",
      "kimi-plan",
      "xai-plan",
      "meta",
      "github-copilot",
    ]);
    for (const provider of SIGN_IN_PROVIDER_IDS) {
      expect(KEY_PROVIDER_IDS).not.toContain(provider);
      expect(connects({ provider, apiKey: "key" }), provider).toBe(false);
      // The host each turn checks is one Chrome granted on Sign in. Copilot serves each plan
      // from its own subdomain, so its permission is the wildcard the pattern covers.
      expect(
        signInPermissions(provider).some((pattern) => {
          const match = /^https:\/\/([^/]+)\/\*$/.exec(pattern);
          const host = new URL(connectionOrigin({ provider })).hostname;
          const domain = match?.[1] ?? "";
          return domain === host || (domain.startsWith("*.") && host.endsWith(domain.slice(1)));
        }),
        provider,
      ).toBe(true);
    }
    expect(ConnectionSchema.safeParse(signIn).success).toBe(true);
    expect(ConnectionSchema.safeParse({ ...signIn, credential: null }).success).toBe(true);
    expect(KeyConnectionSchema.safeParse({ ...signIn, apiKey: "key" }).success).toBe(false);
    // Only the fields Enarro keeps: anything else a sign-in returns is refused.
    expect(
      ConnectionSchema.safeParse({
        ...signIn,
        credential: { ...signIn.credential, idToken: "other" },
      }).success,
    ).toBe(false);
    expect(connectionOrigin({ provider: "chatgpt" })).toBe("https://chatgpt.com");
    expect(connectionOrigin({ provider: "claude" })).toBe("https://api.anthropic.com");
  });
  it("lists every token or key a connection holds as a secret", () => {
    expect(connectionSecrets(ConnectionSchema.parse(signIn))).toEqual(["access-1", "refresh-1"]);
    expect(connectionSecrets(ConnectionSchema.parse({ ...signIn, credential: null }))).toEqual([]);
    expect(
      connectionSecrets(ConnectionSchema.parse({ provider: "openai", model: "m", apiKey: "k" })),
    ).toEqual(["k"]);
    expect(
      connectionSecrets(ConnectionSchema.parse({ provider: "ollama", model: "m", apiKey: "" })),
    ).toEqual([]);
  });
  it("gives each hosted preset a key page and ships no static model list", () => {
    for (const provider of KEY_PROVIDER_IDS) {
      const { keyUrl } = PROVIDERS[provider];
      if (needsKey(provider)) {
        expect(keyUrl && new URL(keyUrl).protocol, provider).toBe("https:");
        expect(connects({ provider, apiKey: "key", model: "live-model" }), provider).toBe(true);
      } else {
        expect(keyUrl, provider).toBeUndefined();
      }
    }
  });
  it("takes an address only for local servers and custom endpoints", () => {
    expect(connects({ provider: "custom" })).toBe(false);
    expect(connects({ provider: "custom", baseUrl: " " })).toBe(false);
    expect(connects({ provider: "ollama", baseUrl: "http://localhost:11500/v1" })).toBe(true);
    expect(connects({ provider: "lmstudio", baseUrl: "http://[::1]:1234/v1" })).toBe(true);
    for (const provider of KEY_PROVIDER_IDS.filter(needsKey))
      expect(
        connects({ provider, apiKey: "key", baseUrl: "https://elsewhere.example/v1" }),
        provider,
      ).toBe(false);
  });
  it.each([
    "http://llm.example.com/v1",
    "http://localhost.example.com/v1",
    "http://127.0.0.2:1234/v1",
    "http://0.0.0.0:11434/v1",
    "ftp://localhost/v1",
    "https://user:password@llm.example.com/v1",
    "https://user@llm.example.com/v1",
    "https://llm.example.com/v1?key=private",
    "https://llm.example.com/v1?",
    "https://llm.example.com/v1#fragment",
    "https://llm.example.com/v1#",
    "llm.example.com/v1",
  ])("rejects the custom endpoint %s", (baseUrl) => {
    expect(connects({ provider: "custom", baseUrl })).toBe(false);
  });
  it.each([
    "https://llm.example.com/v1",
    "http://localhost:8080/v1",
    "http://127.0.0.1:8080",
    "http://[::1]:8080/v1",
  ])("accepts the custom endpoint %s", (baseUrl) => {
    expect(connects({ provider: "custom", baseUrl })).toBe(true);
  });
  it("names the one origin that receives the key", () => {
    expect(
      connectionOrigin({ provider: "custom", baseUrl: "https://llm.example.com:8443/v1/" }),
    ).toBe("https://llm.example.com:8443");
    expect(connectionOrigin({ provider: "ollama", baseUrl: "http://127.0.0.1:11500/v1" })).toBe(
      "http://127.0.0.1:11500",
    );
    expect(connectionOrigin({ provider: "ollama" })).toBe("http://localhost:11434");
    expect(connectionOrigin({ provider: "lmstudio" })).toBe("http://127.0.0.1:1234");
    expect(connectionOrigin({ provider: "anthropic" })).toBe("https://api.anthropic.com");
    expect(connectionOrigin({ provider: "groq" })).toBe("https://api.groq.com");
    expect(() => connectionOrigin({ provider: "custom" })).toThrow("agent-provider-required");
  });
  it("rejects unknown operations, partial actions and fields outside the approved contract", () => {
    expect(ActionSchema.safeParse({ kind: "evaluate", script: "alert(1)" }).success).toBe(false);
    expect(
      ActionSchema.safeParse({ kind: "click", ref: crypto.randomUUID(), script: "alert(1)" })
        .success,
    ).toBe(false);
    expect(ActionSchema.safeParse({ kind: "fill", ref: crypto.randomUUID() }).success).toBe(false);
    expect(PlanSchema.safeParse({ steps: [] }).success).toBe(false);
    expect(
      RunDraftSchema.safeParse({
        goal: "test",
        instructions: "",
        language: "en",
        allowedOrigins: [],
      }).success,
    ).toBe(false);
    expect(
      ConnectionSchema.safeParse({
        provider: "openai",
        model: "selected-model",
        apiKey: "key",
        baseUrl: "https://elsewhere.example",
      }).success,
    ).toBe(false);
  });
});
