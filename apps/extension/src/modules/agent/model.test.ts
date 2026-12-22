import {
  ANTIGRAVITY_USER_AGENT,
  collectTurn,
  ProviderError,
  type ChatMessage,
  type ToolDefinition,
} from "@providerkit/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createModelProvider,
  CLAUDE_MAX_OUTPUT_TOKENS,
  MODEL_RETRY,
  ModelError,
  modelErrorCode,
  providerDetail,
  type Connection,
} from "./model";
import { connectionOrigin, type KeyConnection } from "../../shared/agent";
import { KEY_PROVIDER_IDS, needsKey, type KeyProviderId } from "../../shared/providers";

const fetchMock = vi.fn<typeof fetch>();
const SESSION_ID = "6f1d3c2a-9b8e-4f70-8a61-2d5c4b3a1e09";
const connection: Connection = { provider: "openai", model: "test-model", apiKey: "fake-key" };
const history: ChatMessage[] = [{ role: "user", content: "Read the page" }];
const tools: ToolDefinition[] = [
  {
    name: "observe",
    description: "Read the page",
    inputSchema: { type: "object", properties: {} },
  },
];

function sse(...chunks: unknown[]): Response {
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

/**
 * The connection's provider, read one whole turn at a time as the agent loop reads it. One attempt
 * by default, so a test of one request sees one; the retry has its own tests.
 */
function session(
  target: Connection,
  retry: Parameters<typeof createModelProvider>[1] = { maxAttempts: 1 },
) {
  const provider = createModelProvider(target, retry);
  return {
    async turn(messages: ChatMessage[], offered: ToolDefinition[], signal: AbortSignal) {
      try {
        return await collectTurn(
          provider.createStream(messages, offered, { signal, sessionId: SESSION_ID }),
        );
      } catch (error) {
        // Enarro's own checks keep their detail, as a run keeps it.
        if (error instanceof ModelError && !signal.aborted) throw error;
        throw new ModelError(signal.aborted ? "model-cancelled" : modelErrorCode(error));
      }
    },
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("bounded model session", () => {
  it("joins tool fragments, preserves metadata and reads usage after the finish", async () => {
    const details = [{ type: "reasoning.encrypted", data: "opaque-provider-payload" }];
    fetchMock.mockResolvedValueOnce(
      sse(
        {
          choices: [
            {
              delta: {
                content: "Checking.",
                reasoning_content: "Provider reasoning",
                reasoning_details: details,
                tool_calls: [
                  { index: 0, id: "call-1", function: { name: "observe", arguments: '{"' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: { tool_calls: [{ index: 0, function: { arguments: 'depth":1}' } }] },
              finish_reason: "tool_calls",
            },
          ],
        },
        {
          choices: [],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 10 },
            completion_tokens_details: { reasoning_tokens: 2 },
          },
        },
      ),
    );
    const turn = await session(connection).turn(history, tools, new AbortController().signal);
    expect(turn).toEqual({
      message: {
        role: "assistant",
        content: "Checking.",
        reasoning: "Provider reasoning",
        reasoningDetails: details,
        toolCalls: [{ id: "call-1", name: "observe", arguments: '{"depth":1}' }],
      },
      finishReason: "tool_calls",
      usage: { inputTokens: 20, outputTokens: 5, cachedInputTokens: 10, reasoningTokens: 2 },
      source: { provider: "openai", model: "test-model" },
    });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    const body: unknown = JSON.parse(typeof init?.body === "string" ? init.body : "null");
    expect(body).toMatchObject({ model: "test-model" });
    // No cap of Enarro's own: the model's limit applies.
    expect(body).not.toHaveProperty("max_tokens");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("uses native Google tools and keeps their thought signatures for replay", async () => {
    fetchMock.mockResolvedValueOnce(
      sse({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { id: "google-call", name: "observe", args: {} },
                  thoughtSignature: "opaque-signature",
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 2 },
      }),
    );
    const turn = await session({ ...connection, provider: "google" }).turn(
      history,
      tools,
      new AbortController().signal,
    );
    expect(turn.message.toolCalls).toEqual([
      {
        id: "google-call",
        name: "observe",
        arguments: "{}",
        thoughtSignature: "opaque-signature",
      },
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/test-model:streamGenerateContent?alt=sse",
    );
    expect(turn.usage).toMatchObject({ inputTokens: 12, outputTokens: 5 });
  });

  it("routes OpenCode Go models across preset wires with Enarro user-agent", async () => {
    fetchMock.mockResolvedValueOnce(
      sse(
        {
          choices: [{ delta: { content: "Go reply" }, finish_reason: "stop" }],
        },
        {
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 4 },
        },
      ),
    );
    const turn = await session({
      provider: "opencode-go",
      model: "mimo-v2.6-flash",
      apiKey: "go-key",
    }).turn(history, tools, new AbortController().signal);
    expect(turn.message.content).toBe("Go reply");
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://opencode.ai/zen/go/v1/chat/completions");
    const headers = new Headers(init?.headers);
    expect(headers.get("user-agent")).toBe("Enarro");
    expect(headers.get("x-opencode-session")).toBe(SESSION_ID);
  });

  it.each([
    // The Anthropic-wire route reads the key from x-api-key; the Responses route reads Bearer.
    ["qwen3.8-flash", "https://opencode.ai/zen/go/v1/messages", "x-api-key", "go-key"],
    [
      "muse-spark-1.3-contributor",
      "https://opencode.ai/zen/go/v1/responses",
      "authorization",
      "Bearer go-key",
    ],
  ])("keeps OpenCode Go's own route for %s", async (model, expected, keyHeader, keyValue) => {
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await expect(
      session({ provider: "opencode-go", model, apiKey: "go-key" }).turn(
        history,
        tools,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "model-unavailable" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(expected);
    const headers = new Headers(init?.headers);
    expect(headers.get(keyHeader)).toBe(keyValue);
    expect(headers.get("user-agent")).toBe("Enarro");
    expect(headers.get("x-opencode-session")).toBe(SESSION_ID);
  });

  it("waits for one turn to drain before starting another on the same session", async () => {
    let finish: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        finish = () => {
          controller.enqueue(
            new TextEncoder().encode(
              'data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n\n',
            ),
          );
          controller.close();
        };
      },
    });
    fetchMock
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(
        sse({ choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] }),
      );
    const model = session(connection);
    const signal = new AbortController().signal;
    const first = model.turn(history, tools, signal);
    const second = model.turn(history, tools, signal);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    if (!finish) throw new Error("The test stream did not start");
    finish();
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("cuts off a silent stream with the registry watchdog", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementationOnce((_input, init) =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                init?.signal?.addEventListener(
                  "abort",
                  () => controller.error(new DOMException("Cancelled test stream", "AbortError")),
                  { once: true },
                );
              },
            }),
          ),
        ),
      );
      const result = session(connection).turn(history, tools, new AbortController().signal);
      const rejected = expect(result).rejects.toMatchObject({ code: "model-timeout" });
      await vi.advanceTimersByTimeAsync(60_001);
      await rejected;
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries a call that failed for a passing reason again, before anything arrived", async () => {
    const page =
      "claude 520: <!DOCTYPE html><html><head><title>api.anthropic.com | 520: Web server is returning an unknown error</title></head><body>...</body></html>";
    fetchMock
      .mockResolvedValueOnce(new Response(page, { status: 520 }))
      .mockResolvedValueOnce(
        sse({ choices: [{ delta: { content: "Back." }, finish_reason: "stop" }] }),
      );
    const instant = { ...MODEL_RETRY, sleep: () => Promise.resolve() };
    const turn = await session(connection, instant).turn(
      history,
      tools,
      new AbortController().signal,
    );
    expect(turn.message.content).toBe("Back.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // A request the provider refused for what it said is not tried again.
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response("bad request", { status: 400 }));
    await expect(
      session(connection, instant).turn(history, tools, new AbortController().signal),
    ).rejects.toMatchObject({ code: "model-invalid-request" });
    expect(fetchMock).toHaveBeenCalledOnce();
    // A gateway's error page leaves only its title in the run's detail.
    expect(
      providerDetail(
        new ProviderError("claude", "overload", page, { status: 520, body: page.slice(12) }),
        "claude-sonnet-5-5",
      ),
    ).toBe(
      "claude claude-sonnet-5-5, HTTP 520: api.anthropic.com | 520: Web server is returning an unknown error",
    );
  });

  it("returns safe error codes for an HTTP failure", async () => {
    fetchMock.mockResolvedValueOnce(new Response("secret-provider-body fake-key", { status: 503 }));
    const result = session({ ...connection, provider: "anthropic" }).turn(
      history,
      tools,
      new AbortController().signal,
    );
    await expect(result).rejects.toMatchObject({
      name: "ModelError",
      code: "model-unavailable",
      message: "model-unavailable",
    });
    await expect(result).rejects.not.toHaveProperty("cause");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.anthropic.com/v1/messages");
    const classified = new ProviderError("openai", "auth", "fake-key secret-provider-body", {
      body: "private payload",
    });
    expect(modelErrorCode(classified)).toBe("model-auth");
    // A spent balance or plan needs a different fix than a throttle that clears in a minute.
    expect(modelErrorCode(new ProviderError("openai", "quota", "spent"))).toBe("model-quota");
    expect(modelErrorCode(new ProviderError("chatgpt", "entitlement", "plan"))).toBe("model-quota");
    expect(modelErrorCode(new ProviderError("openai", "rate", "slow down"))).toBe(
      "model-rate-limited",
    );
    expect(modelErrorCode(new Error("unrecognized private failure"))).toBe("model-failed");
    expect(modelErrorCode(new ModelError("model-invalid-response"))).toBe("model-invalid-response");
  });

  it("does not send a request after cancellation or an empty connection", async () => {
    const controller = new AbortController();
    controller.abort("private cancellation reason");
    await expect(session(connection).turn(history, tools, controller.signal)).rejects.toThrow(
      "model-cancelled",
    );
    expect(() => session({ ...connection, model: " " })).toThrow(
      expect.objectContaining({
        code: "agent-provider-required",
        detail: "The saved AI connection has no usable model.",
      }),
    );
    expect(() => session({ ...connection, apiKey: " " })).toThrow("agent-provider-required");
    expect(() =>
      session({ ...connection, provider: "custom", baseUrl: "http://llm.example.com/v1" }),
    ).toThrow("agent-provider-required");
    // A hosted key must never follow an address the connection supplies.
    expect(() => session({ ...connection, baseUrl: "https://elsewhere.example/v1" })).toThrow(
      "agent-provider-required",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("provider endpoints", () => {
  function connectionFor(provider: KeyProviderId, model: string): KeyConnection {
    if (provider === "custom")
      return { provider, model, apiKey: "", baseUrl: "https://llm.example.com/v1" };
    return { provider, model, apiKey: needsKey(provider) ? "fake-key" : "" };
  }

  // Every keyed/local provider sends requests only to the connection's own origin.
  const targets = KEY_PROVIDER_IDS.map((provider): [KeyProviderId, string] => [
    provider,
    "test-model",
  ]);

  async function failedRequest(target: Connection): Promise<[string, Headers]> {
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await expect(
      session(target).turn(history, tools, new AbortController().signal),
    ).rejects.toMatchObject({ code: "model-unavailable" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    if (typeof url !== "string") throw new Error("The request URL was not a string");
    return [url, new Headers(init?.headers)];
  }

  it.each(targets)(
    "sends %s %s requests only to the connection's origin",
    async (provider, model) => {
      const target = connectionFor(provider, model);
      const [url, headers] = await failedRequest(target);
      expect(new URL(url).origin).toBe(connectionOrigin(target));
      // Only Anthropic itself gets the browser opt-in, not gateways on its wire.
      expect(headers.get("anthropic-dangerous-direct-browser-access")).toBe(
        provider === "anthropic" ? "true" : null,
      );
      if (target.apiKey) {
        const sent = [
          headers.get("authorization"),
          headers.get("x-api-key"),
          headers.get("x-goog-api-key"),
        ];
        expect(sent.some((value) => value?.includes("fake-key"))).toBe(true);
      }
    },
  );

  it.each([
    [
      { provider: "custom", model: "m", apiKey: "", baseUrl: "https://llm.example.com/v1" },
      "https://llm.example.com/v1/chat/completions",
    ],
    [
      { provider: "custom", model: "m", apiKey: "", baseUrl: "https://llm.example.com/v1/" },
      "https://llm.example.com/v1/chat/completions",
    ],
    [
      { provider: "custom", model: "m", apiKey: "k", baseUrl: "http://localhost:8080" },
      "http://localhost:8080/v1/chat/completions",
    ],
    [{ provider: "ollama", model: "m", apiKey: "" }, "http://localhost:11434/v1/chat/completions"],
    [
      { provider: "ollama", model: "m", apiKey: "", baseUrl: "http://127.0.0.1:11500/v1" },
      "http://127.0.0.1:11500/v1/chat/completions",
    ],
    [{ provider: "lmstudio", model: "m", apiKey: "" }, "http://127.0.0.1:1234/v1/chat/completions"],
    [
      { provider: "lmstudio", model: "m", apiKey: "", baseUrl: "http://[::1]:1234/v1" },
      "http://[::1]:1234/v1/chat/completions",
    ],
  ] satisfies [KeyConnection, string][])(
    "uses a local or custom address on the OpenAI wire: %o",
    async (target, expected) => {
      const [url, headers] = await failedRequest(target);
      expect(url).toBe(expected);
      if (target.apiKey) expect(headers.get("authorization")).toBe(`Bearer ${target.apiKey}`);
    },
  );
});

describe("effort", () => {
  /** The JSON body of the one request a failing turn sends. */
  async function sentBody(target: Connection): Promise<Record<string, unknown>> {
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await session(target)
      .turn(history, tools, new AbortController().signal)
      .catch(() => undefined);
    const body = fetchMock.mock.calls[0]?.[1]?.body;
    return JSON.parse(typeof body === "string" ? body : "{}") as Record<string, unknown>;
  }

  it("sends the chosen level", async () => {
    const sent = await sentBody({ ...connection, effort: "high" });
    expect(sent.reasoning_effort).toBe("high");
    expect(sent).not.toHaveProperty("max_tokens");
  });

  it("sends no level when none is chosen", async () => {
    const sent = await sentBody(connection);
    expect(sent).not.toHaveProperty("reasoning_effort");
  });
});

describe("ChatGPT sign-in", () => {
  const credential = {
    accessToken: "chatgpt-access",
    refreshToken: "chatgpt-refresh",
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: "account-1",
  };
  const signedIn: Connection = { provider: "chatgpt", model: "gpt-6-sol", credential };

  beforeEach(() => {
    const stored = { "enarro-provider:chatgpt": signedIn };
    vi.stubGlobal("chrome", {
      storage: {
        session: { get: () => Promise.resolve({}) },
        local: { get: () => Promise.resolve(structuredClone(stored)) },
      },
      permissions: { contains: () => Promise.resolve(true) },
    });
  });

  function listed(...slugs: string[]): Response {
    return Response.json({ models: slugs.map((slug) => ({ slug, visibility: "list" })) });
  }

  it("sends the stored token to the Codex backend without an output cap or headers of its own", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6-sol"))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await expect(
      session(signedIn).turn(history, tools, new AbortController().signal),
    ).rejects.toMatchObject({ code: "model-unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [listUrl] = fetchMock.mock.calls[1] ?? [];
    if (typeof listUrl !== "string") throw new Error("The model list URL was not a string");
    expect(new URL(listUrl).searchParams.get("client_version")).toBe("0.177.4");
    expect(listUrl).toMatch(/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?/);
    const [url, init] = fetchMock.mock.calls[2] ?? [];
    expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer chatgpt-access");
    expect(headers.get("chatgpt-account-id")).toBe("account-1");
    expect(headers.get("anthropic-dangerous-direct-browser-access")).toBeNull();
    expect(headers.get("user-agent")).toBeNull();
    if (typeof init?.body !== "string") throw new Error("The request body was not JSON text");
    const body: unknown = JSON.parse(init.body);
    expect(body).toMatchObject({ model: "gpt-6-sol", stream: true, store: false });
    // The Codex backend refuses max_output_tokens with a 400 on every turn.
    expect(body).not.toHaveProperty("max_output_tokens");
    expect(init.body).not.toContain("chatgpt-refresh");
  });

  it("retries a timed-out catalog read, never the generation request", async () => {
    fetchMock
      .mockRejectedValueOnce(new DOMException("signal timed out", "TimeoutError"))
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6-sol"))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await expect(
      session(signedIn).turn(history, tools, new AbortController().signal),
    ).rejects.toMatchObject({ code: "model-unavailable" });
    const urls = fetchMock.mock.calls.map(([url]) => (typeof url === "string" ? url : ""));
    expect(urls[1]).toBe(urls[0]);
    expect(urls.filter((url) => url.endsWith("/responses"))).toHaveLength(1);
  });

  it("stops before generation and reports when the second catalog read times out", async () => {
    fetchMock.mockRejectedValue(new DOMException("signal timed out", "TimeoutError"));
    await expect(
      session(signedIn).turn(history, tools, new AbortController().signal),
    ).rejects.toMatchObject({ code: "model-timeout" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("checks the model list again on the next turn after a passing failure", async () => {
    // A worker restart gives a waiting run a fresh session, so its first check can fall on a
    // reply, where Try again sends the same session's next turn.
    fetchMock
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6-sol"))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    const model = session(signedIn);
    const turn = () => model.turn(history, tools, new AbortController().signal);
    await expect(turn()).rejects.toMatchObject({ code: "model-unavailable" });
    await expect(turn()).rejects.toMatchObject({ code: "model-unavailable" });
    const urls = fetchMock.mock.calls.map(([url]) => (typeof url === "string" ? url : ""));
    expect(urls[2]).toMatch(/\/backend-api\/codex\/models\?/);
    expect(urls[3]).toBe("https://chatgpt.com/backend-api/codex/responses");
  });

  it("refuses a saved model the account no longer lists, before any model request", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ version: "0.177.4" }))
      .mockResolvedValueOnce(listed("gpt-6.1-sol"));
    // The sign-in works, so this names the missing model instead of blaming the credentials.
    const failure = await session(signedIn)
      .turn(history, tools, new AbortController().signal)
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "model-unavailable" });
    expect(failure instanceof ModelError ? failure.detail : "").toContain("no longer offers");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("asks the person to sign in again when the sign-in ended", async () => {
    const ended: Connection = { ...signedIn, credential: null };
    vi.stubGlobal("chrome", {
      storage: {
        session: { get: () => Promise.resolve({}), set: () => Promise.resolve() },
        local: {
          get: () => Promise.resolve({ "enarro-provider:chatgpt": ended }),
          set: () => Promise.resolve(),
        },
      },
      permissions: { contains: () => Promise.resolve(true) },
    });
    await expect(
      session(ended).turn(history, tools, new AbortController().signal),
    ).rejects.toMatchObject({ code: "model-auth" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("plan sign-ins on the wire", () => {
  const credential = {
    accessToken: "plan-access",
    refreshToken: "plan-refresh",
    expiresAt: Date.now() + 3_600_000,
  };
  const updateSessionRules = vi.fn((_options: chrome.declarativeNetRequest.UpdateRuleOptions) =>
    Promise.resolve(),
  );

  function storing(connection: Connection) {
    updateSessionRules.mockClear();
    vi.stubGlobal("chrome", {
      runtime: { id: "eaacffipoingejpojffdiifkkgffbaib" },
      storage: {
        session: { get: () => Promise.resolve({}) },
        local: {
          get: () =>
            Promise.resolve(
              structuredClone({ [`enarro-provider:${connection.provider}`]: connection }),
            ),
        },
      },
      permissions: { contains: () => Promise.resolve(true) },
      declarativeNetRequest: {
        updateSessionRules,
        ResourceType: { XMLHTTPREQUEST: "xmlhttprequest" },
        RuleActionType: { MODIFY_HEADERS: "modifyHeaders" },
        HeaderOperation: { REMOVE: "remove", SET: "set" },
      },
    });
  }

  function requestOf(call = 0): { url: unknown; headers: Headers; body: Record<string, unknown> } {
    const [url, init] = fetchMock.mock.calls[call] ?? [];
    if (typeof init?.body !== "string") throw new Error("The request body was not JSON text");
    const body: unknown = JSON.parse(init.body);
    if (typeof body !== "object" || body === null) throw new Error("The body was not an object");
    return { url, headers: new Headers(init.headers), body: { ...body } };
  }

  it("sends a Claude plan call in Claude Code's shape and hands back the tool's own name", async () => {
    const connection: Connection = { provider: "claude", model: "claude-sonnet-5", credential };
    storing(connection);
    fetchMock.mockResolvedValueOnce(
      sse(
        { type: "message_start", message: { usage: { input_tokens: 30, output_tokens: 0 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_1", name: "custom_observe" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{}" },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
        { type: "message_stop" },
      ),
    );
    const conversation: ChatMessage[] = [
      { role: "system", content: "Plan the video." },
      { role: "user", content: "Read the page" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call-0", name: "observe", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "call-0", name: "observe", content: "A heading" },
    ];
    const turn = await session(connection).turn(conversation, tools, new AbortController().signal);
    // The prefix is Claude Code's; the agent's tools keep their names.
    expect(turn.message.toolCalls?.map((call) => call.name)).toEqual(["observe"]);

    const { url, headers, body } = requestOf();
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(headers.get("authorization")).toBe("Bearer plan-access");
    expect(headers.get("anthropic-beta")).toContain("oauth-2025-04-20");
    expect(headers.get("x-client-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get("x-api-key")).toBeNull();
    expect(headers.get("anthropic-dangerous-direct-browser-access")).toBeNull();
    expect(body.system).toEqual([
      { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
      { type: "text", text: "Plan the video.", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.tools).toMatchObject([{ name: "custom_observe" }]);
    expect(body.messages).toContainEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "call-0", name: "custom_observe", input: {} }],
    });
    // Claude's API needs a cap, and its thinking counts toward it.
    expect(body.max_tokens).toBe(CLAUDE_MAX_OUTPUT_TOKENS);
    expect(JSON.stringify(body)).not.toContain("plan-refresh");
  });

  it("keeps Claude Code's identity and tool prefix off a keyed Anthropic call", async () => {
    const keyed: Connection = {
      provider: "anthropic",
      model: "claude-sonnet-5",
      apiKey: "fake-key",
    };
    storing(keyed);
    fetchMock.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
    await expect(
      session(keyed).turn(
        [{ role: "system", content: "Plan the video." }, ...history],
        tools,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "model-unavailable" });
    const { headers, body } = requestOf();
    expect(headers.get("x-api-key")).toBe("fake-key");
    expect(headers.get("x-client-request-id")).toBeNull();
    expect(body.system).toEqual([
      { type: "text", text: "Plan the video.", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.tools).toMatchObject([{ name: "observe" }]);
    expect(updateSessionRules).not.toHaveBeenCalled();
  });

  it("stamps the Antigravity Hub User-Agent before the call", async () => {
    const connection: Connection = {
      provider: "antigravity",
      model: "gemini-4-argon-high",
      credential: { ...credential, projectId: "project-7" },
    };
    storing(connection);
    fetchMock.mockResolvedValueOnce(
      sse({
        response: {
          candidates: [{ content: { parts: [{ text: "Ready." }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
        },
      }),
    );
    await session(connection).turn(history, tools, new AbortController().signal);
    const stamp = updateSessionRules.mock.calls[0]?.[0]?.addRules?.[0];
    expect(stamp?.action.requestHeaders?.[0]?.value).toBe(ANTIGRAVITY_USER_AGENT);
    expect(updateSessionRules.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0] ?? 0,
    );
    const { url, headers, body } = requestOf();
    expect(url).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    );
    expect(headers.get("authorization")).toBe("Bearer plan-access");
    expect(body).toMatchObject({ project: "project-7", model: "gemini-4-argon-high" });
    expect(JSON.stringify(body)).not.toContain("plan-refresh");
  });
});
