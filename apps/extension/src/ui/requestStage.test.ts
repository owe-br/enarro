import { describe, expect, it } from "vitest";
import type { AgentRun } from "../shared/agent.ts";
import { requestStage, type RequestEntry } from "./requestStage.ts";

type State = RequestEntry["status"]["state"];

function entry(state: State, patch: Partial<RequestEntry> = {}): RequestEntry {
  const requestId = "0b8f5f0e-6a3b-4a52-9a0e-0f1f4d0f7a11";
  return {
    request: { requestId, goal: "Show settings" },
    status: { requestId, revision: 0, state, message: "", exportAllowed: false },
    owned: true,
    selected: false,
    autonomous: true,
    exportState: "idle",
    sentBytes: 0,
    ...patch,
  };
}
// Only the two fields the stage reads.
const run = (status: AgentRun["status"], recordingId: string | null = null) =>
  ({ status, recordingId }) as AgentRun;

describe("what a request's window shows", () => {
  it("asks for the site, then the plan, then the save", () => {
    const hold = { reason: "site-access" as const, origins: ["https://example.com"] };
    expect(requestStage(entry("awaiting_user", { hold }), null)).toBe("site");
    expect(requestStage(entry("awaiting_user"), null)).toBe("wait");
    expect(requestStage(entry("approval"), run("approval"))).toBe("plan");
    expect(requestStage(entry("complete"), run("complete", "video"))).toBe("save");
  });

  it("keeps the plan up while it starts and lets go once the run is on", () => {
    expect(requestStage(entry("approval"), run("starting"))).toBe("plan");
    expect(requestStage(entry("starting"), run("starting"))).toBe("plan");
    expect(requestStage(entry("starting"), run("starting", "video"))).toBe("working");
    expect(requestStage(entry("running"), run("running", "video"))).toBe("working");
  });

  it("keeps a plan to approve after its AI app went away", () => {
    expect(requestStage(entry("approval", { owned: false }), run("approval"))).toBe("plan");
  });

  it("never offers a decision that is not there any more", () => {
    expect(requestStage(undefined, null)).toBe("gone");
    expect(requestStage(entry("awaiting_user", { owned: false }), null)).toBe("gone");
    expect(requestStage(entry("complete", { owned: false }), null)).toBe("over");
    expect(requestStage(entry("approval"), null)).toBe("wait");
    expect(requestStage(entry("complete", { exportState: "saved" }), null)).toBe("over");
    expect(requestStage(entry("stopped"), null)).toBe("over");
  });
});
