import { isTransportFailure, listModels, ProviderError } from "@providerkit/core";
import {
  createAuthFlow,
  listAntigravityModels,
  listChatGPTModels,
  SignInError,
  tokenSource,
  type AuthFlow,
  type AuthHost,
  type Credential as SignedInCredential,
  type TokenSource,
} from "@providerkit/core/auth";
import { keepAwake } from "../../lib/keepalive.ts";
import { CredentialSchema, type Credential } from "../../shared/agent.ts";
import {
  META_BASE_URL,
  providerPreset,
  SIGN_IN_PROVIDER_IDS,
  type SignInProviderId,
} from "../../shared/providers.ts";
import {
  SIGN_IN_HOSTS,
  signInPermissions,
  SignInStateSchema,
  type ProviderRequest,
  type SignInFailure,
  type SignInModel,
  type SignInState,
  type PlanUsage,
  type UsageProvider,
} from "../../shared/sign-in.ts";
import { claudeFlow } from "./claude.ts";
import { nameSavedModel, saveSignIn, storedSignIn, updateSignIn } from "./connection.ts";
import { stampAntigravityModelsUserAgent, stampAntigravityUserAgent } from "./provider-rules.ts";
import { fetchPlanUsage } from "./usage.ts";

/** A vendor's authorization code is good for a few minutes. Stop waiting past that. */
const CALLBACK_TIMEOUT_MS = 5 * 60_000;
const MODELS_TIMEOUT_MS = 8_000;
const STATE_KEY = "enarro-sign-in";

/** Every flow but Claude's comes from ProviderKit; Claude's is TabRunner's (claude.ts). */
const FLOWS: Record<SignInProviderId, (host: AuthHost) => AuthFlow> = {
  antigravity: (host) => createAuthFlow("antigravity", host),
  opencode: (host) => createAuthFlow("opencode-zen", host),
  chatgpt: (host) => createAuthFlow("chatgpt", host),
  claude: claudeFlow,
  "kimi-plan": (host) => createAuthFlow("kimi-plan", host),
  "xai-plan": (host) => createAuthFlow("grok", host),
  meta: (host) => createAuthFlow("meta", host),
  "github-copilot": (host) => createAuthFlow("github-copilot", host),
};

/** Close a tab Enarro opened. It may already be gone: the window closed, or the browser quit. */
function closeTab(tabId?: number): void {
  if (tabId !== undefined) void chrome.tabs.remove(tabId).catch(() => undefined);
}

/**
 * Open the approval page and wait for the browser to redirect it to the localhost callback, then
 * read the code off the URL. Nothing listens on that port, so the code is taken as the navigation
 * starts and the tab is closed on every exit: success, failure or cancel.
 *
 * ponytail: ported from TabRunner's providers/oauth.ts (MIT), plus the opener tab. Only the one
 * tab Enarro opened is watched, and PKCE binds the code to a verifier that never left this
 * worker, so a forged callback elsewhere can't sign anyone in.
 */
