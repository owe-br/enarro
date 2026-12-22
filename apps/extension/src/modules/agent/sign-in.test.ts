import { ANTIGRAVITY_USER_AGENT, isTransportFailure } from "@providerkit/core";
import { SignInError } from "@providerkit/core/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageSnapshot } from "@enarro/shared";
import { connectionSecrets, ProviderSettingsSchema, type Connection } from "../../shared/agent.ts";
import { ProviderRequestSchema } from "../../shared/sign-in.ts";
import { scrubPage } from "./budget.ts";
import { aiSettings, connectionSettings, getConnection } from "./connection.ts";
import { captureRedirect, createProviderService, onSignInTokens, signInToken } from "./sign-in.ts";

const chatgptToken = signInToken("chatgpt");

// ChatGPT's own slot. Each plan keeps its sign-in in its own.
const KEY = "enarro-provider:chatgpt";
const ANTIGRAVITY = "enarro-provider:antigravity";
const CLAUDE = "enarro-provider:claude";
const TAB_ID = 42;
const PANEL_TAB = 9;
type Updated = (id: number, info: { url?: string }) => void;
type Removed = (id: number) => void;

const fetchMock = vi.fn<typeof fetch>();

/** chrome with two storage areas that copy in and out, and tabs that keep their listeners. */
function fakeChrome() {
  const areas: Record<"session" | "local", Record<string, unknown>> = { session: {}, local: {} };
  const area = (store: Record<string, unknown>) => ({
    get: (key: string) =>
      Promise.resolve(key in store ? { [key]: structuredClone(store[key]) } : {}),
    set: (patch: Record<string, unknown>) => {
      Object.assign(store, structuredClone(patch));
      return Promise.resolve();
    },
    remove: (key: string) => {
      Reflect.deleteProperty(store, key);
      return Promise.resolve();
    },
    setAccessLevel: () => Promise.resolve(),
  });
  const updated = new Set<Updated>();
  const removed = new Set<Removed>();
  const tabs = {
    create: vi.fn((props: { url: string }) =>
      Promise.resolve({ id: TAB_ID, windowId: 7, ...props }),
    ),
    get: vi.fn((id: number) => Promise.resolve({ id, windowId: 7 })),
    update: vi.fn(() => Promise.resolve({})),
    // Chrome rejects a dead id. A close the flow should not have made shows up here.
    remove: vi.fn(() => Promise.reject(new Error(`No tab with id: ${TAB_ID}.`))),
    onUpdated: {
      addListener: (listener: Updated) => updated.add(listener),
      removeListener: (listener: Updated) => updated.delete(listener),
    },
    onRemoved: {
      addListener: (listener: Removed) => removed.add(listener),
      removeListener: (listener: Removed) => removed.delete(listener),
    },
  };
  const permissions = { contains: vi.fn(() => Promise.resolve(true)) };
  const runtime = {
    id: "enarro-test-id",
    getManifest: () => ({ version: "1.2.3" }),
    getPlatformInfo: vi.fn(() => Promise.resolve({})),
  };
  const declarativeNetRequest = {
    updateSessionRules: vi.fn((_options: chrome.declarativeNetRequest.UpdateRuleOptions) =>
      Promise.resolve(),
    ),
    ResourceType: { XMLHTTPREQUEST: "xmlhttprequest" },
    RuleActionType: { MODIFY_HEADERS: "modifyHeaders" },
    HeaderOperation: { REMOVE: "remove", SET: "set" },
  };
  vi.stubGlobal("chrome", {
    storage: { session: area(areas.session), local: area(areas.local) },
    tabs,
    permissions,
    runtime,
    declarativeNetRequest,
  });
  return {
    areas,
    tabs,
    permissions,
    runtime,
    declarativeNetRequest,
    navigate: (url: string) => {
      for (const listener of [...updated]) listener(TAB_ID, { url });
    },
    close: () => {
      for (const listener of [...removed]) listener(TAB_ID);
    },
  };
}

