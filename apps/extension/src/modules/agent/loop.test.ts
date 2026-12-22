import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@providerkit/agents";
import type { ChatMessage, Provider, ToolDefinition, Turn } from "@providerkit/core";
import { runGoal, type ApprovalAnswer, type DecisionLoop } from "./loop.ts";
import type { ToolDecision, ToolResult } from "./decision.ts";
import { ownKeyLoop, planOwnKey, type RunStage } from "./byok.ts";
import { MAX_RUN_TURNS } from "./budget.ts";
import type { AgentBrowserDriver } from "../browser/driver.ts";
import { explain, ProofError, safeError, UnconfirmedPress } from "../browser/safety.ts";
import type { ChatEntry } from "../../shared/agent.ts";
import {
  DECLINE_NOTE_MAX,
  planningPrompt,
  planningRequest,
  planTitle,
  SETUP_DONE,
  SETUP_STAGE_RULE,
  type PageSnapshot,
  type RunDraft,
} from "@enarro/shared";

const ref = crypto.randomUUID();
const draft: RunDraft = {
  goal: "Show the result",
  instructions: "",
  allowedOrigins: ["https://example.com"],
  language: "en",
};
const signal = new AbortController().signal;
function turn(name: string, args: unknown, overrides: Partial<Turn> = {}): Turn {
  return {
    message: {
      role: "assistant",
      content: "",
      toolCalls: [{ id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }],
    },
    usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
    finishReason: "tool_calls",
    ...overrides,
  };
}
/** Decisions made one page at a time, with no model, for tests of the executor alone. */
type NextDecision = (
  page: PageSnapshot,
  result: ToolResult | null,
  takeoverNote?: string,
) => Promise<ToolDecision | { kind: "done"; message: string }>;
function scripted(next: NextDecision): DecisionLoop {
  return {
    assertActive: () => Promise.resolve(),
    async run(executor) {
      for (let result: ToolResult | null = null; ;) {
        const seen = await executor.observe();
        const decision = await next(seen.page, result, seen.takeoverNote);
        if (decision.kind === "done") return executor.finish(decision.message, seen);
        result = await executor.execute(decision, seen);
      }
    },
  };
}
/** A plain text turn with no tool calls. */
function say(content: string): Turn {
  return {
    message: { role: "assistant", content },
    usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 },
    finishReason: "stop",
  };
}
function proposal(plan: unknown, content = ""): Turn {
  const proposed = turn("submit_plan", plan);
  return { ...proposed, message: { ...proposed.message, content } };
}
/** A turn, or one made when the model is called, for a test that acts at that moment. */
type Reply = Turn | (() => Turn);
/** A provider that streams the given turns in order and keeps every request it was sent. */
function fakeModel(replies: Reply[]) {
  const histories: ChatMessage[][] = [];
  const offered: ToolDefinition[][] = [];
  const provider: Provider = {
    id: "test",
    model: "test-model",
    async *createStream(messages, tools) {
      histories.push(structuredClone(messages));
      offered.push(tools);
      const next = replies.shift();
      if (!next) throw new Error("No mock model turn left");
      // A model answers later, never in the same tick it was asked.
      const reply = await Promise.resolve(typeof next === "function" ? next() : next);
      const calls = reply.message.toolCalls?.map((call, index) => ({ index, ...call }));
      yield {
        type: "delta",
        content: reply.message.content,
        ...(calls ? { toolCalls: calls } : {}),
      };
      yield {
        type: "finish",
        usage: reply.usage,
        ...(reply.finishReason ? { finishReason: reply.finishReason } : {}),
      };
    },
  };
  return { provider, histories, offered };
}
/** A control that may delete something: on a step the plan did not mark, it asks first. */
const RISKY = "Delete the project";
function setup(
  replies: Reply[],
  conversation: readonly ChatEntry[] = [],
  control = "Show result",
  consequentialSteps: number[] = [],
) {
  const model = fakeModel(replies);
  const page = {
    kind: "snapshot",
    url: "https://example.com/",
    documentId: "document-1",
    text: "Page says private-password",
    textTruncated: false,
    truncated: false,
    controls: [{ ref, role: "button", kind: "click", name: control, href: null }],
  } as const;
  const driver = {
    currentTabId: 1,
    pendingTab: undefined,
    signal,
    url: page.url,
    snapshot: vi
      .fn<AgentBrowserDriver["snapshot"]>()
      .mockResolvedValue({ ...page, controls: [...page.controls] }),
    click: vi.fn<AgentBrowserDriver["click"]>().mockResolvedValue({ x: 10, y: 20 }),
    fill: vi.fn<AgentBrowserDriver["fill"]>().mockResolvedValue(undefined),
    navigate: vi.fn<AgentBrowserDriver["navigate"]>().mockResolvedValue(undefined),
    scroll: vi.fn<AgentBrowserDriver["scroll"]>().mockResolvedValue(true),
    switchTab: vi.fn<AgentBrowserDriver["switchTab"]>().mockResolvedValue(undefined),
    canOpenTab: vi.fn(() => true),
    openTab: vi.fn<AgentBrowserDriver["openTab"]>().mockResolvedValue(undefined),
    interrupt: vi.fn(),
    invalidateSnapshot: vi.fn(),
    fillCredential: vi.fn<AgentBrowserDriver["fillCredential"]>().mockResolvedValue(undefined),
    passwordFilled: vi.fn<AgentBrowserDriver["passwordFilled"]>().mockResolvedValue(false),
    visible: vi.fn<AgentBrowserDriver["visible"]>().mockResolvedValue(true),
    screenshot: vi.fn<AgentBrowserDriver["screenshot"]>().mockResolvedValue("c2hvdA=="),
    evaluate: vi
      .fn<AgentBrowserDriver["evaluate"]>()
      .mockResolvedValue({ kind: "value", text: "42" }),
    pressKey: vi.fn<AgentBrowserDriver["pressKey"]>().mockResolvedValue("pressed"),
    typeText: vi.fn<AgentBrowserDriver["typeText"]>().mockResolvedValue("typed"),
  };
  const approve = vi
    .fn<(_action: unknown, _control: string, _url: string) => Promise<ApprovalAnswer>>()
    .mockResolvedValue({ approved: true });
  const options = {
    decide: ownKeyLoop({
      provider: model.provider,
      draft,
      plan: ["Show result"],
      consequentialSteps,
      setup: [],
      stage: { kind: "steps" },
      conversation,
      logins: [],
      runId: "run-1",
      turns: MAX_RUN_TURNS,
      seesImages: true,
    }),
    driver,
    draft,
    signal,
    secrets: ["private-password"],
    hasPassword: (_origin: string) => false,
    hadPassword: (_origin: string) => false,
    fillCredential: vi.fn<(ref: string, origin: string) => Promise<void>>(),
    step: <T>(_kind: string, _label: string, action: () => Promise<T>) => action(),
    declined:
      vi.fn<(kind: string, label: string, askedAt: number, note?: string) => Promise<void>>(),
    consequentialSteps,
    approve,
    acting: vi.fn<(_action: unknown, _control: string, _url: string) => Promise<void>>(),
    handoff: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    waitForControl: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
  return { model, histories: model.histories, driver, approve, options, page };
}
/** The tool results in one request or conversation. */
function results(history: readonly (ChatMessage | AgentMessage)[] | undefined) {
  return (history ?? []).flatMap((message) => (message.role === "tool" ? [message] : []));
}

describe("video titles", () => {
  it("keeps a title to 10 words and gives a repeated one the next number", () => {
    const title = "Acme: conectar Instagram, receber e responder uma DM";
    expect(planTitle(title, [])).toBe(title);
    expect(planTitle("one two three four five six seven eight nine ten, eleven", [])).toBe(
      "one two three four five six seven eight nine ten",
    );
    expect(planTitle("Connect Instagram", ["connect instagram", "Connect Instagram (2)"])).toBe(
      "Connect Instagram (3)",
    );
    expect(planTitle("Connect Instagram (2)", ["Connect Instagram", "Connect Instagram (2)"])).toBe(
      "Connect Instagram (3)",
    );
  });

  it("lists the latest 10 titles for the planner only when there are some", () => {
    const draft: RunDraft = {
      goal: "Show settings",
      instructions: "",
      allowedOrigins: ["https://example.com"],
      language: "en",
    };
    const titles = Array.from({ length: 12 }, (_, index) => `Video ${index}`);
    expect(planningRequest(draft, null, titles)).toContain(
      JSON.stringify({ recentTitles: titles.slice(0, 10) }).slice(1, -1),
    );
    expect(planningRequest(draft, null)).not.toContain("recentTitles");
  });
});

describe("planning conversation", () => {
  const plan = { title: "Show the result", steps: ["Open settings", "Check result"], sites: [] };
  function runPlanning(
    replies: Reply[],
    options: { draft?: RunDraft; history?: AgentMessage[]; message?: string } = {},
  ) {
    const model = fakeModel(replies);
    const planDraft = options.draft ?? draft;
    const planned = planOwnKey({
      provider: model.provider,
      draft: planDraft,
      history: options.history ?? [],
      message: options.message ?? planningRequest(planDraft, null),
      runId: "run-1",
      signal,
    });
    return { model, planned };
  }

  it("opens with the planning rules and the page's text and control names, but no refs", async () => {
    const state = setup([]);
    const request = planningRequest(draft, { ...state.page, controls: [...state.page.controls] });
    const body: unknown = JSON.parse(request);
    expect(body).toMatchObject({
      request: draft.goal,
      currentSites: draft.allowedOrigins,
      currentPage: {
        url: state.page.url,
        text: state.page.text,
        controls: [{ kind: "click", role: "button", name: "Show result" }],
      },
    });
    expect(request).not.toContain(ref);
    expect(request).not.toContain("document-1");
    expect(planningRequest(draft, null)).toContain('"currentPage":null');
    const { model, planned } = runPlanning([say("Which account?")], { message: request });
    await planned;
    const [system, user] = model.histories[0] ?? [];
    expect(system?.role).toBe("system");
    expect(system?.content).toContain(planningPrompt(draft.language));
    expect(user).toEqual({ role: "user", content: request });
  });
  it("turns a plain text reply into a question", async () => {
    const { model, planned } = runPlanning([say("  Which account should the video use?  ")]);
    const { outcome, history } = await planned;
    expect(outcome).toEqual({
      kind: "question",
      message: "Which account should the video use?",
      choices: [],
    });
    expect(model.histories).toHaveLength(1);
    expect(model.offered[0]?.map(({ name }) => name)).toEqual(["submit_plan", "ask"]);
    expect(history.at(-1)).toMatchObject({ role: "assistant" });

    // The chat keeps an agent message up to 2000 characters, so a longer reply is cut to fit.
    await expect(runPlanning([say("x".repeat(3000))]).planned).resolves.toMatchObject({
      outcome: { kind: "question", message: "x".repeat(2000), choices: [] },
    });
  });
  it("turns one submit_plan call into a plan whose sites join the draft origins", async () => {
    const proposed = proposal(
      {
        ...plan,
        sites: ["docs.example.com", "https://app.example.org/path?step=1", "https://example.com"],
        // A repeated mark counts once, and a mark past the last step is dropped.
        consequentialSteps: [2, 9, 2],
      },
      "Here is the plan.",
    );
    const { outcome } = await runPlanning([proposed]).planned;
    expect(outcome).toEqual({
      kind: "plan",
      title: plan.title,
      steps: plan.steps,
      setup: [],
      captions: [],
      consequentialSteps: [2],
      origins: ["https://example.com", "https://docs.example.com", "https://app.example.org"],
      message: "Here is the plan.",
    });
  });
  it("takes setup steps with the plan, and sends back a plan whose setup and steps pass the bound", async () => {
    const setup = ["Sign in to the app", "Sign in to Instagram"];
    const long = proposal({ ...plan, setup: Array.from({ length: 29 }, () => "Sign in") });
    const { model, planned } = runPlanning([long, proposal({ ...plan, setup })]);
    await expect(planned).resolves.toMatchObject({
      outcome: { kind: "plan", setup, steps: plan.steps, consequentialSteps: [] },
    });
    const answer = model.histories[1]?.at(-1);
    expect(answer?.content).toContain("setup: 30 steps at most, setup included");
    // The planner hears what setup is for.
    expect(model.histories[0]?.[0]?.content).toContain("put it in setup");
  });
  it("takes a caption per step, best effort: never a reason to send the plan back", async () => {
    const long = "x".repeat(170);
    const captions = [null, ` ${long} `];
    const { model, planned } = runPlanning([proposal({ ...plan, captions })]);
    // One turn: a caption too long is cut to 160 characters, and a missing one is empty.
    await expect(planned).resolves.toMatchObject({
      outcome: { kind: "plan", steps: plan.steps, captions: ["", "x".repeat(160)] },
    });
    expect(model.histories).toHaveLength(1);
    // The planner hears what a caption is for, and to keep the user's own word for word.
    expect(model.histories[0]?.[0]?.content).toContain("Write captions: one per step");
    expect(model.histories[0]?.[0]?.content).toContain("Keep any captions the user gave");
    // A list that does not match the steps names no step, so the plan has none.
    for (const unmatched of [["Only one"], "Not a list", plan.steps.map(() => "")]) {
      const other = runPlanning([proposal({ ...plan, captions: unmatched })]);
      await expect(other.planned).resolves.toMatchObject({ outcome: { captions: [] } });
    }
  });
  it("sends a rejected plan back with the reason and takes the corrected one", async () => {
    const long = proposal({ ...plan, steps: ["Open settings", "x".repeat(1001)] });
    const { model, planned } = runPlanning([long, proposal(plan)]);
    await expect(planned).resolves.toMatchObject({ outcome: { kind: "plan", steps: plan.steps } });
    const answer = model.histories[1]?.at(-1);
    if (answer?.role !== "tool") throw new Error("The rejected plan was not answered");
    expect(answer).toMatchObject({
      toolCallId: long.message.toolCalls?.[0]?.id,
      name: "submit_plan",
    });
    expect(answer.content).toContain("steps[1]: 1,001 characters, limit 1,000");
  });
  it("gives up on empty text, unknown calls, invalid plans and invalid sites after two corrections", async () => {
    const malformed = proposal(plan);
    const [malformedCall] = malformed.message.toolCalls ?? [];
    if (malformedCall) malformedCall.arguments = '{"title":';
    const tooMany = Array.from({ length: 11 }, (_, index) => `site${index}.example.net`);
    const rejected: [string, Turn, RunDraft, string][] = [
      ["empty text", say("   "), draft, "model-empty"],
      // Valid plan arguments, so only the tool name can reject it.
      ["a plan through a browser tool", turn("click", plan), draft, "model-unknown-tool"],
      [
        "a plan without a title",
        proposal({ steps: plan.steps, sites: [] }),
        draft,
        "model-plan-rejected",
      ],
      [
        "an extra plan field",
        proposal({ ...plan, script: "alert(1)" }),
        draft,
        "model-plan-rejected",
      ],
      [
        "a non-web site",
        proposal({ ...plan, sites: ["ftp://files.example.com"] }),
        draft,
        "model-plan-rejected",
      ],
      [
        "a site with credentials",
        proposal({ ...plan, sites: ["user:pw@example.org"] }),
        draft,
        "model-plan-rejected",
      ],
      [
        "a wildcard site",
        proposal({ ...plan, sites: ["*.example.org"] }),
        draft,
        "model-plan-rejected",
      ],
      [
        "more than 12 origins",
        proposal({ ...plan, sites: tooMany }),
        { ...draft, allowedOrigins: ["https://example.com", "https://example.org"] },
        "model-plan-rejected",
      ],
      ["malformed arguments", malformed, draft, "model-bad-arguments"],
    ];
    for (const [label, rejectedTurn, runDraft, code] of rejected) {
      // Empty text has nothing to answer, so nothing to correct.
      const turns =
        label === "empty text"
          ? [rejectedTurn]
          : [rejectedTurn, structuredClone(rejectedTurn), structuredClone(rejectedTurn)];
      const calls = turns.length;
      const { model, planned } = runPlanning(turns, { draft: runDraft });
      await expect(planned, label).rejects.toMatchObject({ code });
      expect(model.histories, label).toHaveLength(calls);
    }
    // One draft origin plus the same 11 sites is exactly the limit and still plans.
    const { outcome } = await runPlanning([proposal({ ...plan, sites: tooMany })]).planned;
    expect(outcome.kind === "plan" ? outcome.origins : []).toHaveLength(12);
  });
  it("shows the first of two plans in one turn and answers the other unrun", async () => {
    const twoPlans = proposal(plan);
    twoPlans.message.toolCalls?.push({
      id: crypto.randomUUID(),
      name: "submit_plan",
      arguments: JSON.stringify({ ...plan, title: "Another plan" }),
    });
    const { outcome, history } = await runPlanning([twoPlans]).planned;
    expect(outcome).toMatchObject({ kind: "plan", title: plan.title });
    const [shownPlan, other] = results(history);
    expect(shownPlan?.toolCallId).toBe(twoPlans.message.toolCalls?.[0]?.id);
    expect(other?.content).toContain("did not run");
  });
  it("adds the reply to the conversation after the plan it answers", async () => {
    const proposed = proposal(plan);
    const first = await runPlanning([proposed]).planned;
    const { model, planned } = runPlanning([say("Should it end on the billing page?")], {
      history: first.history,
      message: "Add the billing page",
    });
    await planned;
    const sent = model.histories[0] ?? [];
    expect(sent.at(-3)).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: proposed.message.toolCalls?.[0]?.id, name: "submit_plan" }],
    });
    expect(sent.at(-2)).toMatchObject({
      role: "tool",
      toolCallId: proposed.message.toolCalls?.[0]?.id,
      name: "submit_plan",
    });
    expect(sent.at(-1)).toEqual({ role: "user", content: "Add the billing page" });
  });
  it("asks through the ask tool with choices, and the answer comes next", async () => {
    const choices = ["The demo account", "My own account", "Not now"];
    const asked = turn("ask", { question: " Which account should it use? ", choices });
    const first = await runPlanning([asked]).planned;
    expect(first.outcome).toEqual({
      kind: "question",
      message: "Which account should it use?",
      choices,
    });
    const { model, planned } = runPlanning([proposal(plan)], {
      history: first.history,
      message: "The demo account",
    });
    await planned;
    const sent = model.histories[0] ?? [];
    expect(sent.at(-2)).toMatchObject({
      role: "tool",
      toolCallId: asked.message.toolCalls?.[0]?.id,
      name: "ask",
    });
    expect(sent.at(-1)).toEqual({ role: "user", content: "The demo account" });
  });
  it("keeps a question whose choices are unusable, and rejects an ask without a question", async () => {
    const question = "Which account should it use?";
    for (const [label, args] of [
      ["no choices", { question }],
      ["an empty list", { question, choices: [] }],
      ["one choice", { question, choices: ["Demo"] }],
      ["the same choice twice", { question, choices: ["Demo", "Demo"] }],
      ["five choices", { question, choices: ["A", "B", "C", "D", "E"] }],
      ["a long choice", { question, choices: ["Demo", "x".repeat(81)] }],
    ] as const) {
      const { outcome } = await runPlanning([turn("ask", args)]).planned;
      expect(outcome, label).toMatchObject({ kind: "question", message: question, choices: [] });
    }
    for (const [label, args] of [
      ["an empty question", { question: " ", choices: [] }],
      ["an extra field", { question, choices: [], step: 1 }],
    ] as const)
      await expect(
        runPlanning([turn("ask", args), turn("ask", args), turn("ask", args)]).planned,
        label,
      ).rejects.toMatchObject({ code: "model-plan-rejected" });
  });
  it("reports a reply cut off at the output cap", async () => {
    await expect(
      runPlanning([proposal(plan, "Here is")].map((cut) => ({ ...cut, finishReason: "length" })))
        .planned,
    ).rejects.toThrow("model-output-limit");
  });
});

