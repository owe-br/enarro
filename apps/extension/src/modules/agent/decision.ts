import type { BrowserToolResult, PlanOpens, SetupEnd } from "@enarro/shared";
import type { AgentTool } from "./page-tools";

/**
 * A run that failed, as a code the panel and MCP read, and for a bug report what exactly went
 * wrong: the rule a plan broke, the limit it reached, or the provider's status and words. The
 * detail may hold provider text, so the run scrubs it before keeping it, and it never goes back
 * to a model.
 */
export class RunError extends Error {
  constructor(
    readonly code: string,
    readonly detail?: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "RunError";
  }
}

export interface ToolDecision {
  kind: "tool";
  id: string;
  tool: AgentTool;
  /** The approved plan step the model said it works on, from 1. Advisory only. */
  step?: number;
  completedStep?: number;
}
/** A negative setup check stops the run before capture, without asking for an action. */
export class SetupStop extends RunError {
  constructor({ step, reason }: SetupEnd) {
    const result =
      reason === "missing"
        ? "The agent checked the page and did not find the required item."
        : "The agent could not read enough of the page to confirm the result.";
    super(
      `agent-setup-${reason}`,
      `Setup step ${step}: ${result} The plan ended without recording.`,
    );
  }
}

/** script: what the agent's script returned. image: a screenshot, as base64 JPEG. */
export type ToolResult = BrowserToolResult & { script?: string; image?: string };

/** What one planning reply shows the person: a question, or a plan with its title, steps and sites. */
export type PlanningOutcome =
  | { kind: "question"; message: string; choices: string[] }
  | {
      kind: "plan";
      title: string;
      steps: string[];
      /** What the agent does before the recording starts. Absent or empty when nothing. */
      setup?: string[];
      /** The video's captions, one per step. Absent or empty when the plan has none. */
      captions?: string[];
      /** The steps that act as the person with consequences, from 1. */
      consequentialSteps: number[];
      origins: string[];
      opens?: PlanOpens;
      message: string;
    };