/** Let tabs.create resolve: until then the flow has no tab id. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return `${part({ alg: "none" })}.${part(claims)}.signature`;
}

function tokenReply(access: string, refresh: string, idToken?: string): Response {
  return Response.json({
    access_token: access,
    refresh_token: refresh,
    expires_in: 3600,
    ...(idToken ? { id_token: idToken } : {}),
  });
}

function listed(...slugs: string[]): Response {
  return Response.json({ models: slugs.map((slug) => ({ slug, visibility: "list" })) });
}

const FRESH = {
  accessToken: "at-1",
  refreshToken: "rt-1",
  expiresAt: Date.now() + 3_600_000,
  chatgptAccountId: "account-1",
};
const EXPIRED = { ...FRESH, expiresAt: Date.now() - 1 };
const signedIn = (credential: typeof FRESH | null): Connection => ({
  provider: "chatgpt",
  model: "gpt-6-sol",
  credential,
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("plan usage", () => {
  const service = () =>
    createProviderService({
      runActive: () => Promise.resolve(false),
      notify: () => undefined,
    });

  it("reads only known ChatGPT usage fields, caches by sign-in, and refreshes on demand", async () => {
    const { areas, permissions } = fakeChrome();
    areas.local[KEY] = signedIn(FRESH);
    const send = service().handle;
    const message = ProviderRequestSchema.parse({
      target: "provider",
      type: "usage",
      provider: "chatgpt",
      refresh: false,
    });
    const reply = (usedPercent: number) =>
      Response.json({
        rate_limit: {
          primary_window: {
            used_percent: usedPercent,
            limit_window_seconds: 604_800,
            resets_at: 1_900_000_000,
          },
          secondary_window: { used_percent: "unknown" },
        },
        access_token: FRESH.accessToken,
        account_id: FRESH.chatgptAccountId,
      });
    fetchMock
      .mockResolvedValueOnce(reply(31.5))
      .mockResolvedValueOnce(reply(40))
      .mockResolvedValueOnce(
        Response.json({
          rate_limit: { secondary_window: { used_percent: 0, reset_at: "unknown" } },
        }),
      );
    const weekly = { period: "weekly", resetsAt: 1_900_000_000_000 };
    await expect(send(message)).resolves.toEqual([{ ...weekly, usedPercent: 31.5 }]);
    await expect(send(message)).resolves.toEqual([{ ...weekly, usedPercent: 31.5 }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer at-1");
    expect(headers.get("ChatGPT-Account-Id")).toBe("account-1");
    await expect(
      send({ target: "provider", type: "usage", provider: "chatgpt", refresh: true }),
    ).resolves.toEqual([{ ...weekly, usedPercent: 40 }]);
    areas.local[KEY] = signedIn({ ...FRESH, accessToken: "another-sign-in" });
    await expect(send(message)).resolves.toEqual([{ period: "secondary", usedPercent: 0 }]);
    permissions.contains.mockResolvedValueOnce(false);
    await expect(send(message)).rejects.toThrow("provider-permission");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("uses Claude's subscription endpoint, keeps valid windows and never fills in missing usage", async () => {
    const { areas } = fakeChrome();
    areas.local[CLAUDE] = { provider: "claude", model: "sonnet", credential: FRESH };
    const send = service().handle;
    const message = {
      target: "provider",
      type: "usage",
      provider: "claude",
      refresh: true,
    } as const;
    const reset = "2030-01-15T15:30:00Z";
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          five_hour: { utilization: 86, resets_at: reset },
          seven_day: { utilization: 19 },
        }),
      )
      .mockResolvedValueOnce(Response.json({ five_hour: null, seven_day: { utilization: 101 } }))
      .mockResolvedValueOnce(new Response("private vendor failure", { status: 429 }))
      .mockResolvedValueOnce(new Response("private vendor failure", { status: 401 }));
    await expect(send(message)).resolves.toEqual([
      { period: "fiveHour", usedPercent: 86, resetsAt: Date.parse(reset) },
      { period: "weekly", usedPercent: 19 },
    ]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe("oauth-2025-04-20");
    await expect(send(message)).rejects.toThrow("provider-usage-unavailable");
    await expect(send(message)).rejects.toThrow("provider-usage-limited");
    await expect(send(message)).rejects.toThrow("provider-signed-out");
    expect(ProviderRequestSchema.safeParse({ ...message, provider: "antigravity" }).success).toBe(
      false,
    );
  });
});

describe("captureRedirect (ported from TabRunner)", () => {
  async function start(over: { state?: string } = { state: "st" }) {
    const chrome = fakeChrome();
    const pending = captureRedirect({
      authorizeUrl: "https://vendor.example/authorize",
      redirectUri: "http://localhost:1455/callback",
      ...over,
      signal: new AbortController().signal,
    });
    await settle();
    return { ...chrome, pending };
  }

  it("cancels when the person closes the approval tab, without closing it again", async () => {
    const { close, tabs, pending } = await start();
    close();
    await expect(pending).rejects.toThrow(SignInError);
    await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
    expect(tabs.remove).not.toHaveBeenCalled();
  });

  it("closes the approval tab once the code is captured", async () => {
    const { navigate, tabs, pending } = await start();
    navigate("http://localhost:1455/callback?state=st&code=abc");
    await expect(pending).resolves.toBe("abc");
    // A rejecting remove (the tab died first) must not break a finished sign-in.
    expect(tabs.remove).toHaveBeenCalledWith(TAB_ID);
  });

  it("refuses a callback carrying the wrong state", async () => {
    const { navigate, pending } = await start();
    navigate("http://localhost:1455/callback?state=other&code=abc");
    await expect(pending).rejects.toMatchObject({ reason: "denied" });
  });

  it("takes a stateless callback when no state was issued", async () => {
    const { navigate, pending } = await start({});
    navigate("http://localhost:1455/callback?code=abc");
    await expect(pending).resolves.toBe("abc");
  });

  it("takes the code only from the exact callback origin", async () => {
    const { navigate, pending } = await start();
    navigate("http://localhost:14550/callback?state=st&code=other-port");
    navigate("http://localhost:1455/callback?state=st&code=abc");
    await expect(pending).resolves.toBe("abc");
  });

  it("opens the approval tab beside the panel's tab, in its window", async () => {
    const { tabs, navigate } = fakeChrome();
    const opened = vi.fn();
    const pending = captureRedirect({
      authorizeUrl: "https://vendor.example/authorize",
      redirectUri: "http://localhost:1455/callback",
      signal: new AbortController().signal,
      openerTabId: PANEL_TAB,
      opened,
    });
    await settle();
    expect(tabs.create).toHaveBeenCalledWith({
      url: "https://vendor.example/authorize",
      openerTabId: PANEL_TAB,
      windowId: 7,
    });
    expect(opened).toHaveBeenCalledWith(TAB_ID);
    navigate("http://localhost:1455/callback?code=abc");
    await expect(pending).resolves.toBe("abc");
  });
});

describe("ChatGPT token source (ported from TabRunner's credential seam)", () => {
  it("reads the stored credential on every call, never a cached copy", async () => {
    const { areas } = fakeChrome();
    areas.local[KEY] = signedIn(FRESH);
    expect((await chatgptToken.getToken()).accessToken).toBe("at-1");
    areas.local[KEY] = signedIn({ ...FRESH, accessToken: "at-2", refreshToken: "rt-2" });
    expect((await chatgptToken.getToken()).accessToken).toBe("at-2");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["session", "local"] as const)(
    "renews an expired token and saves it back to %s storage",
    async (from) => {
      const { areas } = fakeChrome();
      areas[from][KEY] = signedIn(EXPIRED);
      const handedOut = vi.fn();
      onSignInTokens(handedOut);
      fetchMock.mockResolvedValueOnce(tokenReply("at-new", "rt-new"));
      expect((await chatgptToken.getToken()).accessToken).toBe("at-new");
      // A run listening here hides the renewed tokens before their first use.
      expect(handedOut).toHaveBeenCalledWith(["at-new", "rt-new"]);
      const [url] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe("https://auth.openai.com/oauth/token");
      expect(areas[from][KEY]).toMatchObject({
        credential: {
          accessToken: "at-new",
          refreshToken: "rt-new",
          chatgptAccountId: "account-1",
        },
      });
      expect(areas[from === "local" ? "session" : "local"][KEY]).toBeUndefined();
    },
  );

  it("renews a sign-in that is not in use in its own slot, and leaves the AI in use alone", async () => {
    const { areas } = fakeChrome();
    const openai = { provider: "openai", model: "gpt-test", apiKey: "fake-key" };
    areas.session["enarro-provider:openai"] = openai;
    areas.local["enarro-active-provider"] = "openai";
    areas.local[KEY] = signedIn(EXPIRED);
    const handedOut = vi.fn();
    onSignInTokens(handedOut);
    fetchMock.mockResolvedValueOnce(tokenReply("at-new", "rt-new"));
    expect((await chatgptToken.getToken()).accessToken).toBe("at-new");
    // Saved in its own slot, and still hidden by a run that is listening.
    expect(areas.local[KEY]).toMatchObject({ credential: { accessToken: "at-new" } });
    expect(handedOut).toHaveBeenCalledWith(["at-new", "rt-new"]);
    expect(areas.session["enarro-provider:openai"]).toEqual(openai);
    expect(await getConnection()).toEqual(openai);
  });

  it("keeps a sign-in saved while a renewal was out, instead of the renewed token", async () => {
    const { areas } = fakeChrome();
    areas.local[KEY] = signedIn(EXPIRED);
    const newer = signedIn({ ...FRESH, accessToken: "at-other", refreshToken: "rt-other" });
    fetchMock.mockImplementationOnce(() => {
      // The person signs in again before OpenAI answers the renewal of rt-1.
      areas.local[KEY] = newer;
      return Promise.resolve(tokenReply("at-new", "rt-new"));
    });
    await chatgptToken.getToken();
    expect(areas.local[KEY]).toEqual(newer);
  });

  it("ends a sign-in OpenAI refused to renew and shows it as signed out", async () => {
    const { areas } = fakeChrome();
    areas.local[KEY] = signedIn(EXPIRED);
    fetchMock.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(chatgptToken.getToken()).rejects.toMatchObject({
      code: "refresh_dead",
      kind: "auth",
    });
    expect(areas.local[KEY]).toMatchObject({ provider: "chatgpt", credential: null });
    expect(await connectionSettings("chatgpt")).toMatchObject({
      provider: "chatgpt",
      signedIn: false,
    });
  });

  it("keeps the credential when the renewal never reached OpenAI", async () => {
    const { areas } = fakeChrome();
    areas.local[KEY] = signedIn(EXPIRED);
    fetchMock.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "ECONNRESET" }));
    const failure: unknown = await chatgptToken.getToken().catch((error: unknown) => error);
    expect(isTransportFailure(failure)).toBe(true);
    expect(areas.local[KEY]).toMatchObject({ credential: { refreshToken: "rt-1" } });
  });

  it("keeps the credential and asks for a new sign-in when Chrome no longer allows OpenAI", async () => {
    const { areas, permissions } = fakeChrome();
    areas.local[KEY] = signedIn(EXPIRED);
    permissions.contains.mockResolvedValue(false);
    await expect(chatgptToken.getToken()).rejects.toMatchObject({ kind: "auth" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(areas.local[KEY]).toMatchObject({ credential: { refreshToken: "rt-1" } });
  });
});

describe("ChatGPT sign-in in the background", () => {
  function service(runActive = false) {
    const host = {
      runActive: vi.fn(() => Promise.resolve(runActive)),
      notify: vi.fn(),
    };
    return { host, providers: createProviderService(host) };
  }

  it("signs in, picks a listed model and keeps the tokens out of what the UI reads", async () => {
    const chrome = fakeChrome();
    const { providers } = service();
    const waiting = await providers.handle(
      { target: "provider", type: "sign-in", provider: "chatgpt" },
      PANEL_TAB,
    );
    expect(waiting).toMatchObject({ state: "waiting", provider: "chatgpt" });
    expect(chrome.areas.session["enarro-sign-in"]).toEqual(waiting);
    await settle();
    expect(chrome.tabs.create).toHaveBeenCalledWith(
      expect.objectContaining({ openerTabId: PANEL_TAB, windowId: 7 }),
    );
    const authorize = new URL(chrome.tabs.create.mock.calls[0]?.[0].url ?? "");
    expect(authorize.origin + authorize.pathname).toBe("https://auth.openai.com/oauth/authorize");

    fetchMock
      .mockResolvedValueOnce(
        tokenReply(
          "at-signed",
          "rt-signed",
          jwt({
            email: "Ana@Example.com",
            "https://api.openai.com/auth": { chatgpt_account_id: "account-9" },
          }),
        ),
      )
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6.1-sol", "gpt-6-sol"));
    chrome.navigate(
      `http://localhost:1455/auth/callback?code=abc&state=${authorize.searchParams.get("state") ?? ""}`,
    );
    await vi.waitFor(async () => expect(await getConnection()).not.toBeNull());

    const exchange = fetchMock.mock.calls[0]?.[1]?.body;
    if (typeof exchange !== "string") throw new Error("The token request was not form text");
    expect(exchange).toContain("code=abc");
    expect(exchange).toContain("code_verifier=");
    expect(chrome.areas.local[KEY]).toEqual({
      provider: "chatgpt",
      model: "gpt-6.1-sol",
      credential: {
        accessToken: "at-signed",
        refreshToken: "rt-signed",
        expiresAt: expect.any(Number) as number,
        account: "ana@example.com",
        chatgptAccountId: "account-9",
      },
    });
    const settings = ProviderSettingsSchema.parse(await connectionSettings("chatgpt"));
    expect(settings).toEqual({
      provider: "chatgpt",
      model: "gpt-6.1-sol",
      hasKey: false,
      remembered: true,
      signedIn: true,
      account: "ana@example.com",
    });
    const shown = JSON.stringify([
      settings,
      await providers.handle({ target: "provider", type: "status" }),
    ]);
    for (const secret of ["at-signed", "rt-signed", "account-9"])
      expect(shown).not.toContain(secret);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(TAB_ID);
    await vi.waitFor(() =>
      expect(chrome.tabs.update).toHaveBeenCalledWith(PANEL_TAB, { active: true }),
    );
    expect(await providers.handle({ target: "provider", type: "status" })).toEqual({
      state: "idle",
      connected: "chatgpt",
    });
  });

  it("keeps the signed-in account when reconnecting cannot verify the new catalog", async () => {
    const chrome = fakeChrome();
    chrome.areas.local[KEY] = signedIn(FRESH);
    const { providers } = service();
    await providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }, PANEL_TAB);
    await settle();
    const authorize = new URL(chrome.tabs.create.mock.calls[0]?.[0].url ?? "");
    fetchMock
      .mockResolvedValueOnce(tokenReply("at-new", "rt-new"))
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    chrome.navigate(
      `http://localhost:1455/auth/callback?code=abc&state=${authorize.searchParams.get("state") ?? ""}`,
    );
    await vi.waitFor(async () =>
      expect(await providers.handle({ target: "provider", type: "status" })).toEqual({
        state: "failed",
        provider: "chatgpt",
        reason: "network",
      }),
    );
    expect(chrome.areas.local[KEY]).toEqual(signedIn(FRESH));
  });

  it("keeps nothing when the person cancels after approving but before it is saved", async () => {
    const chrome = fakeChrome();
    const { providers } = service();
    await providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }, PANEL_TAB);
    await settle();
    const authorize = new URL(chrome.tabs.create.mock.calls[0]?.[0].url ?? "");
    let listModels: (response: Response) => void = () => undefined;
    fetchMock
      .mockResolvedValueOnce(tokenReply("at-late", "rt-late"))
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            listModels = resolve;
          }),
      );
    chrome.navigate(
      `http://localhost:1455/auth/callback?code=abc&state=${authorize.searchParams.get("state") ?? ""}`,
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await providers.handle({ target: "provider", type: "cancel-sign-in" });
    listModels(listed("gpt-6-sol"));
    await settle();
    await settle();
    expect(await getConnection()).toBeNull();
    expect(await providers.handle({ target: "provider", type: "status" })).toEqual({
      state: "idle",
    });
  });

  it("refuses a sign-in that finishes while a recording runs", async () => {
    const chrome = fakeChrome();
    const runActive = vi.fn(() => Promise.resolve(false));
    const host = { runActive, notify: vi.fn() };
    const providers = createProviderService(host);
    await providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }, PANEL_TAB);
    await settle();
    const authorize = new URL(chrome.tabs.create.mock.calls[0]?.[0].url ?? "");
    // A recording started while OpenAI's page was open.
    runActive.mockResolvedValue(true);
    fetchMock
      .mockResolvedValueOnce(tokenReply("at-busy", "rt-busy"))
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6-sol"));
    chrome.navigate(
      `http://localhost:1455/auth/callback?code=abc&state=${authorize.searchParams.get("state") ?? ""}`,
    );
    await vi.waitFor(async () =>
      expect(await providers.handle({ target: "provider", type: "status" })).toEqual({
        state: "failed",
        provider: "chatgpt",
        reason: "busy",
      }),
    );
    expect(await getConnection()).toBeNull();
  });

  it("keeps the worker awake while it waits, and stops when the person cancels", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const chrome = fakeChrome();
    const { providers } = service();
    await providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }, PANEL_TAB);
    await settle();
    vi.advanceTimersByTime(40_000);
    expect(chrome.runtime.getPlatformInfo).toHaveBeenCalledTimes(2);
    expect(await providers.handle({ target: "provider", type: "cancel-sign-in" })).toEqual({
      state: "idle",
    });
    await settle();
    vi.advanceTimersByTime(40_000);
    expect(chrome.runtime.getPlatformInfo).toHaveBeenCalledTimes(2);
    expect(chrome.tabs.remove).toHaveBeenCalledWith(TAB_ID);
    expect(await getConnection()).toBeNull();
  });

  it("shows a sign-in left waiting by a restarted worker as interrupted", async () => {
    const chrome = fakeChrome();
    chrome.areas.session["enarro-sign-in"] = {
      state: "waiting",
      provider: "chatgpt",
      url: "https://auth.openai.com/oauth/authorize?state=lost",
    };
    const { host, providers } = service();
    const interrupted = { state: "failed", provider: "chatgpt", reason: "interrupted" };
    // An open setup page hears it from the restarted worker without pressing anything.
    await vi.waitFor(() => expect(host.notify).toHaveBeenCalled());
    expect(chrome.areas.session["enarro-sign-in"]).toEqual(interrupted);
    expect(await providers.handle({ target: "provider", type: "status" })).toEqual(interrupted);
  });

  it("reports a denied approval with a way to try again", async () => {
    const chrome = fakeChrome();
    const { providers } = service();
    await providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }, PANEL_TAB);
    await settle();
    chrome.navigate("http://localhost:1455/auth/callback?error=access_denied");
    await vi.waitFor(async () =>
      expect(await providers.handle({ target: "provider", type: "status" })).toEqual({
        state: "failed",
        provider: "chatgpt",
        reason: "denied",
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("won't start while a recording runs or without Chrome's access to OpenAI", async () => {
    const chrome = fakeChrome();
    await expect(
      service(true).providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }),
    ).rejects.toThrow("provider-run-active");
    chrome.permissions.contains.mockResolvedValue(false);
    await expect(
      service().providers.handle({ target: "provider", type: "sign-in", provider: "chatgpt" }),
    ).rejects.toThrow("provider-permission");
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });

  it("uses the live Codex version for the full picker and for a selection beyond the shortcuts", async () => {
    const chrome = fakeChrome();
    chrome.areas.local[KEY] = signedIn(FRESH);
    const { providers } = service();
    const ids = ["gpt-6-astra", "gpt-5.6-luna", "gpt-6.3-astra", "gpt-6.2-sol"];
    let stable = "0.177.4";
    fetchMock.mockImplementation((url, init) => {
      if (url === "https://registry.npmjs.org/@openai%2Fcodex/latest") {
        expect(init?.credentials).toBe("omit");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(new Headers(init?.headers).has("chatgpt-account-id")).toBe(false);
        return Promise.resolve(Response.json({ version: stable }));
      }
      const catalog = new URL(url instanceof Request ? url.url : url);
      expect(catalog.origin + catalog.pathname).toBe(
        "https://chatgpt.com/backend-api/codex/models",
      );
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${FRESH.accessToken}`);
      return Promise.resolve(
        listed(...(catalog.searchParams.get("client_version") === stable ? ids : ids.slice(0, 2))),
      );
    });
    const provider = "chatgpt";
    await expect(
      providers.handle({ target: "provider", type: "models", provider }),
    ).resolves.toEqual(ids.map((id) => ({ id })));
    stable = "1.2.3";
    await providers.handle({
      target: "provider",
      type: "choose-model",
      provider,
      model: "gpt-6.2-sol",
    });
    expect(chrome.areas.local[KEY]).toMatchObject({ model: "gpt-6.2-sol", credential: FRESH });
  });

  it("only saves a model the account lists, even during an active run", async () => {
    const chrome = fakeChrome();
    chrome.areas.local[KEY] = signedIn(FRESH);
    const { providers } = service(true);
    fetchMock
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6-sol"));
    await expect(
      providers.handle({
        target: "provider",
        type: "choose-model",
        provider: "chatgpt",
        model: "gpt-9",
      }),
    ).rejects.toThrow("provider-model-unlisted");
    fetchMock
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6-sol", "gpt-6.1-sol"));
    await providers.handle({
      target: "provider",
      type: "choose-model",
      provider: "chatgpt",
      model: "gpt-6.1-sol",
    });
    expect(chrome.areas.local[KEY]).toMatchObject({ model: "gpt-6.1-sol", credential: FRESH });
  });
});

describe("Google Antigravity and Claude sign-ins", () => {
  function service() {
    const host = {
      runActive: vi.fn(() => Promise.resolve(false)),
      notify: vi.fn(),
    };
    return { host, providers: createProviderService(host) };
  }

  /** Approve on the vendor's page: the tab lands on the callback with a code and the state. */
  async function approve(chrome: ReturnType<typeof fakeChrome>, callback: string): Promise<URL> {
    await settle();
    const authorize = new URL(chrome.tabs.create.mock.calls[0]?.[0].url ?? "");
    chrome.navigate(`${callback}?code=abc&state=${authorize.searchParams.get("state") ?? ""}`);
    return authorize;
  }

  async function shownToUi(
    providers: ReturnType<typeof service>["providers"],
    provider: "antigravity" | "claude",
  ): Promise<string> {
    return JSON.stringify([
      await aiSettings(),
      await providers.handle({ target: "provider", type: "status" }),
      await providers.handle({ target: "provider", type: "models", provider }),
    ]);
  }

  it("signs in to Google Antigravity, fetches live models with the Hub UA and shows no secrets to the UI", async () => {
    const chrome = fakeChrome();
    const { providers } = service();
    const waiting = await providers.handle(
      { target: "provider", type: "sign-in", provider: "antigravity" },
      PANEL_TAB,
    );
    expect(waiting).toMatchObject({ state: "waiting", provider: "antigravity" });
    // The project lookup goes out with the Hub User-Agent, set before Google's page opens.
    const stamped = chrome.declarativeNetRequest.updateSessionRules.mock.calls[0]?.[0];
    expect(stamped?.addRules?.[0]?.action.requestHeaders?.[0]?.value).toBe(ANTIGRAVITY_USER_AGENT);
    const agCatalog = () =>
      Response.json({
        models: {
          "gemini-4-argon-high": { displayName: "Gemini 4 Argon" },
          "claude-opus-5-5-high": { displayName: "Claude Opus 5.5" },
        },
        agentModelSorts: [
          { groups: [{ modelIds: ["gemini-4-argon-high", "claude-opus-5-5-high"] }] },
        ],
      });
    fetchMock
      .mockResolvedValueOnce(tokenReply("ag-access", "ag-refresh", jwt({ email: "Ana@Gmail.com" })))
      .mockResolvedValueOnce(Response.json({ cloudaicompanionProject: "project-7" }))
      .mockResolvedValueOnce(agCatalog())
      .mockResolvedValueOnce(agCatalog());
    const authorize = await approve(chrome, "http://127.0.0.1:51121/callback");
    expect(authorize.origin + authorize.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    await vi.waitFor(async () => expect(await getConnection()).not.toBeNull());
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    ]);
    // Fetching the live catalog stamps the Hub User-Agent so every model is returned.
    const modelStamp = chrome.declarativeNetRequest.updateSessionRules.mock.calls[1]?.[0];
    expect(modelStamp?.addRules?.[0]?.action.requestHeaders?.[0]?.value).toBe(
      ANTIGRAVITY_USER_AGENT,
    );
    // The account's own list names the model.
    expect(chrome.areas.local[ANTIGRAVITY]).toEqual({
      provider: "antigravity",
      model: "gemini-4-argon-high",
      modelName: "Gemini 4 Argon",
      credential: {
        accessToken: "ag-access",
        refreshToken: "ag-refresh",
        expiresAt: expect.any(Number) as number,
        account: "ana@gmail.com",
        projectId: "project-7",
      },
    });
    const shown = await shownToUi(providers, "antigravity");
    for (const secret of ["ag-access", "ag-refresh", "project-7"])
      expect(shown).not.toContain(secret);
    expect(shown).toContain("gemini-4-argon-high");
    expect(shown).toContain("claude-opus-5-5-high");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("uses the shared default project when Google finds none for the Antigravity account", async () => {
    const chrome = fakeChrome();
    const { providers } = service();
    await providers.handle({ target: "provider", type: "sign-in", provider: "antigravity" });
    fetchMock
      .mockResolvedValueOnce(tokenReply("ag-access", "ag-refresh"))
      .mockResolvedValueOnce(Response.json({}))
      // onboardUser refuses outright on both hosts: no free plan for this account.
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockResolvedValueOnce(
        Response.json({
          models: { "gemini-4-argon-high": { displayName: "Gemini 4 Argon" } },
          agentModelSorts: [{ groups: [{ modelIds: ["gemini-4-argon-high"] }] }],
        }),
      );
    await approve(chrome, "http://127.0.0.1:51121/callback");
    await vi.waitFor(async () => expect(await getConnection()).not.toBeNull());
    expect(await getConnection()).toMatchObject({
      provider: "antigravity",
      model: "gemini-4-argon-high",
      credential: { projectId: "rising-fact-p41fc" },
    });
    expect(await providers.handle({ target: "provider", type: "status" })).not.toMatchObject({
      state: "failed",
    });
  });

  it("signs in to Claude with Claude Code's client, fetches live models and shows no token to the UI", async () => {
    const chrome = fakeChrome();
    const { providers } = service();
    await providers.handle({ target: "provider", type: "sign-in", provider: "claude" }, PANEL_TAB);
    const claudeCatalog = () =>
      Response.json({
        data: [{ id: "claude-sonnet-5", display_name: "Claude Sonnet 5" }],
        has_more: false,
      });
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          access_token: "cl-access",
          refresh_token: "cl-refresh",
          expires_in: 28_800,
          account: { email_address: "Ana@Example.com" },
        }),
      )
      .mockResolvedValueOnce(claudeCatalog())
      .mockResolvedValueOnce(claudeCatalog());
    const authorize = await approve(chrome, "http://localhost:54545/callback");
    expect(authorize.origin + authorize.pathname).toBe("https://claude.ai/oauth/authorize");
    expect(authorize.searchParams.get("client_id")).toBe("9d1c250a-e61b-44d9-88ed-5944d1962f5e");
    // Inference and the profile only: never the scope that mints API keys.
    expect(authorize.searchParams.get("scope")).toBe("user:profile user:inference");
    await vi.waitFor(async () => expect(await getConnection()).not.toBeNull());
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.anthropic.com/v1/oauth/token");
    if (typeof init?.body !== "string") throw new Error("The token request was not JSON text");
    expect(JSON.parse(init.body)).toMatchObject({
      grant_type: "authorization_code",
      code: "abc",
      state: authorize.searchParams.get("state"),
      code_verifier: expect.any(String) as string,
      redirect_uri: "http://localhost:54545/callback",
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(chrome.areas.local[CLAUDE]).toEqual({
      provider: "claude",
      model: "claude-sonnet-5",
      modelName: "Claude Sonnet 5",
      credential: {
        accessToken: "cl-access",
        refreshToken: "cl-refresh",
        expiresAt: expect.any(Number) as number,
        account: "ana@example.com",
      },
    });
    const shown = await shownToUi(providers, "claude");
    for (const secret of ["cl-access", "cl-refresh"]) expect(shown).not.toContain(secret);
    expect(shown).toContain("Claude Sonnet 5");
    expect(chrome.declarativeNetRequest.updateSessionRules).not.toHaveBeenCalled();
  });

  it("renews a Claude token and keeps the account when the renewal leaves it out", async () => {
    const { areas } = fakeChrome();
    areas.local[CLAUDE] = {
      provider: "claude",
      model: "claude-sonnet-5",
      credential: { ...EXPIRED, chatgptAccountId: undefined, account: "ana@example.com" },
    };
    fetchMock.mockResolvedValueOnce(
      Response.json({ access_token: "cl-new", refresh_token: "cl-rt-new", expires_in: 3600 }),
    );
    expect((await signInToken("claude").getToken()).accessToken).toBe("cl-new");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.anthropic.com/v1/oauth/token");
    if (typeof init?.body !== "string") throw new Error("The refresh was not JSON text");
    expect(JSON.parse(init.body)).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "rt-1",
    });
    expect(areas.local[CLAUDE]).toMatchObject({
      credential: { accessToken: "cl-new", refreshToken: "cl-rt-new", account: "ana@example.com" },
    });
  });

  it("never hands one provider's sign-in to another provider's calls", async () => {
    const { areas } = fakeChrome();
    const claude = { provider: "claude", model: "claude-sonnet-5", credential: FRESH };
    areas.local[CLAUDE] = claude;
    await expect(signInToken("chatgpt").getToken()).rejects.toMatchObject({
      code: "refresh_dead",
    });
    // ChatGPT's dead sign-in clears nothing of Claude's.
    expect(areas.local[CLAUDE]).toEqual(claude);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["antigravity", "https://accounts.google.com/o/oauth2/v2/auth?state=lost"],
    ["claude", "https://claude.ai/oauth/authorize?state=lost"],
  ] as const)(
    "shows a %s sign-in a restarted worker lost as interrupted",
    async (provider, url) => {
      const chrome = fakeChrome();
      chrome.areas.session["enarro-sign-in"] = { state: "waiting", provider, url };
      const { host, providers } = service();
      await vi.waitFor(() => expect(host.notify).toHaveBeenCalled());
      expect(await providers.handle({ target: "provider", type: "status" })).toEqual({
        state: "failed",
        provider,
        reason: "interrupted",
      });
    },
  );
});

describe("tokens never reach the model", () => {
  it.each(["antigravity", "chatgpt", "claude"] as const)(
    "scrubs both %s tokens from page text",
    (provider) => {
      const page: PageSnapshot = {
        kind: "snapshot",
        url: "https://app.example/?t=at-1",
        text: "Token at-1 and refresh rt-1 on the page",
        textTruncated: false,
        truncated: false,
        controls: [],
      };
      const connection: Connection = { provider, model: "m", credential: FRESH };
      const scrubbed = JSON.stringify(scrubPage(page, connectionSecrets(connection)));
      expect(scrubbed).not.toContain("at-1");
      expect(scrubbed).not.toContain("rt-1");
    },
  );
});
