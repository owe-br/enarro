import {
  classify,
  createRegistry,
  createResponsesProvider,
  listModels,
  ProviderError,
  withStreamRetry,
  withWatchdog,
  type ErrorKind,
  type Provider,
  type RetryOptions,
} from "@providerkit/core";
import { withToken } from "@providerkit/core/auth";
import {
  ConnectionSchema,
  ModelLimitSchema,
  ProviderSchema,
  type Connection,
  type ModelLimit,
} from "../../shared/agent";
import {
  META_BASE_URL,
  providerPreset,
  type KeyProviderId,
  type ProviderId,
} from "../../shared/providers";
import type { SignInModel } from "../../shared/sign-in.ts";
import { claudePlanFetch, withClaudeToolNames } from "./claude.ts";
import { RunError } from "./decision.ts";
import { stampAntigravityUserAgent } from "./provider-rules.ts";
import { signInModels, signInToken } from "./sign-in.ts";

export type { Connection } from "../../shared/agent";

/**
 * Claude's API refuses a request without an output cap, and its thinking counts toward it. Claude 5
 * thinks at its own default effort (high) when none is chosen, so the cap fits a long, well-thought
 * answer: one 10-step plan took 2,400 to 3,200 tokens on Sonnet 5.5. Every other connection sends no
 * cap, so the model's own limit applies; a model never bills for room it doesn't use.
 */
export const CLAUDE_MAX_OUTPUT_TOKENS = 32_000;

const PROVIDER_HEADERS: Partial<Record<ProviderId, Record<string, string>>> = {
  // Chrome sends the extension's Origin, and Anthropic refuses a browser Origin without this.
  anthropic: { "anthropic-dangerous-direct-browser-access": "true" },
  "opencode-go": { "user-agent": "Enarro" },
};

const KEY_MODELS_TIMEOUT_MS = 10_000;

/** Live chat models from a keyed, local or custom OpenAI-compatible provider. */
export async function listKeyModels(
  input: { provider: KeyProviderId; apiKey: string; baseUrl?: string },
  signal?: AbortSignal,
): Promise<SignInModel[]> {
  const models = await listModels({
    ...(input.provider === "custom" ? {} : { preset: input.provider }),
    ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(PROVIDER_HEADERS[input.provider] ? { headers: PROVIDER_HEADERS[input.provider] } : {}),
    modality: "chat",
    timeoutMs: KEY_MODELS_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  });
  return models.map(({ id, name }) => ({ id, ...(name ? { name: name.slice(0, 160) } : {}) }));
}

const ERROR_CODES = {
  aborted: "model-cancelled",
  auth: "model-auth",
  content: "model-blocked",
  context: "model-context-limit",
  // A spent balance or plan window, or a plan without this API. Waiting won't fix either.
  entitlement: "model-quota",
  invalid: "model-invalid-request",
  model: "model-unavailable",
  network: "model-unavailable",
  overload: "model-unavailable",
  quota: "model-quota",
  rate: "model-rate-limited",
  timeout: "model-timeout",
  unknown: "model-failed",
} as const satisfies Record<ErrorKind, string>;

/** What the model got wrong, beyond what the provider itself reports. */
export type ModelErrorCode =
  | (typeof ERROR_CODES)[ErrorKind]
  // The answer ran past the output cap and was cut off.
  | "model-output-limit"
  // The answer had no words and no tool call.
  | "model-empty"
  // A plan or question that broke the rules, even after two chances to fix it.
  | "model-plan-rejected"
  // A call to a tool the agent does not offer.
  | "model-unknown-tool"
  // Tool arguments that are not one JSON object.
  | "model-bad-arguments"
  // A tab the page did not list.
  | "model-unknown-tab"
  // An answer that is unusable for another reason, named in the detail.
  | "model-invalid-response";

/** A model failure as a closed code, with what exactly went wrong for a bug report. */
export class ModelError extends RunError {
  constructor(
    override readonly code: ModelErrorCode,
    detail?: string,
    readonly limit?: ModelLimit,
  ) {
    super(code, detail);
    this.name = "ModelError";
  }
}

/** A gateway's error page says what happened in its title. The rest is markup. */
function plainWords(text: string): string {
  if (!/<!doctype html|<html[\s>]/iu.test(text)) return text;
  return /<title[^>]*>([^<]*)<\/title>/iu.exec(text)?.[1]?.trim() || "an HTML error page";
}

/** A provider's refusal, for a bug report: which provider and model, its HTTP status and words. */
export function providerDetail(error: unknown, model: string): string | undefined {
  if (!(error instanceof ProviderError)) return undefined;
  const message = plainWords(error.message);
  const body = error.body ? plainWords(error.body) : "";
  const words = [message, body && !message.includes(body) ? body : ""].filter(Boolean).join(" ");
  return `${error.provider} ${model}${error.status ? `, HTTP ${error.status}` : ""}: ${words}`;
}

/** Keep the provider's own limit metadata; don't infer a reset from the error text. */
export function providerModelError(error: ProviderError, model: string): ModelError {
  const code = modelErrorCode(error);
  const limit = ModelLimitSchema.safeParse({
    code,
    provider: ProviderSchema.safeParse(error.provider).data,
    resetAtMs: ModelLimitSchema.shape.resetAtMs.safeParse(error.resetAtMs).data,
  }).data;
  return new ModelError(code, providerDetail(error, model), limit);
}