export function captureRedirect(options: {
  authorizeUrl: string;
  redirectUri: string;
  state?: string;
  signal: AbortSignal;
  /** The tab the person started from. The approval tab opens beside it, in its window. */
  openerTabId?: number;
  opened?: (tabId: number) => void;
}): Promise<string> {
  const { origin: callbackOrigin, pathname: callbackPath } = new URL(options.redirectUri);
  const { authorizeUrl, state, signal, openerTabId } = options;

  return new Promise((resolve, reject) => {
    let openedTabId: number | undefined;
    let settled = false;

    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      settle();
    };
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      closeTab(openedTabId);
    };

    const onAbort = () => finish(() => reject(new SignInError("cancelled")));
    signal.addEventListener("abort", onAbort, { once: true });
    const timeout = setTimeout(
      () => finish(() => reject(new SignInError("expired"))),
      CALLBACK_TIMEOUT_MS,
    );

    const onUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (
      tabId,
      changeInfo,
    ) => {
      if (tabId !== openedTabId || !changeInfo.url) return;
      // The page bounces through the vendor's sign-in and consent; only the last hop matters.
      if (!changeInfo.url.startsWith(callbackOrigin)) return;
      const url = new URL(changeInfo.url);
      // Exact origin: a prefix also matches localhost:14550.
      if (url.origin !== callbackOrigin || url.pathname !== callbackPath) return;
      const code = url.searchParams.get("code");
      if (
        (state !== undefined && url.searchParams.get("state") !== state) ||
        url.searchParams.get("error") ||
        !code
      ) {
        finish(() => reject(new SignInError("denied")));
        return;
      }
      finish(() => resolve(code));
    };

    // Closing the approval tab is a cancel, not a five-minute wait. The tab is already gone, so
    // forget its id before the cleanup tries to close it again.
    const onRemoved: Parameters<typeof chrome.tabs.onRemoved.addListener>[0] = (tabId) => {
      if (tabId !== openedTabId) return;
      openedTabId = undefined;
      finish(() => reject(new SignInError("cancelled")));
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    const opener =
      openerTabId === undefined
        ? Promise.resolve(undefined)
        : chrome.tabs.get(openerTabId).catch(() => undefined);
    void opener
      .then((tab) =>
        chrome.tabs.create({
          url: authorizeUrl,
          ...(tab?.id !== undefined ? { openerTabId: tab.id, windowId: tab.windowId } : {}),
        }),
      )
      .then(
        (tab) => {
          if (settled) {
            closeTab(tab.id);
            return;
          }
          openedTabId = tab.id;
          if (tab.id !== undefined) options.opened?.(tab.id);
        },
        (error: unknown) =>
          finish(() => reject(error instanceof Error ? error : new Error("tab-failed"))),
      );
  });
}

function authHost(tab: { opener?: number; opened?: (tabId: number) => void } = {}): AuthHost {
  return {
    appName: `Enarro/${chrome.runtime.getManifest().version}`,
    // Device-code flows open their approval page here; the redirect flows use captureRedirect.
    openUrl: (url) => void chrome.tabs.create({ url }),
    captureRedirect: (request) =>
      captureRedirect({ ...request, openerTabId: tab.opener, opened: tab.opened }),
  };
}

/** Only the fields Enarro needs are stored, whatever else a sign-in returns. */
function keep(credential: SignedInCredential): Credential {
  return CredentialSchema.parse({
    accessToken: credential.accessToken,
    refreshToken: credential.refreshToken,
    expiresAt: credential.expiresAt,
    ...(credential.account ? { account: credential.account } : {}),
    ...(credential.chatgptAccountId ? { chatgptAccountId: credential.chatgptAccountId } : {}),
    ...(credential.projectId ? { projectId: credential.projectId } : {}),
    ...(credential.baseUrl ? { baseUrl: credential.baseUrl } : {}),
  });
}

const tokenListeners = new Set<(tokens: readonly string[]) => void>();

/** Calls back with the tokens of every sign-in credential handed out from now on, renewals included. */
export function onSignInTokens(listener: (tokens: readonly string[]) => void): void {
  tokenListeners.add(listener);
}