describe("steps the person reserved", () => {
  const manual = { manualSteps: [1], stepCount: 1 };
  const done = turn("done", { message: "Finished." });

  it("hands over before approval and never runs a repeated call for the person's step", async () => {
    const state = setup(
      [
        turn("click", { ref, step: 1, completedStep: 1 }),
        turn("scroll", { direction: "down", step: 1 }),
        done,
      ],
      [],
      RISKY,
    );
    const progress = vi.fn(() => Promise.resolve());
    const { handoff, acting } = state.options;
    handoff.mockImplementationOnce(() => {
      state.driver.snapshot.mockResolvedValue({ ...state.page, text: "New page" });
      return Promise.resolve();
    });
    const takeControlNote = vi
      .fn<() => string | undefined>()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce("I changed it. private-password");
    const completed = vi.fn(() => Promise.resolve());
    await runGoal({ ...state.options, ...manual, progress, completed, takeControlNote });
    expect(completed).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledExactlyOnceWith(1);
    expect(progress).toHaveBeenCalledBefore(handoff);
    expect(handoff).toHaveBeenCalledExactlyOnceWith("", { kind: "manual-step" });
    expect(state.driver.invalidateSnapshot).toHaveBeenCalledOnce();
    expect(state.approve).not.toHaveBeenCalled();
    expect(acting).not.toHaveBeenCalled();
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(state.driver.scroll).not.toHaveBeenCalled();
    expect(state.histories[0]?.[1]?.content).toContain("this stage: 1");
    const [first, repeated] = results(state.histories.at(-1));
    expect(JSON.parse(first?.content ?? "null")).toMatchObject({
      actionPerformed: false,
      outcome: "declined",
      takeoverNote: "I changed it. [redacted]",
    });
    expect(first?.content).toContain("step 1");
    expect(results(state.histories[1])[0]?.content).toContain("New page");
    expect(repeated?.content).toContain("declined");
  });

  it("discards an account call past the person's step and resumes with the new page", async () => {
    const state = setup([]);
    const fresh = crypto.randomUUID();
    let version = 0;
    state.options.handoff.mockImplementationOnce(() => {
      version += 1;
      state.driver.snapshot.mockResolvedValue({
        ...state.page,
        controls: [{ ...state.page.controls[0], ref: fresh }],
      });
      return Promise.resolve();
    });
    const next = vi
      .fn<NextDecision>()
      .mockResolvedValueOnce({ kind: "tool", id: "old", step: 2, tool: { kind: "click", ref } })
      .mockResolvedValueOnce({
        kind: "tool",
        id: "new",
        step: 2,
        tool: { kind: "click", ref: fresh },
      })
      .mockResolvedValueOnce({ kind: "done", message: "Finished." });
    const decide = scripted(next);
    const progress = vi.fn(() => Promise.resolve());
    const takeControlNote = vi
      .fn<() => string | undefined>()
      .mockReturnValueOnce("x".repeat(DECLINE_NOTE_MAX) + "Already signed in.");
    await runGoal({
      ...state.options,
      decide,
      manualSteps: [1],
      stepCount: 2,
      progress,
      takeControlNote,
      controlVersion: () => version,
    });
    expect(progress.mock.calls).toEqual([[1], [2]]);
    expect(state.driver.click).toHaveBeenCalledExactlyOnceWith(fresh, false);
    expect(next.mock.calls[0]?.[2]).toHaveLength(DECLINE_NOTE_MAX);
    expect(next.mock.calls[0]?.[2]).toContain("Already signed in.");
    expect(next.mock.calls[0]?.[2]).toContain("this stage: 1");
    expect(next.mock.calls[1]).toMatchObject([
      { controls: [{ ref: fresh }] },
      { id: "old", outcome: "declined" },
      undefined,
    ]);
    expect(next.mock.calls[1]?.[1]?.note).toContain("step 1");
  });

  it("refuses missing and out-of-range action steps, then hands over each skipped step on done", async () => {
    const state = setup([
      turn("fill", { ref, text: "Skip" }),
      turn("open_tab", { url: "https://example.com", step: 3 }),
      done,
    ]);
    const progress = vi.fn(() => Promise.resolve());
    let version = 0;
    state.options.handoff.mockImplementation(() => {
      version += 1;
      return Promise.resolve();
    });
    await expect(
      runGoal({
        ...state.options,
        manualSteps: [1, 2],
        stepCount: 2,
        progress,
        controlVersion: () => version,
      }),
    ).resolves.toBe("Finished.");
    expect(state.driver.fill).not.toHaveBeenCalled();
    expect(state.driver.openTab).not.toHaveBeenCalled();
    expect(progress.mock.calls).toEqual([[1], [2]]);
    expect(state.options.handoff).toHaveBeenCalledTimes(2);
    for (const result of results(state.histories.at(-1))) {
      expect(result.content).toContain("declined");
      expect(result.content).toContain("step number (1 to 2)");
    }
  });

  it("keeps a verified result but discards a handoff overtaken during the progress update", async () => {
    const state = setup([
      turn("handoff", {
        blocker: "control-unavailable",
        step: 2,
        completedStep: 1,
        message: "Your turn.",
      }),
      done,
    ]);
    let version = 0;
    const completed = vi.fn(() => Promise.resolve());
    const progress = vi
      .fn(() => Promise.resolve())
      .mockImplementationOnce(() => {
        version += 1;
        return Promise.resolve();
      });
    await runGoal({
      ...state.options,
      manualSteps: [2],
      stepCount: 2,
      completed,
      progress,
      controlVersion: () => version,
    });
    expect(completed).toHaveBeenCalledExactlyOnceWith(1);
    expect(progress.mock.calls).toEqual([[2], [2]]);
    expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith("", {
      kind: "manual-step",
      terminal: true,
    });
  });

  it("does not accept an early done when the agent skipped its own step", async () => {
    const state = setup([done]);
    await expect(
      runGoal({ ...state.options, manualSteps: [1], stepCount: 2 }),
    ).rejects.toMatchObject({ code: "model-invalid-response" });
    expect(state.options.handoff).toHaveBeenCalledOnce();
  });

  it("stops between handoffs without marking the next step active", async () => {
    const state = setup([]);
    const stop = new AbortController();
    state.options.handoff.mockImplementationOnce(() => {
      stop.abort(new Error("agent-stopped"));
      return Promise.resolve();
    });
    const decide = scripted(() => Promise.resolve({ kind: "done", message: "Finished." }));
    const progress = vi.fn(() => Promise.resolve());
    await expect(
      runGoal({
        ...state.options,
        decide,
        manualSteps: [1, 2],
        stepCount: 2,
        progress,
        signal: stop.signal,
      }),
    ).rejects.toThrow("agent-stopped");
    expect(progress).toHaveBeenCalledExactlyOnceWith(1);
    expect(state.options.handoff).toHaveBeenCalledOnce();
  });
});

