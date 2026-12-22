import type { Provider } from "@providerkit/core";
import {
  accountFromToken,
  asRecord,
  generatePKCE,
  postToken,
  randomState,
  str,
  toCredential,
  type AuthFlow,
  type AuthHost,
  type Credential,
} from "@providerkit/core/auth";

/*
 * Claude plan sign-in, and the request shape Anthropic accepts a plan token on.
 *
 * ponytail: ported from TabRunner (MIT, revision 71a445d): providers/claude-oauth.ts for the
 * flow, and the OAuth half of providers/anthropic.ts and http.ts for the request. ProviderKit has
 * the `claude` preset (the token as a Bearer and the OAuth beta header) but neither of these, so
 * they belong upstream. The ceiling: Anthropic can rotate the client, refuse the port or change
 * what it checks, and this file is then the one thing to fix.
 */

const CLAUDE = {
  // The public client Claude Code ships, and its fixed localhost callback. Nothing listens there:
  // the background reads the code off the redirect.
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  authorizeUrl: "https://claude.ai/oauth/authorize",
  tokenUrl: "https://api.anthropic.com/v1/oauth/token",
  redirectUri: "http://localhost:54545/callback",
  // Inference, and the profile that names the account. Not `org:create_api_key`, which would let
  // a stored token mint a lasting API key.
  scopes: "user:profile user:inference",
} as const;

/** Claude Code's two signatures on a plan token's calls: this first system block... */
const CLAUDE_IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
/** ...and this prefix on every tool name. Enarro's tools never see it. */
const CLAUDE_TOOL_PREFIX = "custom_";

/** The approval page. Exported so a test can pin its parameters. */
function claudeAuthorizeUrl(challenge: string, state: string): string {
  const params = new URLSearchParams({
    // Claude Code's own parameter: Claude's page shows its plans to an account without one.
    code: "true",
    client_id: CLAUDE.clientId,
    response_type: "code",
    redirect_uri: CLAUDE.redirectUri,
    scope: CLAUDE.scopes,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  return `${CLAUDE.authorizeUrl}?${params.toString()}`;
}

/** Claude's sign-in and renewal, in ProviderKit's AuthFlow shape. */
export function claudeFlow(host: AuthHost): AuthFlow {
  const token = (params: Record<string, string>, previous?: Credential) =>
    postToken(host, CLAUDE.tokenUrl, params, { encode: "json" }).then((body) => {
      // Anthropic may leave the refresh token or the account out of a renewal: keep the old ones.
      const credential = toCredential(body, previous?.refreshToken);
      const account =
        str(asRecord(asRecord(body).account).email_address)?.toLowerCase() ??
        accountFromToken(credential.accessToken, "email", "sub") ??
        previous?.account;
      return account ? { ...credential, account } : credential;
    });

  return {
    async signIn(signal, onPrompt) {
      const { verifier, challenge } = await generatePKCE();
      // Its own random value, never the verifier: the state rides in the address bar.
      const state = randomState();
      const authorizeUrl = claudeAuthorizeUrl(challenge, state);
      onPrompt({ url: authorizeUrl });
      const code = await host.captureRedirect({
        authorizeUrl,
        redirectUri: CLAUDE.redirectUri,
        state,
        signal,
      });
      return token({
        grant_type: "authorization_code",
        client_id: CLAUDE.clientId,
        code,
        state,
        redirect_uri: CLAUDE.redirectUri,
        code_verifier: verifier,
      });
    },
    refresh: (credential) =>
      token(
        {
          grant_type: "refresh_token",
          client_id: CLAUDE.clientId,
          refresh_token: credential.refreshToken,
        },
        credential,
      ),
  };
}

const prefixed = (name: unknown) =>
  typeof name === "string" ? `${CLAUDE_TOOL_PREFIX}${name}` : name;

/**
 * A Messages body as a plan token needs it: the identity as its own first system block, before
 * Enarro's cached one, and every tool name prefixed, in the tools and in the calls already made.
 */
function claudePlanBody(body: Record<string, unknown>): Record<string, unknown> {
  const system: unknown[] = Array.isArray(body.system) ? body.system : [];
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : [];
  const messages: unknown[] = Array.isArray(body.messages) ? body.messages : [];
  return {
    ...body,
    system: [{ type: "text", text: CLAUDE_IDENTITY }, ...system],
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => {
            const entry = asRecord(tool);
            return { ...entry, name: prefixed(entry.name) };
          }),
        }
      : {}),
    messages: messages.map((message) => {
      const entry = asRecord(message);
      if (!Array.isArray(entry.content)) return message;
      return {
        ...entry,
        content: entry.content.map((block: unknown) => {
          const part = asRecord(block);
          return part.type === "tool_use" ? { ...part, name: prefixed(part.name) } : block;
        }),
      };
    }),
  };
}

/** The `fetch` the Claude plan's model calls go through. A body that isn't text passes as is. */
export const claudePlanFetch: typeof fetch = (input, init) => {
  if (typeof init?.body !== "string") return fetch(input, init);
  const headers = new Headers(init.headers);
  // Claude Code's per-request id. Nothing else of its fingerprint is copied.
  headers.set("x-client-request-id", crypto.randomUUID());
  return fetch(input, {
    ...init,
    headers,
    body: JSON.stringify(claudePlanBody(asRecord(JSON.parse(init.body)))),
  });
};

/** The calls come back prefixed; the agent gets the names it declared. */
export function withClaudeToolNames(provider: Provider): Provider {
  return {
    id: provider.id,
    model: provider.model,
    async *createStream(messages, tools, opts) {
      for await (const chunk of provider.createStream(messages, tools, opts)) {
        yield chunk.toolCalls
          ? {
              ...chunk,
              toolCalls: chunk.toolCalls.map((call) =>
                call.name?.startsWith(CLAUDE_TOOL_PREFIX)
                  ? { ...call, name: call.name.slice(CLAUDE_TOOL_PREFIX.length) }
                  : call,
              ),
            }
          : chunk;
      }
    },
  };
}
