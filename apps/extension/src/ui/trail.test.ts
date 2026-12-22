import i18next from "i18next";
import { describe, expect, it } from "vitest";
import en from "../i18n/locales/en.json";
import ptBR from "../i18n/locales/pt-BR.json";
import type { JournalEntry } from "../shared/protocol.ts";
import { agentErrorFix, agentErrorKey, runErrorKey } from "./agentError.ts";
import { actionLog, foldTrail, planProgress, runRows, runSummary, trailRows } from "./trail.ts";

const i18n = i18next.createInstance();
await i18n.init({
  lng: "en",
  resources: { en: { translation: en }, "pt-BR": { translation: ptBR } },
  interpolation: { escapeValue: false },
});
const t = i18n.getFixedT("en");

function entry(kind: JournalEntry["kind"], label: string, atMs: number): JournalEntry {
  return {
    id: crypto.randomUUID(),
    recordingId: crypto.randomUUID(),
    atMs,
    durationMs: 400,
    kind,
    label,
    outcome: "ok",
    url: "https://example.com/team",
    error: null,
  };
}

describe("the run trail", () => {
  it("copies only action metadata and known error codes, never private page data", () => {
    const click = {
      ...entry("click", "private account", 1234),
      planStep: 3,
      outcome: "unknown",
      error: "browser-click-unknown",
      pressIssue: "covered",
      note: "private note",
    } as const;
    const read = { ...entry("inspect", "private text", 2100), error: "private message" };
    const log = actionLog(
      {
        status: "failed",
        recordingId: null,
        error: "agent-setup-failed",
        turns: 2,
        setupCause: "browser-click-unknown",
        planStep: 3,
        setupLog: [click, read],
      },
      [],
      "0.3.14",
    );
    expect(log).toContain(
      "setup 3 +1234ms click unknown (400ms) browser-click-unknown before-release:covered",
    );
    expect(log).not.toMatch(/private|example.com|https:|agent-setup-failed/);
    expect(log).not.toContain(click.id);
    expect(agentErrorFix(agentErrorKey("browser-click-unknown"))).toBeNull();
    expect(agentErrorFix(agentErrorKey("agent-interrupted"))).toBeNull();
    const interrupted = actionLog(
      {
        status: "failed",
        recordingId: click.recordingId,
        error: "agent-interrupted",
        turns: 23,
        planStep: 3,
        notice: { kind: "agent-help", site: "private" },
        videoClock: { paused: true, at: 2000, elapsedMs: 500 },
      },
      [],
      "dev",
    );
    expect(interrupted).toContain(
      "agent-interrupted | activity=- | notice=agent-help | paused=true",
    );
    expect(interrupted).not.toContain("private");
    expect(agentErrorKey("browser-control")).not.toBe(agentErrorKey("browser-timeout"));
    expect(agentErrorKey("browser-covered")).not.toBe(agentErrorKey("browser-target-moved"));
  });

  it("shows what the video shows: page reads stay out", () => {
    const rows = trailRows(
      [
        entry("inspect", "observe", 0),
        entry("click", "Invite", 900),
        entry("scroll", "down", 2000),
      ],
      t,
    );
    expect(rows.map((row) => row.label)).toEqual(["Clicked Invite", "Scrolled down"]);
  });

  it("keeps the newest five rows in view and counts the ones folded above", () => {
    const rows = [1, 2, 3, 4, 5, 6, 7];
    expect(foldTrail(rows, false)).toEqual({ earlier: 2, shown: [3, 4, 5, 6, 7] });
    expect(foldTrail(rows, true)).toEqual({ earlier: 2, shown: rows });
    expect(foldTrail([1, 2], false)).toEqual({ earlier: 0, shown: [1, 2] });
  });

  it("names the plan step the agent reports, and nothing before it names one", () => {
    const plan = ["Open settings", "Invite a teammate"];
    expect(planProgress({ plan, planStep: 2 })).toEqual({
      current: 2,
      total: 2,
      step: "Invite a teammate",
      setup: false,
    });
    expect(planProgress({ plan })).toBeNull();
    expect(planProgress({ plan, planStep: 3 })).toBeNull();
  });

  it("counts the setup steps while they run, and where a run ended in them", () => {
    const run = {
      plan: ["Open settings", "Invite a teammate", "Send the invite"],
      setup: ["Sign in to the app", "Sign in to Instagram"],
      planStep: 2,
    };
    expect(planProgress({ ...run, preparing: true })).toEqual({
      current: 2,
      total: 2,
      step: "Sign in to Instagram",
      setup: true,
    });
    // Once the recording runs, the same cursor counts the steps of the video.
    expect(planProgress(run)).toEqual({
      current: 2,
      total: 3,
      step: "Invite a teammate",
      setup: false,
    });
    // A run that failed or was stopped in its setup keeps the setup step it stopped at.
    expect(planProgress({ ...run, error: "agent-setup-stopped" })?.step).toBe(
      "Sign in to Instagram",
    );
    expect(planProgress({ ...run, error: "agent-setup-failed" })?.setup).toBe(true);
    expect(planProgress({ ...run, error: "agent-time-limit" })?.setup).toBe(false);
    expect(planProgress({ ...run, preparing: true, planStep: 3 })).toBeNull();
  });

  it("sums up a finished run with its status, steps and the video's length", () => {
    const steps = (count: number) =>
      trailRows(
        Array.from({ length: count }, (_, index) => entry("click", "Invite", index * 1000)),
        t,
      );
    expect(runSummary("complete", steps(9), { durationMs: 134_000 }, t)).toBe(
      "Finished: 9 steps in 2:14",
    );
    expect(runSummary("stopped", steps(1), { durationMs: 9_000 }, t)).toBe(
      "Stopped: 1 step in 0:09",
    );
    expect(runSummary("failed", [], { durationMs: 9_000 }, t)).toBe("Ended early: 0:09 of video");
    expect(runSummary("failed", [], undefined, t)).toBe("Ended early");
    expect(runSummary("complete", steps(2), { durationMs: 61_000 }, i18n.getFixedT("pt-BR"))).toBe(
      "Concluída: 2 passos em 1:01",
    );
    // A skipped click stays in the fold with the person's words, but the video never shows it.
    const skipped = trailRows(
      [{ ...entry("click", "Invite", 0), outcome: "declined", note: "Open Members first" }],
      t,
    );
    expect(skipped.map((row) => row.label)).toEqual(["Skipped: Click Invite"]);
    expect(runSummary("complete", [...skipped, ...steps(1)], { durationMs: 9_000 }, t)).toBe(
      "Finished: 1 step in 0:09",
    );
    expect(runSummary("complete", skipped, { durationMs: 9_000 }, t)).toBe(
      "Finished: 0:09 of video",
    );
  });

  it("shows what was done before recording first, and counts only the video's steps", () => {
    const rows = runRows(
      [entry("inspect", "observe", 0), entry("credential", "", 300), entry("click", "Log in", 600)],
      [entry("click", "Invite", 900)],
      t,
    );
    expect(rows.map(({ label, setup }) => ({ label, setup }))).toEqual([
      { label: "Filled in the password", setup: true },
      { label: "Clicked Log in", setup: true },
      { label: "Clicked Invite", setup: undefined },
    ]);
    expect(runSummary("complete", rows, { durationMs: 9_000 }, t)).toBe("Finished: 1 step in 0:09");
  });
});