describe("repeated navigation", () => {
  it("declines the home and channels cycle despite fresh refs and changing page text", async () => {
    const clicks = Array.from({ length: 6 }, () => crypto.randomUUID());
    const state = setup([
      ...clicks.map((ref) => turn("click", { ref, step: 1 })),
      turn("done", { message: "Checked.", completedStep: 1 }),
    ]);
    for (const [index, id] of clicks.entries()) {
      const channels = index % 2 === 1;
      state.driver.snapshot.mockResolvedValueOnce({
        ...state.page,
        url: channels ? "https://example.com/channels" : "https://example.com/",
        text: `Unread messages: ${index}`,
        controls: [
          {
            ref: id,
            role: "link",
            kind: "click",
            name: channels ? "Home" : "Channels",
            href: null,
          },
        ],
      });
    }
    const completed = vi.fn(() => Promise.resolve());
    await runGoal({ ...state.options, completed });
    expect(state.driver.click.mock.calls.map(([id]) => id)).toEqual(clicks.slice(0, 4));
    // The agent hears about the cycle and keeps going: the person is not called.
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(completed).toHaveBeenCalledExactlyOnceWith(1);
    const history = results(state.histories.at(-1));
    expect(history[0]?.content).toContain("Channels");
    expect(history[0]?.content).not.toContain(clicks[1] ?? "");
    expect(history[4]?.content).toContain("declined");
    expect(history[4]?.content).toContain("cycle");
    expect(history[5]?.content).toContain("declined");
  });

  it("does not click again after a declined repeat, even after a page read", async () => {
    const click = turn("click", { ref, step: 1 });
    const state = setup([
      click,
      click,
      click,
      turn("observe", {}),
      click,
      turn("done", { message: "Finished." }),
    ]);
    await runGoal(state.options);
    expect(state.driver.click).toHaveBeenCalledTimes(2);
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(results(state.histories.at(-1)).at(-1)?.content).toContain("cycle");
  });

  it("allows a different decision after declining a third pass without calling for help", async () => {
    const state = setup([]);
    const a = "https://example.com/channels";
    const b = "https://example.com/";
    const next = vi.fn<NextDecision>();
    for (const [id, url] of [a, b, a, b, a, "https://example.com/connection"].entries())
      next.mockResolvedValueOnce({
        kind: "tool",
        id: String(id),
        step: 1,
        tool: { kind: "navigate", url },
      });
    next.mockResolvedValueOnce({ kind: "done", message: "Verified" });
    await runGoal({
      ...state.options,
      decide: scripted(next),
    });
    expect(next.mock.calls[5]?.[1]).toMatchObject({ outcome: "declined" });
    expect(state.driver.navigate.mock.calls.map(([url]) => url)).toEqual([
      a,
      b,
      a,
      b,
      "https://example.com/connection",
    ]);
    expect(state.options.handoff).not.toHaveBeenCalled();
  });

  it("allows Next on changing pages and starts a new history for the next plan step", async () => {
    const state = setup(
      [
        ...Array.from({ length: 7 }, (_, i) => turn("click", { ref, step: i < 5 ? 1 : 2 })),
        turn("done", { message: "Checked." }),
      ],
      [],
      "Next",
    );
    for (const number of [1, 2, 3, 4, 4, 4, 4])
      state.driver.snapshot.mockResolvedValueOnce({ ...state.page, text: `Page ${number}` });
    await runGoal(state.options);
    expect(state.driver.click).toHaveBeenCalledTimes(7);
    expect(state.options.handoff).not.toHaveBeenCalled();
  });
});