export function modelErrorCode(error: unknown): ModelErrorCode {
  return error instanceof ModelError ? error.code : ERROR_CODES[classify(error)];
}

interface Connected {
  client: Provider;
  /** Runs before every turn; resolves at once after the first success. */
  ready?: (signal?: AbortSignal) => Promise<void>;
}

function connect(connection: Connection): Connected {
  const { effort } = connection;
  if ("credential" in connection) {
    const { provider, model } = connection;
    // Meta Muse has no @providerkit/core preset yet: its Responses endpoint, with the same
    // read-fresh-and-renew credential seam.
    if (provider === "meta")
      return {
        client: withWatchdog(
          withToken(signInToken(provider), (auth) =>
            createResponsesProvider({
              id: "meta",
              apiKey: auth.apiKey,
              model,
              baseUrl: auth.baseUrl ?? META_BASE_URL,
              effort,
              ...(auth.headers ? { headers: auth.headers } : {}),
            }),
          ),
          {},
        ),
      };
    const registry = createRegistry({
      connections: {
        agent: {
          // The stored sign-in, read fresh and renewed for each call. No headers of Enarro's own:
          // the preset and the token already send what each plan's backend expects. Copilot's
          // per-plan host rides on its credential.
          preset: providerPreset(provider),
          model,
          token: signInToken(provider),
          maxConcurrent: 1,
          // A Claude plan token is accepted only in Claude Code's request shape.
          ...(provider === "claude" ? { fetchImpl: claudePlanFetch } : {}),
        },
      },
      watchdog: {},
    });
    if (provider === "claude")
      return {
        client: withClaudeToolNames(
          registry.get("agent", { maxTokens: CLAUDE_MAX_OUTPUT_TOKENS, effort }),
        ),
      };
    if (provider === "antigravity")
      return {
        // The Antigravity backend takes no effort level, so none is sent.
        client: registry.get("agent"),
        // Before every turn: a worker that restarted mid-run set the IDE's User-Agent again.
        ready: () => stampAntigravityUserAgent(model),
      };
    if (provider === "chatgpt") {
      let offered: Promise<void> | undefined;
      return {
        // No maxTokens: the Codex backend refuses max_output_tokens, and every turn would fail.
        client: registry.get("agent", { effort }),
        // Once per run: OpenAI retires models without notice, so the account must still offer it.
        // A failed check is asked again on the next turn, so Try again can work.
        ready: (signal) =>
          (offered ??= signInModels("chatgpt", signal).then(
            (models) => {
              // The account still signs in, so its credentials are fine: the model is what's gone.
              if (!models.some((item) => item.id === model))
                throw new ModelError(
                  "model-unavailable",
                  `This ChatGPT account no longer offers ${model}. Pick another ChatGPT model in Enarro.`,
                );
            },
            (error: unknown) => {
              offered = undefined;
              signal?.throwIfAborted();
              if (error instanceof Error && error.name === "TimeoutError")
                throw new ModelError(
                  "model-timeout",
                  `ChatGPT timed out checking access to ${model} before generation.`,
                );
              throw error;
            },
          )),
      };
    }
    return { client: registry.get("agent", { effort }) };
  }
  const { provider, model, apiKey, baseUrl } = connection;
  // Presets choose the wire format. Only the connection's own endpoint receives the key.
  const registry = createRegistry({
    connections: {
      agent: {
        preset: providerPreset(provider),
        // Hosted presets keep their own endpoints, including OpenCode Go's per-model routes.
        ...(baseUrl ? { baseUrl } : {}),
        headers: PROVIDER_HEADERS[provider],
        model,
        // Local servers ignore the bearer; ProviderKit requires a value.
        apiKey: apiKey || "local",
        maxConcurrent: 1,
      },
    },
    watchdog: {},
  });
  return {
    client: registry.get("agent", {
      ...(provider === "anthropic" ? { maxTokens: CLAUDE_MAX_OUTPUT_TOKENS } : {}),
      effort,
    }),
  };
}

/**
 * How often a model call is tried again when it fails for a reason that passes (an overload, a
 * gateway's 5xx, a dropped connection, a short rate limit) before anything arrived: up to 3 more
 * times, with jittered backoff, within 45 seconds of the first failure. A rate limit that asks for
 * a longer wait ends it at once.
 */
export const MODEL_RETRY = {
  maxAttempts: 4,
  baseDelayMs: 2_000,
  maxDelayMs: 20_000,
  budgetMs: 45_000,
} as const satisfies RetryOptions;

/**
 * The connection's model, for the agent loop to call. One model, one key, no fallback. A call that
 * failed before it answered is tried again by `retry`; an answer that already started is never
 * asked for twice, since the provider bills it.
 */
export function createModelProvider(
  connection: Connection,
  retry: Omit<RetryOptions, "signal"> = MODEL_RETRY,
): Provider {
  const parsed = ConnectionSchema.safeParse(connection);
  if (!parsed.success)
    throw new RunError(
      "agent-provider-required",
      `The saved AI connection has no usable ${[...new Set(parsed.error.issues.map(({ path }) => path.join(".") || "connection"))].join(", ")}.`,
    );
  const { client, ready } = connect(parsed.data);
  return {
    id: client.id,
    model: client.model,
    async *createStream(messages, tools, options) {
      await ready?.(options?.signal);
      yield* withStreamRetry(
        (signal) => client.createStream(messages, tools, { ...options, signal }),
        { ...retry, ...(options?.signal ? { signal: options.signal } : {}) },
      );
    },
  };
}