describe("error fixes", () => {
  it("offers the one way out that can work", () => {
    expect(agentErrorFix(agentErrorKey("model-quota"))).toBe("ai-settings");
    expect(agentErrorFix(agentErrorKey("browser-page"))).toBe("plan-again");
    expect(agentErrorFix(agentErrorKey("model-rate-limited"))).toBe("ai-settings");
    // An action or usage that may have happened is checked first, never retried for the person.
    expect(agentErrorFix(agentErrorKey("agent-usage-unknown"))).toBeNull();
    // Nothing was recorded either way: a failed setup plans again, a stopped one needs nothing.
    expect(agentErrorFix(agentErrorKey("agent-setup-failed"))).toBe("plan-again");
    expect(agentErrorFix(agentErrorKey("agent-no-progress"))).toBeNull();
    expect(agentErrorFix(agentErrorKey("agent-setup-stopped"))).toBeNull();
  });

  it("asks a signed-in provider to sign in again instead of changing a key", () => {
    expect(runErrorKey("model-auth", true)).toBe("agentSignInFailed");
    expect(agentErrorFix(runErrorKey("model-auth", true))).toBe("sign-in");
    expect(runErrorKey("model-auth", false)).toBe("agentModelAuthFailed");
    expect(runErrorKey("model-quota", true)).toBe("agentModelQuota");
  });
});