describe("goal loop", () => {
  it("keeps a compact receipt for the verified tab when the other page replaces it", async () => {
    const url = "https://example.com/account";
    const state = setup([
      turn("open_tab", { url, step: 1 }),
      turn("switch_tab", { tab: 1, step: 2, completedStep: 1 }),
      turn("done", { message: "Back at the start.", completedStep: 2 }),
    ]);
    const tabs = [
      { tab: 1, title: "App", url: state.page.url, current: false },
      { tab: 2, title: "Account", url, current: true },
    ];
    state.driver.snapshot
      .mockResolvedValueOnce(state.page)
      .mockResolvedValueOnce({ ...state.page, url, tabs, text: "Signed in to the test account" })
      .mockResolvedValueOnce({
        ...state.page,
        tabs: tabs.map((tab) => ({ ...tab, current: !tab.current })),
      });
    await runGoal(state.options);
    const [opened, back] = results(state.histories.at(-1));
    expect(JSON.parse(opened?.content ?? "null")).toMatchObject({ currentTab: 2, observedAt: url });
    expect(opened?.content).not.toContain("Signed in");
    expect(JSON.parse(back?.content ?? "null")).toMatchObject({
      currentTab: 1,
      observedAt: state.page.url,
    });
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.options.handoff).not.toHaveBeenCalled();
  });

  it("switches to a listed tab without approval and refuses a tab the page did not list", async () => {
    const state = setup([
      turn("switch_tab", { tab: 2, step: 1 }),
      turn("done", { message: "The result is visible." }),
    ]);
    const tabs = [
      { tab: 1, title: "App", url: "https://example.com/", current: true },
      { tab: 2, title: "Sign in", url: "https://example.com/login", current: false },
    ];
    state.driver.snapshot.mockResolvedValue({
      ...state.page,
      controls: [...state.page.controls],
      tabs,
    });
    expect(await runGoal(state.options)).toBe("The result is visible.");
    expect(state.driver.switchTab).toHaveBeenCalledWith(2);
    expect(state.approve).not.toHaveBeenCalled();

    const unlisted = setup([
      turn("switch_tab", { tab: 2 }),
      turn("done", { message: "Only one tab." }),
    ]);
    await expect(runGoal(unlisted.options)).resolves.toBe("Only one tab.");
    expect(unlisted.driver.switchTab).not.toHaveBeenCalled();
    expect(results(unlisted.histories.at(-1))[0]?.content).toContain(
      "There is no tab 2. The page lists no other tabs.",
    );
  });

  it.each(["navigate", "open_tab"] as const)(
    "offers strict-compatible URLs for %s and rejects malformed values before driving",
    async (tool) => {
      const url = "https://example.com/login";
      const state = setup([
        turn(tool, { url: "not a URL" }),
        turn(tool, { url, step: 1 }),
        turn("done", { message: "The login is visible." }),
      ]);
      const progress = vi.fn();
      await expect(runGoal({ ...state.options, progress })).resolves.toBe("The login is visible.");
      const offered = state.model.offered[0]?.find(({ name }) => name === tool);
      expect(offered?.inputSchema.properties?.url).toEqual({ type: "string", maxLength: 2000 });
      const action = tool === "navigate" ? state.driver.navigate : state.driver.openTab;
      expect(action).toHaveBeenCalledExactlyOnceWith(url);
      expect(progress).toHaveBeenCalledExactlyOnceWith(1);
      expect(state.approve).not.toHaveBeenCalled();
    },
  );

  it("ignores a stale request for help when the consent tab arrived during the decision", async () => {
    const state = setup(
      [
        turn("click", { ref, step: 2 }),
        turn("handoff", {
          blocker: "control-unavailable",
          message: "Open the authorization tab.",
          step: 2,
        }),
        turn("click", { ref, step: 3, completedStep: 2 }),
        turn("done", { message: "Connected.", completedStep: 3 }),
      ],
      [],
      "Connect",
      [3],
    );
    const tabs = [
      { tab: 1, title: "App", url: state.page.url, current: false },
      { tab: 2, title: "App", url: state.page.url, current: true },
    ];
    const consent = {
      ...state.page,
      tabs,
      text: "Permission",
      controls: [{ ...state.page.controls[0], name: "Allow" }],
    };
    state.driver.snapshot
      .mockResolvedValueOnce(state.page)
      .mockResolvedValueOnce(state.page)
      .mockResolvedValueOnce(consent)
      .mockResolvedValueOnce({ ...consent, text: "Connected" });
    const driver: AgentBrowserDriver = {
      ...state.driver,
      get pendingTab() {
        return state.driver.snapshot.mock.calls.length === 2 ? "opened" : undefined;
      },
      get currentTabId() {
        return state.driver.snapshot.mock.calls.length > 2 ? 2 : 1;
      },
    };
    await expect(runGoal({ ...state.options, driver })).resolves.toBe("Connected.");
    expect(state.driver.click).toHaveBeenCalledTimes(2);
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(state.approve).not.toHaveBeenCalled();
    expect(JSON.parse(results(state.histories.at(-1)).at(-1)?.content ?? "null")).toMatchObject({
      currentTab: 2,
      clicked: "Allow",
    });
  });

  it("does not ask again or replay Connect on the stale opener after a tab handoff", async () => {
    const state = setup(
      [
        turn("click", { ref, step: 2 }),
        turn("handoff", { blocker: "control-unavailable", message: "Check the new tab.", step: 2 }),
        turn("click", { ref, step: 2 }),
        turn("click", { ref, step: 2 }),
        turn("done", { message: "Checked the new tab." }),
      ],
      [],
      "Connect",
    );
    state.driver.snapshot
      .mockResolvedValueOnce(state.page)
      .mockRejectedValueOnce(new ProofError("other-tab"));
    await expect(runGoal(state.options)).resolves.toBe("Checked the new tab.");
    expect(state.options.handoff).toHaveBeenCalledOnce();
    expect(state.driver.click).toHaveBeenCalledOnce();
    for (const result of results(state.histories.at(-1)).slice(-2))
      expect(result.content).toContain("already opened a tab");
    expect(state.approve).not.toHaveBeenCalled();
  });

  it("asks for a fresh read of a known tab without replaying open_tab", async () => {
    const state = setup([turn("done", { message: "The account is visible." })]);
    state.driver.snapshot.mockRejectedValueOnce(
      new ProofError("tab-read", undefined, 7, "snapshot"),
    );
    expect(await runGoal(state.options)).toBe("The account is visible.");
    expect(state.options.handoff).toHaveBeenCalledWith("", {
      kind: "tab-read",
      reason: "snapshot",
      tabId: 7,
    });
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
    expect(state.driver.openTab).not.toHaveBeenCalled();
  });

  it("protects an opener when the page read following the click needs a handoff", async () => {
    const state = setup(
      [
        turn("click", { ref, step: 1 }),
        turn("click", { ref, step: 2 }),
        turn("done", { message: "Checked the result." }),
      ],
      [],
      "Connect",
    );
    state.driver.snapshot
      .mockResolvedValueOnce({ ...state.page, controls: [...state.page.controls] })
      .mockRejectedValueOnce(new ProofError("tab-read", undefined, 1, "snapshot"));
    await runGoal(state.options);
    expect(state.options.handoff).toHaveBeenCalledOnce();
    expect(state.driver.click).toHaveBeenCalledOnce();
    expect(JSON.stringify(results(state.histories[2]))).toContain("already received a press");
  });

  it("hands a tab outside the plan to the person, then reads the page again", async () => {
    const state = setup([turn("done", { message: "The result is visible." })]);
    state.driver.snapshot
      .mockRejectedValueOnce(new ProofError("other-tab", "accounts.example"))
      .mockResolvedValue({ ...state.page, controls: [...state.page.controls] });
    expect(await runGoal(state.options)).toBe("The result is visible.");
    expect(state.options.handoff).toHaveBeenCalledWith("", {
      kind: "other-tab",
      site: "accounts.example",
    });
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
  });

  it("starts recording with the planning conversation but not its plan entries", async () => {
    const state = setup(
      [turn("done", { message: "The result is visible." })],
      [
        { role: "user", text: "Show the result" },
        { role: "agent", text: "Which account should the video use?" },
        { role: "user", text: "The demo account" },
        { role: "plan", title: "Old plan title", steps: ["Old step"] },
      ],
    );
    expect(await runGoal(state.options)).toBe("The result is visible.");
    const first = state.histories[0]?.find((message) => message.role === "user");
    if (typeof first?.content !== "string") throw new Error("No first user message");
    expect(JSON.parse(first.content)).toMatchObject({
      goal: draft.goal,
      approvedPlan: [{ step: 1, text: "Show result" }],
      conversation: [
        { from: "user", text: "Show the result" },
        { from: "agent", text: "Which account should the video use?" },
        { from: "user", text: "The demo account" },
      ],
    });
    expect(first.content).not.toContain("Old plan title");
    expect(first.content).not.toContain("Old step");
  });
  it.each(["missing", "unreadable"])(
    "ends setup with %s evidence without a handoff or recording decision",
    async (reason) => {
      const state = setup([turn("observe", { step: 1 }), turn("end_setup", { step: 1, reason })]);
      const decide = ownKeyLoop({
        provider: state.model.provider,
        draft,
        plan: ["Show result"],
        consequentialSteps: [],
        setup: ["Check the required item. If missing or unreadable, end without recording."],
        stage: { kind: "setup" },
        conversation: [],
        logins: [],
        runId: "run-1",
        turns: MAX_RUN_TURNS,
        seesImages: true,
      });
      const completed = vi.fn<() => Promise<void>>();
      await expect(
        runGoal({ ...state.options, decide, completed, preparing: true, stepCount: 1 }),
      ).rejects.toMatchObject({ code: `agent-setup-${reason}` });
      expect(completed).not.toHaveBeenCalled();
      expect(state.options.handoff).not.toHaveBeenCalled();
      expect(state.driver.click).not.toHaveBeenCalled();
      expect(state.histories).toHaveLength(2);
      expect(state.model.offered[1]?.map(({ name }) => name)).toContain("end_setup");
    },
  );

  it("does only the setup steps first, all marked, then the steps with what the setup said", async () => {
    const setupSteps = ["Sign in to the app"];
    const state = setup(
      [
        turn("click", { ref, step: 1 }),
        turn("done", { message: "Signed in." }),
        turn("done", { message: "The result is visible." }),
      ],
      [],
      "Log in",
    );
    const loop = (stage: RunStage) =>
      ownKeyLoop({
        provider: state.model.provider,
        draft,
        plan: ["Show result"],
        consequentialSteps: [],
        setup: setupSteps,
        stage,
        conversation: [],
        logins: [{ site: "https://example.com", account: "ana@example.com" }],
        runId: "run-1",
        turns: MAX_RUN_TURNS,
        seesImages: true,
      });
    const report = await runGoal({
      ...state.options,
      decide: loop({ kind: "setup" }),
      consequentialSteps: [1],
    });
    expect(report).toBe("Signed in.");
    await runGoal({ ...state.options, decide: loop({ kind: "steps", setupReport: report }) });
    const task = (index: number): unknown => {
      const first = state.histories[index]?.find((message) => message.role === "user");
      if (typeof first?.content !== "string") throw new Error("No task message");
      return JSON.parse(first.content);
    };
    expect(task(0)).toMatchObject({
      stage: SETUP_STAGE_RULE,
      setupSteps: [{ step: 1, text: "Sign in to the app", consequential: true }],
      recordedAfterSetup: ["Show result"],
      logins: [{ site: "https://example.com", account: "ana@example.com" }],
    });
    expect(task(0)).not.toHaveProperty("approvedPlan");
    expect(task(2)).toMatchObject({
      approvedPlan: [{ step: 1, text: "Show result" }],
      setupDone: SETUP_DONE,
      setupReport: "Signed in.",
    });
    expect(task(2)).not.toHaveProperty("setupSteps");
    expect(state.model.offered[2]?.map(({ name }) => name)).not.toContain("end_setup");
  });
  it("fills the password the person added for the page's site, and no other", async () => {
    const state = setup([
      turn("credential", { ref, step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    const given = new Set(["https://example.com"]);
    state.options.hasPassword = (origin) => given.has(origin);
    await expect(runGoal(state.options)).resolves.toBe("Signed in.");
    expect(state.options.fillCredential).toHaveBeenCalledWith(ref, "https://example.com");

    const elsewhere = setup([
      turn("credential", { ref, step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    elsewhere.options.hasPassword = (origin) => origin === "https://docs.example.com";
    await runGoal(elsewhere.options);
    expect(elsewhere.options.fillCredential).not.toHaveBeenCalled();
    expect(elsewhere.options.handoff).toHaveBeenCalledExactlyOnceWith("", {
      kind: "agent-help",
      blocker: "login-required",
    });
  });
  it("reads a login form again when its password field changed before typing", async () => {
    const fresh = crypto.randomUUID();
    const state = setup([
      turn("credential", { ref, step: 1 }),
      turn("credential", { ref: fresh, step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    const field = (id: string) => ({
      ...state.page,
      controls: [
        { ref: id, role: "textbox", kind: "password" as const, name: "Password", href: null },
      ],
    });
    state.driver.snapshot
      .mockResolvedValueOnce(field(ref))
      .mockResolvedValueOnce(field(fresh))
      .mockResolvedValue(state.page);
    state.options.hasPassword = () => true;
    state.options.hadPassword = () => true;
    state.options.fillCredential.mockRejectedValueOnce(new ProofError("stale"));
    const outcomes: string[] = [];
    await runGoal({ ...state.options, step: logging(outcomes) });
    expect(outcomes.filter((o) => o.startsWith("credential:"))).toEqual([
      "credential:declined",
      "credential:ok",
    ]);
    expect(state.options.fillCredential.mock.calls.map(([id]) => id)).toEqual([ref, fresh]);
    expect(state.options.handoff).not.toHaveBeenCalled();
  });
  it("submits a password the browser filled itself, once, then gives the sign-in to the person", async () => {
    const state = setup([
      turn("credential", { ref, step: 1 }),
      turn("credential", { ref, step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    state.driver.passwordFilled.mockResolvedValue(true);
    await runGoal(state.options);
    expect(state.options.fillCredential).not.toHaveBeenCalled();
    expect(state.driver.passwordFilled).toHaveBeenCalledExactlyOnceWith(ref);
    expect(results(state.histories[1]).at(-1)?.content).toContain("browser already filled");
    // Asked again, the site most likely refused it: the person signs in.
    expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith("", {
      kind: "agent-help",
      blocker: "login-required",
    });
  });
  it("tells the agent its password fill is spent once, then gives the sign-in to the person", async () => {
    const state = setup([
      turn("credential", { ref, step: 1 }),
      turn("credential", { ref, step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    state.options.hasPassword = () => false;
    state.options.hadPassword = () => true;
    await runGoal(state.options);
    expect(state.options.fillCredential).not.toHaveBeenCalled();
    expect(results(state.histories[1]).at(-1)?.content).toContain("already filled once");
    expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith("", {
      kind: "agent-help",
      blocker: "login-required",
    });
  });
  it("checks the approved candidate on a fresh page instead of asking the user to read it", async () => {
    const fresh = crypto.randomUUID();
    const state = setup([
      turn("handoff", { step: 1, blocker: "control-unavailable", message: "Check the reply." }),
      turn("click", { step: 1, ref: fresh }),
      turn("done", { completedStep: 1, message: "Reply verified." }),
    ]);
    state.driver.snapshot
      .mockResolvedValueOnce(state.page)
      .mockResolvedValueOnce({
        ...state.page,
        controls: [{ ...state.page.controls[0], ref: fresh }],
      })
      .mockResolvedValue({ ...state.page, text: "Customer: Hi. Hello, how can I help? AI" });
    await expect(runGoal(state.options)).resolves.toBe("Reply verified.");
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.click).toHaveBeenCalledExactlyOnceWith(fresh, false);
    const check = results(state.histories[1])[0]?.content;
    expect(check).toContain("Verify");
    expect(check).not.toContain("userMessage");
  });

  it("keeps the run recoverable when a check is still blocked on the same page after resume", async () => {
    const help = () =>
      turn("handoff", { step: 1, blocker: "outcome-unknown", message: "Show the missing reply." });
    const state = setup([
      help(),
      help(),
      help(),
      help(),
      turn("done", { message: "Reply verified." }),
    ]);
    let version = 0;
    state.options.handoff.mockImplementation(() => {
      if (++version === 2)
        state.driver.snapshot.mockResolvedValue({ ...state.page, text: "Reply from AI" });
      return Promise.resolve();
    });
    await expect(runGoal({ ...state.options, controlVersion: () => version })).resolves.toBe(
      "Reply verified.",
    );
    expect(state.options.handoff).toHaveBeenCalledTimes(2);
    expect(state.driver.click).not.toHaveBeenCalled();
    const receipts = results(state.histories.at(-1)).map(({ content }): unknown =>
      JSON.parse(content),
    );
    expect(receipts).toMatchObject([
      { outcome: "declined" },
      { outcome: "ok", actionPerformed: false },
      { outcome: "declined" },
      { outcome: "ok", page: { text: "Reply from AI" } },
    ]);
  });

  it("gives a new control turn its own stale-ref check without replaying either click", async () => {
    const fresh = crypto.randomUUID();
    const state = setup([
      turn("click", { ref: crypto.randomUUID(), step: 1 }),
      turn("click", { ref, step: 1 }),
      turn("click", { ref: fresh, step: 1 }),
      turn("done", { message: "Read." }),
    ]);
    let version = 0;
    state.driver.snapshot.mockResolvedValueOnce(state.page).mockImplementation(() => {
      version = 1;
      return Promise.resolve({
        ...state.page,
        controls: [{ ...state.page.controls[0], ref: fresh }],
      });
    });
    await runGoal({ ...state.options, controlVersion: () => version });
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(state.driver.click).toHaveBeenCalledExactlyOnceWith(fresh, false);
  });

  it("reads a handoff update on the fresh page and recovers from an empty decision without replay", async () => {
    const state = setup([
      turn("click", { ref, step: 1 }),
      turn("handoff", { blocker: "account-unverified", message: "Check the account.", step: 1 }),
      turn("handoff", {
        blocker: "account-unverified",
        message: "Check the account in the popup.",
        step: 1,
      }),
      say(""),
      turn("done", { message: "Connection verified." }),
    ]);
    const note = vi.fn<() => string | undefined>().mockReturnValue(undefined);
    state.options.handoff.mockImplementationOnce(() => {
      state.driver.snapshot.mockResolvedValue({ ...state.page, text: "Account connected" });
      note.mockReturnValueOnce("I already connected the account.");
      return Promise.resolve();
    });
    await expect(runGoal({ ...state.options, takeControlNote: note })).resolves.toBe(
      "Connection verified.",
    );
    expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith(
      "Check the account in the popup.",
      {
        kind: "agent-help",
        blocker: "account-unverified",
      },
    );
    expect(state.histories).toHaveLength(5);
    expect(JSON.stringify(results(state.histories[3]))).toContain(
      "I already connected the account.",
    );
    expect(JSON.stringify(results(state.histories[3]))).toContain("Account connected");
    expect(state.driver.click).toHaveBeenCalledOnce();
  });

  it("stops after two empty decisions in a row", async () => {
    const state = setup([say(""), say("")]);
    await expect(runGoal(state.options)).rejects.toThrow("model-empty");
    expect(state.histories).toHaveLength(2);
    expect(state.driver.click).not.toHaveBeenCalled();
  });

  it("hands a sign-in to the person when the run has no password for its site", async () => {
    const field = { ref, role: "textbox", kind: "password", name: "Password", href: null } as const;
    const signIn = (replies: Reply[]) => {
      const state = setup(replies);
      state.driver.snapshot.mockResolvedValue({ ...state.page, controls: [field] });
      return state;
    };
    // The agent tries the credential tool anyway: the person gets control, and nothing is filled.
    const tried = signIn([
      turn("credential", { ref, step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    await expect(runGoal(tried.options)).resolves.toBe("Signed in.");
    expect(tried.options.handoff).toHaveBeenCalledWith("", {
      kind: "password",
      site: "example.com",
    });
    expect(tried.options.fillCredential).not.toHaveBeenCalled();
    // The tool result says it did not run, so the agent reads the page again.
    expect(JSON.stringify(results(tried.histories.at(-1)))).toContain("declined");

    // The agent hands off on its own: the notice still names the missing password.
    const asked = signIn([
      turn("handoff", { blocker: "login-required", message: "Please sign in.", step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    await runGoal(asked.options);
    expect(asked.options.handoff).toHaveBeenCalledWith("Please sign in.", {
      kind: "password",
      site: "example.com",
    });

    // The page has a password field but the agent is asking about a different action.
    const approval = signIn([
      turn("handoff", { blocker: "approval", message: "Review this action.", step: 1 }),
      turn("done", { message: "Skipped." }),
    ]);
    await runGoal(approval.options);
    expect(approval.options.handoff).toHaveBeenCalledWith("Review this action.", {
      kind: "agent-help",
      blocker: "approval",
    });

    // A run that had a password for the site may have a wrong one: no notice that it has none.
    const used = signIn([
      turn("handoff", { blocker: "login-required", message: "The password was refused.", step: 1 }),
      turn("done", { message: "Signed in." }),
    ]);
    used.options.hadPassword = (origin) => origin === "https://example.com";
    await runGoal(used.options);
    expect(used.options.handoff).toHaveBeenCalledWith("The password was refused.", {
      kind: "agent-help",
      blocker: "login-required",
    });
  });
  it("asks before a consequential click on an unmarked step, refreshes after it and keeps credentials out of model input", async () => {
    const state = setup(
      [turn("click", { ref, step: 1 }), turn("done", { message: "The result is visible." })],
      [],
      RISKY,
    );
    let consent: ((answer: ApprovalAnswer) => void) | undefined;
    state.approve.mockImplementationOnce(
      () =>
        new Promise<ApprovalAnswer>((resolve) => {
          consent = resolve;
        }),
    );
    const result = runGoal(state.options);
    await vi.waitFor(() => expect(state.approve).toHaveBeenCalledOnce());
    expect(state.driver.click).not.toHaveBeenCalled();
    if (!consent) throw new Error("No pending test approval");
    consent({ approved: true });
    expect(await result).toBe("The result is visible.");
    expect(state.driver.click).toHaveBeenCalledWith(ref, true);
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(state.histories)).not.toContain("private-password");
    expect(JSON.stringify(state.histories)).not.toContain("document-1");
  });
  it("does a click, a typed value and a page change of the plan without asking", async () => {
    const state = setup([
      turn("click", { ref, step: 1 }),
      turn("fill", { ref, text: "ana@example.com", step: 1 }),
      turn("navigate", { url: "https://example.com/details", step: 1 }),
      turn("done", { message: "The result is visible." }),
    ]);
    await expect(runGoal(state.options)).resolves.toBe("The result is visible.");
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.click).toHaveBeenCalledWith(ref, false);
    expect(state.driver.fill).toHaveBeenCalledWith(ref, "ana@example.com");
    expect(state.driver.navigate).toHaveBeenCalledWith("https://example.com/details");
    // Each one shows as what the agent does now, the way an allowed action did.
    expect(state.options.acting.mock.calls.map(([, control]) => control)).toEqual([
      "Show result",
      "Show result",
      "https://example.com/details",
    ]);
  });
  it("runs a consequential click without asking on a step the plan marked", async () => {
    const state = setup(
      [turn("click", { ref, step: 1 }), turn("done", { message: "The project is gone." })],
      [],
      RISKY,
      [1],
    );
    await expect(runGoal(state.options)).resolves.toBe("The project is gone.");
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.click).toHaveBeenCalledWith(ref, true);
    // The model reads which steps the person allowed to act as them.
    expect(state.histories[0]?.[1]?.content).toContain('"consequential":true');
  });
  it.each([
    { marks: [1], asks: false },
    { marks: [], asks: true },
  ])(
    "asks before a consent page's Allow only on a step the plan did not mark: %j",
    async ({ marks, asks }) => {
      const state = setup(
        [turn("click", { ref, step: 1 }), turn("done", { message: "Connected." })],
        [],
        "Allow",
        marks,
      );
      await expect(runGoal(state.options)).resolves.toBe("Connected.");
      expect(state.approve).toHaveBeenCalledTimes(asks ? 1 : 0);
      expect(state.driver.click).toHaveBeenCalledWith(ref, true);
    },
  );
  it.each(["Accept all", "Allow all cookies", "Continue", "Next"])(
    "never asks before a click on %j",
    async (name) => {
      const state = setup([turn("click", { ref }), turn("done", { message: "Done." })], [], name);
      await expect(runGoal(state.options)).resolves.toBe("Done.");
      expect(state.approve).not.toHaveBeenCalled();
      expect(state.driver.click).toHaveBeenCalledWith(ref, false);
    },
  );
  it("runs only the first of several tool calls and answers the rest unrun", async () => {
    const pair = turn("observe", {});
    const clickId = crypto.randomUUID();
    pair.message.toolCalls?.push({
      id: clickId,
      name: "click",
      arguments: JSON.stringify({ ref }),
    });
    const state = setup([pair, turn("done", { message: "The result is visible." })]);
    expect(await runGoal(state.options)).toBe("The result is visible.");
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.click).not.toHaveBeenCalled();
    const answered = results(state.histories[1]);
    expect(answered.map((message) => message.toolCallId)).toEqual([
      pair.message.toolCalls?.[0]?.id,
      clickId,
    ]);
    expect(answered[1]?.content).toContain("did not run");
  });
  it("ends at done and never runs a click sent in the same turn", async () => {
    const mixed = turn("done", { message: "Finished." });
    mixed.message.toolCalls?.push({
      id: crypto.randomUUID(),
      name: "click",
      arguments: JSON.stringify({ ref }),
    });
    const state = setup([mixed]);
    await expect(runGoal(state.options)).resolves.toBe("Finished.");
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.click).not.toHaveBeenCalled();
  });
  it("sends malformed, ill-typed or unknown calls back to the model without running them", async () => {
    const malformed = turn("click", { ref });
    const [call] = malformed.message.toolCalls ?? [];
    if (call) call.arguments = '{"ref":';
    for (const unusable of [
      malformed,
      turn("click", ["not", "an", "object"]),
      turn("click", { ref, kind: "navigate" }),
      turn("click", { ref, step: 1, script: "alert(1)" }),
      turn("run_javascript", { code: "alert(1)" }),
      turn("press_key", { key: "v", modifiers: ["Mod"], step: 1 }),
      turn("done", { message: "" }),
    ]) {
      const state = setup([unusable, turn("done", { message: "Done." })]);
      const label = unusable.message.toolCalls?.[0]?.arguments ?? "";
      await expect(runGoal(state.options), label).resolves.toBe("Done.");
      const [answer] = results(state.histories[1]);
      expect(answer?.toolCallId, label).toBe(unusable.message.toolCalls?.[0]?.id);
      expect(answer?.content, label).not.toContain('"actionPerformed":true');
      expect(state.approve, label).not.toHaveBeenCalled();
      expect(state.driver.click, label).not.toHaveBeenCalled();
    }
  });
  it("never executes a denied action, an unknown ref or an unapproved site", async () => {
    const denied = setup(
      [turn("click", { ref }), turn("done", { message: "The user took over." })],
      [],
      RISKY,
    );
    denied.approve.mockResolvedValueOnce({ approved: false });
    await runGoal(denied.options);
    expect(denied.driver.click).not.toHaveBeenCalled();
    for (const call of [
      turn("click", { ref: crypto.randomUUID() }),
      turn("navigate", { url: "https://unapproved.example" }),
    ]) {
      const state = setup([call]);
      await expect(runGoal(state.options)).rejects.toThrow();
      expect(state.approve).not.toHaveBeenCalled();
      expect(state.driver.click).not.toHaveBeenCalled();
      expect(state.driver.navigate).not.toHaveBeenCalled();
    }
  });
  it("refuses a truncated turn before any tool can mutate the browser", async () => {
    const state = setup([turn("click", { ref }, { finishReason: "length" }), say("")]);
    await expect(runGoal(state.options)).rejects.toThrow("model-output-limit");
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(state.approve).not.toHaveBeenCalled();
  });
  it("discards a model action prepared before human takeover and reads a fresh page", async () => {
    let revision = 0;
    const state = setup([
      () => {
        revision += 1;
        return turn("click", { ref });
      },
      turn("done", { message: "The user finished the step." }),
    ]);
    await expect(runGoal({ ...state.options, controlVersion: () => revision })).resolves.toBe(
      "The user finished the step.",
    );
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
  });
  it("declines the pending scroll when the person takes over during the plan-step update", async () => {
    const scroll = turn("scroll", { direction: "down", step: 1 });
    const state = setup([scroll, turn("done", { message: "The person took over." })]);
    let revision = 0;
    await expect(
      runGoal({
        ...state.options,
        controlVersion: () => revision,
        progress: () => {
          revision += 1;
          return Promise.resolve();
        },
      }),
    ).resolves.toBe("The person took over.");
    expect(state.driver.scroll).not.toHaveBeenCalled();
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
    const [receipt] = results(state.histories[1]);
    expect(receipt?.toolCallId).toBe(scroll.message.toolCalls?.[0]?.id);
    expect(JSON.parse(receipt?.content ?? "null")).toMatchObject({
      outcome: "declined",
      actionPerformed: false,
    });
  });
  it("rechecks takeover after approval before starting an old click", async () => {
    const state = setup(
      [turn("click", { ref }), turn("done", { message: "The user handled it." })],
      [],
      RISKY,
    );
    let revision = 0;
    state.approve.mockImplementationOnce(() => {
      revision += 1;
      return Promise.resolve({ approved: true } as const);
    });
    await expect(runGoal({ ...state.options, controlVersion: () => revision })).resolves.toBe(
      "The user handled it.",
    );
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
  });
  /** A step that logs its outcome the way the journal does. */
  function logging(outcomes: string[], before?: (kind: string) => void) {
    return async <T>(
      kind: string,
      _label: string,
      action: () => Promise<T>,
      onError?: (error: ProofError) => string,
    ): Promise<T> => {
      before?.(kind);
      try {
        const value = await action();
        outcomes.push(`${kind}:ok`);
        return value;
      } catch (error) {
        outcomes.push(`${kind}:${onError?.(safeError(error)) ?? "failed"}`);
        throw error;
      }
    };
  }
  it("keeps an interrupted mutation uncertain, logs it as unsure and never replays it", async () => {
    const state = setup([
      turn("navigate", { url: "https://example.com/details" }),
      turn("done", { message: "The user checked the page." }),
    ]);
    let revision = 0;
    state.driver.navigate.mockImplementationOnce(() => {
      revision += 1;
      return Promise.reject(new Error("browser-interrupted"));
    });
    const outcomes: string[] = [];
    await expect(
      runGoal({ ...state.options, step: logging(outcomes), controlVersion: () => revision }),
    ).resolves.toBe("The user checked the page.");
    expect(state.driver.navigate).toHaveBeenCalledTimes(1);
    expect(outcomes).toContain("navigate:unknown");
    expect(JSON.stringify(state.histories)).toContain("unknown");
    expect(JSON.stringify(state.histories)).toContain("Do not repeat it.");
  });
  it.each([
    ["dialog", "browser-dialog", "unknown"],
    ["input-blocked", "browser-input-blocked", "declined"],
  ] as const)(
    "hands over a %s and reads again after the user resumes",
    async (code, kind, outcome) => {
      const state = setup([
        turn("click", { ref }),
        turn("done", { message: "The user checked the page." }),
      ]);
      const resume = Promise.withResolvers<undefined>();
      state.options.handoff.mockReturnValueOnce(resume.promise);
      state.driver.click.mockRejectedValueOnce(new ProofError(code, undefined, 2));
      const outcomes: string[] = [];
      const goal = runGoal({ ...state.options, step: logging(outcomes) });
      await vi.waitFor(() =>
        expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith("", { kind, tabId: 2 }),
      );
      expect(state.driver.snapshot).toHaveBeenCalledTimes(1);
      resume.resolve(undefined);
      await expect(goal).resolves.toBe("The user checked the page.");
      expect(state.driver.click).toHaveBeenCalledOnce();
      expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
      expect(outcomes).toContain(`click:${outcome}`);
      expect(JSON.stringify(state.histories.at(-1))).toContain(outcome);
    },
  );
  it.each([
    ["scroll", { direction: "down" }, "scroll", "scroll"],
    ["switch_tab", { tab: 2 }, "switchTab", "switch"],
  ] as const)(
    "logs a dialog-paused %s as declined and continues after takeover",
    async (tool, args, method, kind) => {
      const state = setup([turn(tool, args), turn("done", { message: "The page is ready." })]);
      state.driver.snapshot.mockResolvedValue({
        ...state.page,
        tabs: [{ tab: 2, title: "Sign in", url: "https://example.com/login", current: false }],
      });
      state.driver[method].mockRejectedValueOnce(new ProofError("dialog", undefined, 2));
      const outcomes: string[] = [];
      await expect(runGoal({ ...state.options, step: logging(outcomes) })).resolves.toBe(
        "The page is ready.",
      );
      expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith("", {
        kind: "browser-dialog",
        tabId: 2,
      });
      expect(state.driver[method]).toHaveBeenCalledOnce();
      expect(outcomes).toContain(`${kind}:declined`);
      const [receipt] = results(state.histories.at(-1));
      expect(JSON.parse(receipt?.content ?? "null")).toMatchObject({ outcome: "declined" });
    },
  );
  it("rejects a repeated send on a step the person finished, including an unnumbered click", async () => {
    const state = setup([
      turn("click", { ref, step: 1 }),
      turn("click", { ref }),
      turn("observe", { step: 2 }),
      turn("done", { message: "Verified." }),
    ]);
    await runGoal({ ...state.options, stepCount: 2, protectedSteps: () => new Set([1]) });
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(state.driver.snapshot).toHaveBeenCalledTimes(4);
  });

  it("gets a new decision on a fresh page after a blocked click without replaying it", async () => {
    const state = setup([turn("click", { ref }), turn("done", { message: "Already selected." })]);
    state.driver.click.mockRejectedValueOnce(new ProofError("target-moved"));
    const outcomes: string[] = [];
    await runGoal({ ...state.options, step: logging(outcomes) });
    expect(outcomes).toContain("click:declined");
    expect(state.driver.click).toHaveBeenCalledOnce();
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(JSON.stringify(results(state.histories[1]))).toContain("did not perform");
  });

  it("lets the agent find a new route after two links change before the press", async () => {
    const other = crypto.randomUUID();
    const inbox = crypto.randomUUID();
    const state = setup([
      turn("click", { ref, step: 1 }),
      turn("click", { ref: other, step: 1 }),
      turn("click", { ref: inbox, step: 1 }),
      turn("done", { completedStep: 1, message: "Thread visible." }),
    ]);
    const link = (id: string, path: string) => ({
      ...state.page,
      controls: [
        {
          ref: id,
          role: "link",
          kind: "click" as const,
          name: "",
          href: `https://example.com/${path}`,
        },
      ],
    });
    state.driver.snapshot
      .mockResolvedValueOnce(link(ref, "inbox"))
      .mockResolvedValueOnce(link(other, "messages"))
      .mockResolvedValueOnce(link(inbox, "thread"))
      .mockResolvedValue({ ...state.page, text: "Thread visible." });
    state.driver.click
      .mockRejectedValueOnce(new ProofError("stale"))
      .mockRejectedValueOnce(new ProofError("stale"));
    const outcomes: string[] = [];
    await expect(runGoal({ ...state.options, step: logging(outcomes) })).resolves.toBe(
      "Thread visible.",
    );
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(state.driver.click.mock.calls).toEqual([
      [ref, false],
      [other, false],
      [inbox, false],
    ]);
    expect(state.driver.navigate).not.toHaveBeenCalled();
    expect(outcomes.filter((o) => o.startsWith("click:"))).toEqual([
      "click:declined",
      "click:declined",
      "click:ok",
    ]);
    expect(results(state.histories[2]).at(-1)?.content).toContain("different route");
  });

  it("tells the agent when a scroll moved nothing", async () => {
    const state = setup([
      turn("scroll", { direction: "down" }),
      turn("scroll", { direction: "down" }),
      turn("done", { message: "Read to the end." }),
    ]);
    state.driver.scroll.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await runGoal(state.options);
    const [moved, end] = results(state.histories.at(-1));
    expect(moved?.content).not.toContain("Nothing moved");
    expect(end?.content).toContain("Nothing moved");
    expect(state.options.handoff).not.toHaveBeenCalled();
  });

  it("counts the same target across new refs and step numbers, and tells the agent instead of the person", async () => {
    const refs = [ref, crypto.randomUUID(), crypto.randomUUID()];
    const state = setup([
      ...refs.map((id, index) => turn("click", { ref: id, step: index + 1 })),
      turn("done", { message: "Stopped looking." }),
    ]);
    for (const id of refs) {
      state.driver.snapshot.mockResolvedValueOnce({
        ...state.page,
        controls: [{ ...state.page.controls[0], ref: id }],
      });
      state.driver.click.mockRejectedValueOnce(new ProofError("covered"));
    }
    await runGoal(state.options);
    expect(state.driver.click.mock.calls).toEqual(refs.map((id) => [id, false]));
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(results(state.histories[2]).at(-1)?.content).toContain("different route");
    expect(results(state.histories[3]).at(-1)?.content).toContain(
      "hand off with control-unavailable",
    );
  });

  it("gives the agent a screenshot, a script's result, a key and typing, as TabRunner does", async () => {
    const state = setup([
      turn("screenshot", { step: 1 }),
      turn("evaluate", { script: "document.title", step: 1 }),
      turn("press_key", { key: "a", modifiers: ["Mod"], step: 1 }),
      turn("type", { text: "hello", step: 1 }),
      turn("done", { message: "Done." }),
    ]);
    state.driver.evaluate.mockResolvedValueOnce({
      kind: "value",
      text: "Title private-password",
    });
    const outcomes: string[] = [];
    await expect(runGoal({ ...state.options, step: logging(outcomes) })).resolves.toBe("Done.");
    expect(state.driver.screenshot).toHaveBeenCalledOnce();
    expect(state.driver.evaluate).toHaveBeenCalledExactlyOnceWith("document.title");
    expect(state.driver.pressKey).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ key: "a" }),
      ["Mod"],
    );
    expect(state.driver.typeText).toHaveBeenCalledExactlyOnceWith("hello");
    expect(outcomes).toEqual(expect.arrayContaining(["script:ok", "key:ok", "type:ok"]));
    // The screenshot reaches the model as an image, beside the fresh page.
    const [shot] = results(state.histories[1]).slice(-1);
    expect(shot?.role === "tool" && shot.images).toEqual([
      { type: "image", mimeType: "image/jpeg", data: "c2hvdA==" },
    ]);
    // A script's result is scrubbed like a page.
    const script: unknown = JSON.parse(results(state.histories[2]).at(-1)?.content ?? "null");
    expect(script).toMatchObject({ outcome: "ok", result: "Title [redacted]" });
  });

  it("refuses a script or typing while a password field holds one, and reports a thrown error", async () => {
    const state = setup([
      turn("evaluate", { script: "document.querySelector('input').value", step: 1 }),
      turn("type", { text: "other@example.com", step: 1 }),
      turn("evaluate", { script: "missing()", step: 1 }),
      turn("done", { message: "Done." }),
    ]);
    state.driver.evaluate
      .mockResolvedValueOnce({ kind: "password" })
      .mockResolvedValueOnce({ kind: "threw", text: "ReferenceError: missing is not defined" });
    state.driver.typeText.mockResolvedValueOnce("password");
    await expect(runGoal(state.options)).resolves.toBe("Done.");
    const answers = results(state.histories.at(-1)).map(({ content }): unknown =>
      JSON.parse(content),
    );
    expect(answers).toMatchObject([
      { outcome: "declined" },
      { outcome: "declined" },
      { outcome: "declined", feedback: "The script threw: ReferenceError: missing is not defined" },
    ]);
    const [script, typed] = results(state.histories.at(-1));
    expect(script?.content).toContain("No script ran");
    expect(typed?.content).toContain("Nothing was typed");
    expect(state.options.handoff).not.toHaveBeenCalled();
  });

  it("goes on without a screenshot Chrome refused, and names the call and page of a failure", async () => {
    const state = setup([turn("screenshot", { step: 1 }), turn("click", { ref, step: 1 })]);
    const refused = new ProofError("capture");
    refused.detail = "Unable to capture screenshot";
    state.driver.screenshot.mockRejectedValueOnce(refused);
    state.driver.click.mockRejectedValueOnce(safeError(new Error("Debugger is not attached")));
    const failure = await runGoal(state.options).catch((error: unknown) => error);
    expect(results(state.histories[1]).at(-1)?.content).toContain(
      "Chrome did not take the screenshot (Unable to capture screenshot). Use observe",
    );
    expect(failure).toBeInstanceOf(ProofError);
    if (!(failure instanceof ProofError)) return;
    expect(explain(failure)).toBe(
      `browser-browser during click on ${state.driver.url}. Chrome said: Debugger is not attached`,
    );
  });

  it("goes on when a click meets a redirect through another site, and names it", async () => {
    const state = setup([turn("click", { ref, step: 1 }), turn("done", { message: "Connected." })]);
    state.driver.click.mockRejectedValueOnce(new ProofError("off-plan", "l.instagram.com", 1));
    const outcomes: string[] = [];
    await expect(runGoal({ ...state.options, step: logging(outcomes) })).resolves.toBe(
      "Connected.",
    );
    expect(state.options.handoff).not.toHaveBeenCalled();
    expect(results(state.histories[1]).at(-1)?.content).toContain(
      "The tab is on l.instagram.com right now, outside the plan's sites",
    );
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
  });

  it("hands the tab to the person, naming the site, when it stays outside the plan", async () => {
    const state = setup([turn("done", { message: "Back on the app." })]);
    const resume = Promise.withResolvers<undefined>();
    state.options.handoff.mockReturnValueOnce(resume.promise);
    state.driver.snapshot.mockRejectedValueOnce(new ProofError("off-plan", "hop.example", 1));
    const goal = runGoal(state.options);
    await vi.waitFor(() =>
      expect(state.options.handoff).toHaveBeenCalledExactlyOnceWith("", {
        kind: "tab-read",
        tabId: 1,
        reason: "off-plan",
        site: "hop.example",
      }),
    );
    resume.resolve(undefined);
    await expect(goal).resolves.toBe("Back on the app.");
  });

  it("does not click a link to a site outside the plan, and says why", async () => {
    const state = setup([
      turn("click", { ref, step: 1 }),
      turn("done", { message: "Used another control." }),
    ]);
    state.driver.snapshot.mockResolvedValue({
      ...state.page,
      controls: [
        { ref, role: "link", kind: "click", name: "Mais", href: "https://help.example.org/x" },
      ],
    });
    await expect(runGoal(state.options)).resolves.toBe("Used another control.");
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(results(state.histories[1]).at(-1)?.content).toContain(
      "opens help.example.org, which is not one of the plan's sites, so Enarro did not click it",
    );
  });

  it("offers no screenshot to a model that does not look at images", async () => {
    const model = fakeModel([turn("done", { message: "Done." })]);
    const state = setup([]);
    await runGoal({
      ...state.options,
      decide: ownKeyLoop({
        provider: model.provider,
        draft,
        plan: ["Show result"],
        consequentialSteps: [],
        setup: [],
        stage: { kind: "steps" },
        conversation: [],
        logins: [],
        runId: crypto.randomUUID(),
        turns: MAX_RUN_TURNS,
        seesImages: false,
      }),
    });
    const names = model.offered[0]?.map(({ name }) => name) ?? [];
    expect(names).toContain("evaluate");
    expect(names).not.toContain("screenshot");
  });

  it("clicks an ordinary control at once, and one that may send, pay or delete carefully", async () => {
    const ordinary = setup(
      [turn("click", { ref }), turn("done", { message: "Opened." })],
      [],
      "Open thread",
    );
    await expect(runGoal(ordinary.options)).resolves.toBe("Opened.");
    expect(ordinary.driver.click).toHaveBeenCalledExactlyOnceWith(ref, false);

    const send = setup(
      [turn("click", { ref, step: 1 }), turn("done", { message: "Sent." })],
      [],
      "Send",
      [1],
    );
    await expect(runGoal(send.options)).resolves.toBe("Sent.");
    expect(send.driver.click).toHaveBeenCalledExactlyOnceWith(ref, true);
  });

  it("waits with the video paused while Chrome does not draw the tab, then clicks", async () => {
    vi.useFakeTimers();
    try {
      const state = setup([turn("click", { ref }), turn("done", { message: "Opened." })]);
      const hidden = vi.fn<(hidden: boolean) => Promise<void>>().mockResolvedValue(undefined);
      state.driver.visible
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);
      const done = runGoal({ ...state.options, hidden });
      await vi.waitFor(() => expect(hidden).toHaveBeenCalledWith(true));
      expect(state.driver.click).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(done).resolves.toBe("Opened.");
      expect(hidden.mock.calls).toEqual([[true], [false]]);
      expect(state.driver.click).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not check the window when the video does not need it", async () => {
    const state = setup([turn("click", { ref }), turn("done", { message: "Opened." })]);
    state.driver.visible.mockResolvedValue(false);
    await expect(runGoal(state.options)).resolves.toBe("Opened.");
    expect(state.driver.visible).not.toHaveBeenCalled();
  });

  it("never protects an ordinary control after a press the person interrupted", async () => {
    const state = setup(
      [
        turn("click", { ref, step: 1 }),
        turn("click", { ref, step: 1 }),
        turn("done", { message: "Opened." }),
      ],
      [],
      "Open thread",
    );
    let version = 0;
    state.driver.click.mockImplementationOnce(() => {
      version++;
      return Promise.reject(new ProofError("interrupted"));
    });
    await expect(runGoal({ ...state.options, controlVersion: () => version })).resolves.toBe(
      "Opened.",
    );
    expect(state.driver.click).toHaveBeenCalledTimes(2);
  });

  it("does not treat a return of control as proof of a payment", async () => {
    const state = setup(
      [turn("click", { ref, step: 1 }), turn("done", { message: "Checked by the user." })],
      [],
      "Pay now",
      [1],
    );
    const confirmed = new Set<number>();
    let version = 0;
    let handoffs = 0;
    state.driver.click.mockImplementationOnce(() => {
      // The user took control while the original press was being logged.
      version++;
      return Promise.reject(new UnconfirmedPress("covered", 1));
    });
    state.driver.snapshot.mockImplementation(() =>
      Promise.resolve({
        ...state.page,
        controls: [...state.page.controls],
        text: `Updated ${version}`,
      }),
    );
    state.options.handoff.mockImplementation(() => {
      version++;
      if (++handoffs === 2) confirmed.add(1);
      if (handoffs > 2) throw new Error("unexpected handoff");
      expect(state.histories).toHaveLength(1);
      return Promise.resolve();
    });
    await runGoal({
      ...state.options,
      stepCount: 1,
      protectedSteps: () => confirmed,
      controlVersion: () => version,
    });
    expect(state.options.handoff).toHaveBeenCalledTimes(2);
    expect(state.options.handoff).toHaveBeenCalledWith("", {
      kind: "agent-help",
      blocker: "outcome-unknown",
      pressIssue: "covered",
      tabId: 1,
    });
    expect(state.driver.click).toHaveBeenCalledOnce();
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.snapshot.mock.calls.filter(([key]) => key === ref).length).toBeGreaterThan(
      1,
    );
  });

  it("never retries or asks for another decision after a press may have taken effect", async () => {
    const state = setup([turn("click", { ref })]);
    state.driver.click.mockRejectedValueOnce(new ProofError("click-unknown"));
    const outcomes: string[] = [];
    await expect(runGoal({ ...state.options, step: logging(outcomes) })).rejects.toThrow(
      "browser-click-unknown",
    );
    expect(outcomes).toContain("click:unknown");
    expect(state.driver.click).toHaveBeenCalledOnce();
    expect(state.histories).toHaveLength(1);
  });

  it("still logs a plain failure when control never changed", async () => {
    const state = setup([turn("click", { ref })]);
    state.driver.click.mockRejectedValueOnce(new Error("browser-control"));
    const outcomes: string[] = [];
    await expect(runGoal({ ...state.options, step: logging(outcomes) })).rejects.toThrow(
      "browser-control",
    );
    expect(outcomes).toContain("click:failed");
  });
  it("logs a click declined at its approval card from the moment it was asked", async () => {
    const state = setup(
      [turn("click", { ref }), turn("done", { message: "The user took over." })],
      [],
      RISKY,
    );
    state.approve.mockResolvedValueOnce({ approved: false });
    const before = Date.now();
    await runGoal(state.options);
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(state.options.declined).toHaveBeenCalledExactlyOnceWith(
      "click",
      RISKY,
      expect.any(Number),
      undefined,
    );
    expect(state.options.declined.mock.calls[0]?.[2]).toBeGreaterThanOrEqual(before);
  });
  it("hands the person's note on a skipped click to the agent and the log, scrubbed", async () => {
    const state = setup(
      [turn("click", { ref }), turn("done", { message: "Opened Members." })],
      [],
      RISKY,
    );
    state.approve.mockResolvedValueOnce({
      approved: false,
      note: "Open Members first, my password is private-password",
    });
    await runGoal(state.options);
    expect(state.driver.click).not.toHaveBeenCalled();
    const note = "Open Members first, my password is [redacted]";
    expect(state.options.declined).toHaveBeenCalledExactlyOnceWith(
      "click",
      RISKY,
      expect.any(Number),
      note,
    );
    const [result] = results(state.histories.at(-1));
    if (!result) throw new Error("No recorded tool result");
    expect(JSON.parse(result.content)).toMatchObject({
      actionPerformed: false,
      outcome: "declined",
      feedback: note,
    });
    expect(result.content).not.toContain("private-password");
  });
  it("logs a click as declined, not failed, when takeover happens before dispatch", async () => {
    const state = setup([
      turn("click", { ref }),
      turn("done", { message: "The user checked the page." }),
    ]);
    let revision = 0;
    const outcomes: string[] = [];
    const step = logging(outcomes, (kind) => {
      if (kind === "click") revision += 1;
    });
    await expect(runGoal({ ...state.options, step, controlVersion: () => revision })).resolves.toBe(
      "The user checked the page.",
    );
    expect(state.driver.click).not.toHaveBeenCalled();
    expect(outcomes.filter((outcome) => !outcome.startsWith("inspect"))).toEqual([
      "click:declined",
    ]);
    const [result] = results(state.histories.at(-1));
    if (!result) throw new Error("No recorded tool result");
    const body: unknown = JSON.parse(result.content);
    expect(body).toMatchObject({ outcome: "declined", actionPerformed: false });
  });
  it("reads the page again after a takeover that cut a page read short", async () => {
    const state = setup([
      turn("click", { ref }),
      turn("done", { message: "The user checked the page." }),
    ]);
    let revision = 0;
    // The read after the click is interrupted the way the driver does it on Take over.
    state.driver.snapshot.mockResolvedValueOnce({
      ...state.page,
      controls: [...state.page.controls],
    });
    state.driver.snapshot.mockImplementationOnce(() => {
      revision += 1;
      return Promise.reject(new Error("browser-interrupted"));
    });
    await expect(runGoal({ ...state.options, controlVersion: () => revision })).resolves.toBe(
      "The user checked the page.",
    );
    expect(state.driver.click).toHaveBeenCalledOnce();
    expect(state.driver.snapshot).toHaveBeenCalledTimes(3);
  });
  it("still ends the run when a page read fails with control unchanged", async () => {
    const state = setup([turn("done", { message: "Unreachable" })]);
    state.driver.snapshot.mockRejectedValueOnce(new Error("browser-page"));
    await expect(runGoal(state.options)).rejects.toThrow("browser-page");
    expect(state.driver.snapshot).toHaveBeenCalledOnce();
  });
  it("keeps a run going when a takeover cuts a scroll short, and never scrolls again for it", async () => {
    const state = setup([
      turn("scroll", { direction: "down" }),
      turn("done", { message: "The user scrolled." }),
    ]);
    let revision = 0;
    state.driver.scroll.mockImplementationOnce(() => {
      revision += 1;
      return Promise.reject(new Error("browser-interrupted"));
    });
    const outcomes: string[] = [];
    await expect(
      runGoal({ ...state.options, step: logging(outcomes), controlVersion: () => revision }),
    ).resolves.toBe("The user scrolled.");
    expect(state.driver.scroll).toHaveBeenCalledOnce();
    expect(outcomes).toContain("scroll:unknown");
    const [result] = results(state.histories.at(-1));
    if (!result) throw new Error("No recorded tool result");
    // Not "unknown": an account run ends on that, and a scroll changes nothing on the site.
    expect(JSON.parse(result.content)).toMatchObject({ outcome: "declined" });
  });
  it("advertises a required plan step on every runtime tool but wait and done", async () => {
    const state = setup([turn("done", { message: "Done." })]);
    await runGoal(state.options);
    const tools = state.model.offered[0] ?? [];
    for (const { name, inputSchema } of tools) {
      const expected = name !== "done" && name !== "wait";
      expect(Object.hasOwn(inputSchema.properties ?? {}, "step"), name).toBe(expected);
      expect(inputSchema.required?.includes("step") ?? false, name).toBe(expected);
      expect(inputSchema.required?.includes("completedStep") ?? false, name).toBe(name !== "wait");
      expect(inputSchema.required?.includes("blocker") ?? false, name).toBe(name === "handoff");
    }
    expect(tools.map(({ name }) => name).sort()).toEqual(
      [
        "click",
        "credential",
        "done",
        "evaluate",
        "fill",
        "handoff",
        "navigate",
        "observe",
        "open_tab",
        "press_key",
        "screenshot",
        "scroll",
        "switch_tab",
        "type",
        "wait",
      ].sort(),
    );
  });
  it("waits 1 to 60 seconds, then reads the page again", async () => {
    const state = setup([
      turn("wait", { seconds: 61 }),
      turn("wait", { seconds: 0.5 }),
      turn("wait", { seconds: 1, step: 1 }),
      turn("done", { message: "The result loaded." }),
    ]);
    await expect(runGoal(state.options)).resolves.toBe("The result loaded.");
    const [tooLong, tooShort, waited] = results(state.histories.at(-1));
    expect(tooLong?.content).toContain("seconds: Too big");
    expect(tooShort?.content).toContain("seconds: Too small");
    // Only the wait that ran read the page again.
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
    expect(JSON.parse(waited?.content ?? "{}")).toMatchObject({ waitedSeconds: 1 });
  });
  it("ends a wait when the person takes over, and at once when they stop the run", async () => {
    const state = setup([]);
    const stop = new AbortController();
    let revision = 0;
    // The executor itself, since a stopped agent no longer waits for the tool it was running.
    const decide: DecisionLoop = {
      async run(executor) {
        const seen = await executor.observe();
        setTimeout(() => (revision += 1), 20);
        await executor.wait(60_000, seen);
        setTimeout(() => stop.abort(), 20);
        await executor.wait(60_000, await executor.observe());
        return "The wait never ended.";
      },
    };
    const started = Date.now();
    await expect(
      runGoal({ ...state.options, decide, signal: stop.signal, controlVersion: () => revision }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
  });
  it("runs a wait, ends it when the person takes over, and sends a fresh page", async () => {
    vi.useFakeTimers();
    try {
      for (const takeoverMs of [null, 10_000]) {
        const state = setup([]);
        let revision = 0;
        const id = crypto.randomUUID();
        const sent: { page: PageSnapshot; result: ToolResult | null }[] = [];
        const decide = scripted((page, result) => {
          sent.push({ page, result });
          return Promise.resolve(
            sent.length === 1
              ? { kind: "tool", id, tool: { kind: "wait", seconds: 60 } }
              : { kind: "done", message: "The reply arrived." },
          );
        });
        const run = runGoal({ ...state.options, decide, controlVersion: () => revision });
        if (takeoverMs) {
          await vi.advanceTimersByTimeAsync(takeoverMs);
          revision += 1;
          await vi.advanceTimersByTimeAsync(250);
        } else {
          await vi.advanceTimersByTimeAsync(59_999);
          expect(sent).toHaveLength(1);
          await vi.advanceTimersByTimeAsync(1);
        }
        await expect(run).resolves.toBe("The reply arrived.");
        expect(state.driver.snapshot).toHaveBeenCalledTimes(2);
        expect(sent[1]?.result).toEqual({ id, outcome: "ok" });
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("moves the plan step before approval and accepts a step on done", async () => {
    const state = setup(
      [
        turn("click", { ref, step: 1 }),
        turn("done", { message: "The result is visible.", step: 1 }),
      ],
      [],
      RISKY,
    );
    const events: string[] = [];
    state.approve.mockImplementationOnce(() => {
      events.push("approve");
      return Promise.resolve({ approved: true } as const);
    });
    const progress = vi.fn((step: number) => {
      events.push(`step ${step}`);
      return Promise.resolve();
    });
    await expect(runGoal({ ...state.options, progress })).resolves.toBe("The result is visible.");
    expect(events).toEqual(["step 1", "approve"]);
    expect(state.driver.click).toHaveBeenCalledWith(ref, true);
  });
  it.each([["2"], [0], [99], [null]])(
    "ignores the unusable plan step %j and still runs the call",
    async (step) => {
      const state = setup([turn("click", { ref, step }), turn("done", { message: "Done." })]);
      const progress = vi.fn(() => Promise.resolve());
      await expect(runGoal({ ...state.options, progress })).resolves.toBe("Done.");
      expect(progress).not.toHaveBeenCalled();
      expect(state.driver.click).toHaveBeenCalledWith(ref, false);
    },
  );
  it("never moves the plan step for a decision discarded at takeover", async () => {
    let revision = 0;
    const state = setup([
      () => {
        revision += 1;
        return turn("click", { ref, step: 1 });
      },
      turn("done", { message: "The user finished the step." }),
    ]);
    const progress = vi.fn(() => Promise.resolve());
    await runGoal({ ...state.options, progress, controlVersion: () => revision });
    expect(progress).not.toHaveBeenCalled();
    expect(state.approve).not.toHaveBeenCalled();
  });
  it("blocks a known secret in decoded text arguments even when JSON escapes it", async () => {
    const state = setup([turn("fill", { ref, text: 'a"private-password' })]);
    await expect(runGoal({ ...state.options, secrets: ['a"private-password'] })).rejects.toThrow(
      "agent-secret-blocked",
    );
    expect(state.approve).not.toHaveBeenCalled();
    expect(state.driver.fill).not.toHaveBeenCalled();
  });
  it("shows the model each page whole once and older pages as a short note", async () => {
    const state = setup([
      turn("observe", {}),
      turn("scroll", { direction: "down" }),
      turn("done", { message: "Done." }),
    ]);
    await runGoal(state.options);
    const last = state.histories[2] ?? [];
    const pages = last.filter(
      ({ content }) => typeof content === "string" && content.includes("Page says"),
    );
    // The newest page, in the scroll's result.
    expect(pages).toEqual([last.at(-1)]);
    const [observed, scrolled] = results(last);
    expect(observed?.content).toContain("An older read of the page");
    expect(JSON.parse(observed?.content ?? "null")).toMatchObject({ outcome: "ok" });
    expect(scrolled?.content).toContain("Page says");
    const task = last.find((message) => message.role === "user");
    expect(task?.content).toContain("An older read of the page");
    expect(task?.content).toContain(draft.goal);
  });
  it("stops at the turn limit instead of running on", async () => {
    const replies = Array.from({ length: MAX_RUN_TURNS + 1 }, () => turn("observe", {}));
    const state = setup(replies);
    await expect(runGoal(state.options)).rejects.toMatchObject({
      code: "agent-turn-limit",
      detail: `${MAX_RUN_TURNS} model turns.`,
    });
    expect(state.histories).toHaveLength(MAX_RUN_TURNS);
    // Every turn copies a longer history, so this one test needs more than the default time.
  }, 30_000);
});