// ponytail: adapted from TabRunner's providers/credential.ts. One token source per provider, so a
// run and a model list that ask together share one refresh: vendors rotate the refresh token on
// use, and a second refresh would spend one already used.
function signInTokenSource(provider: SignInProviderId): TokenSource<Credential> {
  // The refresh token the current renewal spends. tokenSource runs one renewal at a time.
  let spent: string | undefined;
  const tokens = tokenSource<Credential>({
    // Read on every call. A cached copy would hold a refresh token that already rotated.
    load: async () => (await storedSignIn(provider))?.credential ?? undefined,
    // Saved before use, back in this provider's own slot and the storage area the sign-in came
    // from, whichever AI is in use. A sign-out or a new sign-in meanwhile keeps what it stored.
    save: async (credential) => {
      const current = await storedSignIn(provider);
      if (current?.credential?.refreshToken !== spent) return;
      await updateSignIn(provider, { credential: keep(credential) });
    },
    refresh: async (credential) => {
      if (!(await chrome.permissions.contains({ origins: signInPermissions(provider) })))
        // An auth error without a status keeps the stored sign-in; signing in again asks Chrome.
        throw new ProviderError(provider, "auth", "Chrome no longer allows the sign-in host.");
      spent = credential.refreshToken;
      return keep(await FLOWS[provider](authHost()).refresh(credential));
    },
  });
  return {
    async getToken(options) {
      let credential: Credential;
      try {
        credential = await tokens.getToken(options);
      } catch (error) {
        // A renewal the vendor refused ends the sign-in: the setup shows Sign in again.
        if (error instanceof ProviderError && error.code === "refresh_dead")
          await updateSignIn(provider, { credential: null }).catch(() => undefined);
        throw error;
      }
      // Before the token is sent, so a run hides a renewed token from its first use.
      for (const listener of tokenListeners)
        listener([credential.accessToken, credential.refreshToken]);
      return credential;
    },
  };
}

const TOKENS = Object.fromEntries(
  SIGN_IN_PROVIDER_IDS.map((provider) => [provider, signInTokenSource(provider)]),
) as Record<SignInProviderId, TokenSource<Credential>>;

/** The signed-in provider's token for model calls, read fresh and renewed when it expires. */
export function signInToken(provider: SignInProviderId): TokenSource<Credential> {
  return TOKENS[provider];
}

async function fetchSignInCatalog(
  provider: SignInProviderId,
  credential: Credential,
  signal?: AbortSignal,
): Promise<SignInModel[]> {
  if (provider === "chatgpt") {
    // Only repeat this read. A slow registry or catalog is not a failed sign-in or model turn.
    const models = await listChatGPTModels(credential, {
      signal,
      timeoutMs: MODELS_TIMEOUT_MS,
    }).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
      return listChatGPTModels(credential, { signal, timeoutMs: 2 * MODELS_TIMEOUT_MS });
    });
    return models.map(({ id, name }) => ({ id, ...(name ? { name: name.slice(0, 160) } : {}) }));
  }
  if (provider === "antigravity") {
    await stampAntigravityModelsUserAgent();
    const models = await listAntigravityModels(credential, {
      signal,
      timeoutMs: MODELS_TIMEOUT_MS,
    });
    return models.map(({ id, name }) => ({ id, ...(name ? { name: name.slice(0, 160) } : {}) }));
  }
  // Meta Muse has no ProviderKit preset yet; its catalog sits at the Responses base.
  const models =
    provider === "meta"
      ? await listModels({
          baseUrl: META_BASE_URL,
          apiKey: credential.accessToken,
          signal,
          timeoutMs: MODELS_TIMEOUT_MS,
        })
      : await listModels({
          preset: providerPreset(provider),
          apiKey: credential.accessToken,
          ...(credential.baseUrl ? { baseUrl: credential.baseUrl } : {}),
          signal,
          timeoutMs: MODELS_TIMEOUT_MS,
        });
  return models.map(({ id, name }) => ({ id, ...(name ? { name: name.slice(0, 160) } : {}) }));
}

/** The live models this signed-in account can use right now. Never falls back to a static list. */
export async function signInModels(
  provider: SignInProviderId,
  signal?: AbortSignal,
): Promise<SignInModel[]> {
  const credential = await TOKENS[provider].getToken();
  return fetchSignInCatalog(provider, credential, signal).catch(async (error: unknown) => {
    // A token refused before its expiry was revoked or rotated elsewhere: renew it once.
    if (!(error instanceof ProviderError) || error.status !== 401) throw error;
    return fetchSignInCatalog(
      provider,
      await TOKENS[provider].getToken({ rejected: credential.accessToken }),
      signal,
    );
  });
}

/** How a sign-in ended, in words the UI can show. Null when the person cancelled it. */
function failureOf(error: unknown): SignInFailure | null {
  if (error instanceof SignInError) return error.reason === "cancelled" ? null : error.reason;
  if (error instanceof Error && error.message === "provider-run-active") return "busy";
  if (isTransportFailure(error) || (error instanceof Error && error.name === "TimeoutError"))
    return "network";
  if (error instanceof ProviderError && error.status === 429) return "rate-limited";
  // Antigravity signed in but found no Google project to run on.
  if (error instanceof ProviderError && error.code === "setup_required") return "setup";
  return "failed";
}

function modelsError(error: unknown): Error {
  if (error instanceof ProviderError && (error.code === "refresh_dead" || error.kind === "auth"))
    return new Error("provider-signed-out");
  if (isTransportFailure(error) || (error instanceof Error && error.name === "TimeoutError"))
    return new Error("provider-network");
  return new Error("provider-models-failed");
}

interface Host {
  runActive: () => Promise<boolean>;
  notify: () => void;
}

/** Background-only plan sign-ins. The UI sees the page and device code it waits on, never a token. */
export function createProviderService(host: Host) {
  let state: SignInState | null = null;
  let attempt: { controller: AbortController; tabId?: number } | null = null;
  let writes: Promise<void> = Promise.resolve();

  function publish(next: SignInState): Promise<void> {
    state = next;
    writes = writes
      .catch(() => undefined)
      .then(() => chrome.storage.session.set({ [STATE_KEY]: next }))
      .then(host.notify);
    return writes;
  }

  async function current(): Promise<SignInState> {
    if (state) return state;
    const values: Record<string, unknown> = await chrome.storage.session.get(STATE_KEY);
    const saved = SignInStateSchema.safeParse(values[STATE_KEY]);
    // The worker restarted while a sign-in waited. Its PKCE verifier died with it.
    if (saved.success && saved.data.state === "waiting" && !attempt)
      await publish({ state: "failed", provider: saved.data.provider, reason: "interrupted" });
    else state ??= saved.success ? saved.data : { state: "idle" };
    return state ?? { state: "idle" };
  }

  /** The signed-in account's live models. */
  async function models(provider: SignInProviderId): Promise<SignInModel[]> {
    const stored = await storedSignIn(provider);
    if (!stored?.credential) throw new Error("provider-signed-out");
    if (!(await chrome.permissions.contains({ origins: [...SIGN_IN_HOSTS[provider].models] })))
      throw new Error("provider-permission");
    try {
      return await signInModels(provider);
    } catch (error) {
      throw modelsError(error);
    }
  }

  // The endpoints can limit how often they answer. No cache survives the worker, and signing
  // in with a different token cannot reuse the previous account's numbers.
  const usageCache = new Map<
    UsageProvider,
    { token: string; expires: number; request: Promise<PlanUsage> }
  >();

  async function usage(provider: UsageProvider, refresh: boolean): Promise<PlanUsage> {
    if (!(await chrome.permissions.contains({ origins: [...SIGN_IN_HOSTS[provider].models] })))
      throw new Error("provider-permission");
    let credential: Credential;
    try {
      credential = await signInToken(provider).getToken();
    } catch (error) {
      throw modelsError(error);
    }
    const token = credential.accessToken;
    const cached = usageCache.get(provider);
    if (!refresh && cached?.token === token && cached.expires > Date.now()) return cached.request;
    const request = fetchPlanUsage(provider, credential).catch((error: unknown) => {
      if (usageCache.get(provider)?.request === request) usageCache.delete(provider);
      throw error;
    });
    usageCache.set(provider, { token, expires: Date.now() + 60_000, request });
    return request;
  }

  async function finishSignIn(
    provider: SignInProviderId,
    credential: SignedInCredential,
    signal: AbortSignal,
  ): Promise<void> {
    const kept = keep(credential);
    const previous = (await storedSignIn(provider))?.model;
    // Verify the new session before replacing a working one. A network failure is not a catalog.
    const listed = await fetchSignInCatalog(provider, kept, signal);
    const model = listed.find((item) => item.id === previous) ?? listed[0];
    if (!model) throw new Error("provider-models-failed");
    // A recording that started while the vendor's page was open keeps its AI.
    if (await host.runActive()) throw new Error("provider-run-active");
    // Cancel, or another press, after the vendor approved still wins: nothing is kept.
    signal.throwIfAborted();
    await saveSignIn({
      provider,
      model: model.id,
      ...(model.name ? { modelName: model.name } : {}),
      credential: kept,
    });
  }

  async function signIn(
    provider: SignInProviderId,
    returnTabId: number | undefined,
  ): Promise<SignInState> {
    if (await host.runActive()) throw new Error("provider-run-active");
    if (!(await chrome.permissions.contains({ origins: signInPermissions(provider) })))
      throw new Error("provider-permission");
    // Another press starts over. The earlier page closes with its wait.
    attempt?.controller.abort();
    const mine: { controller: AbortController; tabId?: number } = {
      controller: new AbortController(),
    };
    attempt = mine;
    // Antigravity's sign-in finds the person's project or falls back to the shared one.
    if (provider === "antigravity") await stampAntigravityUserAgent("");
    const stopAwake = keepAwake();
    let prompted: () => void = () => undefined;
    const ready = new Promise<void>((resolve) => {
      prompted = resolve;
    });
    const flow = FLOWS[provider](
      authHost({
        opener: returnTabId,
        opened: (tabId) => {
          mine.tabId = tabId;
        },
      }),
    );
    const done = flow
      .signIn(mine.controller.signal, (prompt) => {
        if (attempt === mine)
          void publish({
            state: "waiting",
            provider,
            url: prompt.url,
            ...(prompt.userCode ? { userCode: prompt.userCode } : {}),
          });
        prompted();
      })
      .then(async (credential) => {
        if (attempt === mine && !mine.controller.signal.aborted)
          await finishSignIn(provider, credential, mine.controller.signal);
      })
      .then(
        async () => {
          if (attempt === mine) await publish({ state: "idle", connected: provider });
        },
        async (error: unknown) => {
          if (attempt !== mine) return;
          const reason = failureOf(error);
          await publish(reason ? { state: "failed", provider, reason } : { state: "idle" });
        },
      )
      // A failed write of the state leaves the last one shown; the next status read fixes it.
      .catch(() => undefined)
      .finally(() => {
        stopAwake();
        if (attempt !== mine) return;
        attempt = null;
        // The approval tab hid the panel's tab. Bring that tab back.
        if (returnTabId !== undefined)
          void chrome.tabs.update(returnTabId, { active: true }).catch(() => undefined);
      });
    await Promise.race([ready, done]);
    return current();
  }

  async function cancel(): Promise<void> {
    const cancelled = attempt;
    // The panel that pressed Cancel is already in front; nothing is brought back.
    attempt = null;
    cancelled?.controller.abort();
    await publish({ state: "idle" });
  }

  async function handle(message: ProviderRequest, senderTabId?: number): Promise<unknown> {
    switch (message.type) {
      case "status":
        return current();
      case "sign-in":
        return signIn(message.provider, senderTabId);
      case "show-sign-in":
        if (attempt?.tabId !== undefined)
          await chrome.tabs.update(attempt.tabId, { active: true }).catch(() => undefined);
        return current();
      case "cancel-sign-in":
        await cancel();
        return current();
      case "models": {
        const listed = await models(message.provider);
        // The account's own list names the saved model for the pages.
        if (await nameSavedModel(message.provider, listed).catch(() => false)) host.notify();
        return listed;
      }
      case "usage":
        return usage(message.provider, message.refresh);
      case "choose-model": {
        if (!(await storedSignIn(message.provider))) throw new Error("provider-signed-out");
        const chosen = (await models(message.provider)).find((item) => item.id === message.model);
        if (!chosen) throw new Error("provider-model-unlisted");
        const modelName = chosen.name || undefined;
        if (!(await updateSignIn(message.provider, { model: message.model, modelName })))
          throw new Error("provider-signed-out");
        host.notify();
        return null;
      }
    }
  }

  // A worker that restarted mid sign-in tells an open setup page now, not on its next click.
  void current().catch(() => undefined);

  return { handle };
}
