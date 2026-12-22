import i18next from "i18next";
import { describe, expect, it } from "vitest";
import { actionLabel, captions, writtenGuide, type ExportLabels } from "./exports.ts";
import type { AgentRun } from "../../shared/agent.ts";
import type { JournalEntry, Recording } from "../../shared/protocol.ts";
import en from "../../i18n/locales/en.json";
import ptBR from "../../i18n/locales/pt-BR.json";

const i18n = i18next.createInstance();
await i18n.init({
  lng: "en",
  resources: { en: { translation: en }, "pt-BR": { translation: ptBR } },
  interpolation: { escapeValue: false },
});
const t = i18n.getFixedT("en");
const labels: ExportLabels = {
  goal: "Goal",
  plan: "Plan",
  planTimes: "The time next to each step is the agent's claim.",
  observed: "Recorded actions",
  noSteps: "No actions were logged.",
  recording: "Video",
  task: "Task",
  modelReport: "Model report",
  notVerified: "These actions do not prove the goal was achieved.",
  recordingState: "Ready to preview",
  taskState: "Stopped",
};
const recording: Recording = {
  id: crypto.randomUUID(),
  title: "A <real> recording",
  source: "tab",
  owner: "offscreen",
  tabId: 1,
  status: "complete",
  startedAt: 0,
  updatedAt: 5000,
  endedAt: 5000,
  durationMs: 5000,
  bytes: 10,
  chunks: 1,
  mimeType: "video/webm",
  width: 800,
  height: 600,
  error: null,
};
function entry(
  atMs: number,
  label: string,
  outcome: JournalEntry["outcome"] = "ok",
  extra: Partial<JournalEntry> = {},
): JournalEntry {
  return {
    id: crypto.randomUUID(),
    recordingId: recording.id,
    atMs,
    durationMs: 100,
    kind: "click",
    label,
    outcome,
    url: "https://example.com/",
    error: null,
    ...extra,
  };
}

describe("step labels", () => {
  it("words each kind for the live panel, the logged list and the files", () => {
    const forms = (step: JournalEntry) =>
      (["live", "done", "guide"] as const).map((form) => actionLabel(step, form, t));
    expect(forms(entry(0, "Invite member"))).toEqual([
      "Clicking Invite member",
      "Clicked Invite member",
      "Click Invite member",
    ]);
    expect(forms(entry(0, "Email", "ok", { kind: "fill" }))).toEqual([
      "Typing in Email",
      "Typed in Email",
      "Type in Email",
    ]);
    expect(
      forms(entry(0, "https://example.com/settings/team", "ok", { kind: "navigate" })),
    ).toEqual([
      "Opening example.com/settings/team",
      "Opened example.com/settings/team",
      "Open example.com/settings/team",
    ]);
    expect(forms(entry(0, "up", "ok", { kind: "scroll" }))).toEqual([
      "Scrolling up",
      "Scrolled up",
      "Scroll up",
    ]);
    // Older entries kept the field's name or "Credential step"; the kind alone names it now.
    expect(forms(entry(0, "Credential step", "ok", { kind: "credential" }))).toEqual([
      "Filling in the password",
      "Filled in the password",
      "Fill in the password",
    ]);
    expect(forms(entry(0, "observe", "ok", { kind: "inspect" }))).toEqual([null, null, null]);
    expect(forms(entry(0, "Sign in", "ok", { kind: "handoff", startedBy: "agent" }))).toEqual([
      null,
      "Handed control to you",
      "Done by hand",
    ]);
    expect(forms(entry(0, "", "ok", { kind: "handoff", startedBy: "person" }))).toEqual([
      null,
      "You took over",
      "Done by hand",
    ]);
  });
  it("names the outcome of a step that did not simply work", () => {
    expect(actionLabel(entry(0, "Save", "failed"), "done", t)).toBe("Failed: Click Save");
    expect(actionLabel(entry(0, "Save", "unknown"), "guide", t)).toBe("Not confirmed: Click Save");
    expect(actionLabel(entry(0, "Save", "declined"), "done", t)).toBe("Skipped: Click Save");
    expect(actionLabel(entry(0, "Save", "declined"), "guide", t)).toBeNull();
  });
  it("names a navigation by its page even when an older label was a sentence", () => {
    const legacy = entry(0, "Wait for the details page", "ok", {
      kind: "navigate",
      url: "http://localhost:43127/details",
    });
    expect(actionLabel(legacy, "done", t)).toBe("Opened localhost:43127/details");
  });
});

describe("journal exports", () => {
  it("retains failed actions, escapes cue markup and bounds every cue to saved media", () => {
    const text = captions(
      recording,
      [entry(1200, "Open <settings>"), entry(4000, "Save", "failed"), entry(6000, "Not in media")],
      t,
    );
    expect(text).toContain("00:00:01.200 --> 00:00:03.200\nClick Open &lt;settings&gt;");
    expect(text).toContain("00:00:04.000 --> 00:00:05.000\nFailed: Click Save");
    expect(text).not.toContain("Not in media");
  });
  it("keeps a help pause in the journal but out of the video and its cues", () => {
    const pause = entry(1000, "Help", "ok", {
      kind: "handoff",
      paused: true,
      startedBy: "agent",
      durationMs: 600_000,
      planStep: 2,
    });
    const click = entry(2000, "Team", "ok", { planStep: 1 });
    const steps = [pause, click];
    expect(actionLabel(pause, "done", t)).toBe("Paused while waiting for help");
    expect(captions(recording, steps, t)).toBe(captions(recording, [click], t));
    expect(captions(recording, steps, t, { captions: ["Team", "Help"] })).not.toContain("Help");
  });

  it("never calls an unsure step failed, leaves out declined ones and keeps handoffs", () => {
    const handoff = entry(2500, "Sign in", "ok", {
      kind: "handoff",
      startedBy: "agent",
      durationMs: 2000,
    });
    const steps = [entry(500, "Invite", "unknown"), entry(1500, "Delete", "declined"), handoff];
    const text = captions(recording, steps, t);
    const guide = writtenGuide(recording, steps, null, labels, t);
    for (const file of [text, guide]) {
      expect(file).toContain("Not confirmed: Click Invite");
      expect(file).not.toContain("Failed");
      expect(file).not.toContain("Delete");
      expect(file).toContain("Done by hand");
    }
    expect(text).toContain("00:00:02.500 --> 00:00:04.500\nDone by hand");
  });
  it("uses the recording language and recording states instead of internal words", () => {
    const pt = i18n.getFixedT("pt-BR");
    const credential = entry(100, "Credential step", "ok", { kind: "credential" });
    expect(captions(recording, [credential], pt)).toContain("Preencha a senha");
    const guide = writtenGuide(
      recording,
      [entry(100, "observe", "ok", { kind: "inspect" }), entry(200, "Salvar")],
      null,
      { ...labels, recordingState: "Pronta para assistir" },
      pt,
    );
    expect(guide).toContain("Pronta para assistir");
    expect(guide).toContain("Clique em Salvar");
    expect(guide).not.toContain("observe");
    expect(guide).not.toContain("Video: complete");
  });
  it("puts the first logged time of each plan step the agent reported next to it", () => {
    const run: AgentRun = {
      id: crypto.randomUUID(),
      recordingId: recording.id,
      tabId: 1,
      draft: {
        goal: "Show the team page",
        instructions: "",
        allowedOrigins: ["https://example.com"],
        language: "en",
      },
      plan: ["Open settings", "Open the team page", "Invite a teammate"],
      setup: [],
      captions: [],
      consequentialSteps: [],
      chat: [],
      status: "complete",
      source: "tab",
      startedAt: 0,
      updatedAt: 0,
      turns: 1,
      inputTokens: 1,
      outputTokens: 1,
      usageUnknown: false,
      pending: null,
      message: "",
      error: null,
      errorDetail: null,
    };
    const guide = writtenGuide(
      recording,
      [
        entry(400, "Settings", "ok", { planStep: 1 }),
        entry(900, "observe", "ok", { kind: "inspect", planStep: 2 }),
        entry(1200, "Team", "declined", { planStep: 2 }),
        // Out of order on purpose: the earliest time wins, not the first in the list.
        entry(3100, "Team", "ok", { planStep: 2 }),
        entry(2300, "Team", "ok", { planStep: 2 }),
      ],
      run,
      labels,
      t,
    );
    expect(guide).toContain("## Plan\n\nThe time next to each step is the agent's claim.\n\n1.");
    expect(guide).toContain("1. 00:00:00.400 Open settings");
    expect(guide).toContain("2. 00:00:02.300 Open the team page");
    expect(guide).toContain("3. Invite a teammate");
    // A run that never reported a step keeps a plain plan, without the note about times.
    const untimed = writtenGuide(recording, [entry(400, "Settings")], run, labels, t);
    expect(untimed).toContain("1. Open settings");
    expect(untimed).not.toContain("the agent's claim");
  });
  it("captions a plan with its own captions alone, each time the agent's step changes", () => {
    const steps = [
      entry(400, "Settings", "ok", { planStep: 1 }),
      // Step 2 only reads the page, and still has its caption.
      entry(900, "observe", "ok", { kind: "inspect", planStep: 2 }),
      // A row with no step keeps the step before it.
      entry(1200, "Team", "ok"),
      // The agent goes back to step 1, so its caption shows again.
      entry(1500, "Settings", "ok", { planStep: 1 }),
      entry(1800, "Settings", "declined", { planStep: 1 }),
      entry(2500, "Invite", "ok", { planStep: 3 }),
    ];
    const first = "Settings hold the <team> page.";
    const last = "Invites go out by email.";
    const cue = (from: string, to: string, text: string) => `${from} --> ${to}\n${text}`;
    const vtt = (...cues: string[]) => `WEBVTT\n\n${cues.join("\n\n")}\n`;
    const settings = "Settings hold the &lt;team&gt; page.";
    expect(captions(recording, steps, t, { captions: [first, "The team list.", last] })).toBe(
      vtt(
        cue("00:00:00.400", "00:00:00.900", settings),
        cue("00:00:00.900", "00:00:01.500", "The team list."),
        cue("00:00:01.500", "00:00:02.500", settings),
        // The last one lasts until the video ends, and no action label is mixed in.
        cue("00:00:02.500", "00:00:05.000", last),
      ),
    );
    // A step without a caption shows none, and still ends the caption before it.
    expect(captions(recording, steps, t, { captions: [first, "", last] })).toBe(
      vtt(
        cue("00:00:00.400", "00:00:00.900", settings),
        cue("00:00:01.500", "00:00:02.500", settings),
        cue("00:00:02.500", "00:00:05.000", last),
      ),
    );
    // Without captions, each action names itself as before.
    expect(captions(recording, steps, t, { captions: [] })).toContain("Click Settings");
  });
  it("omits cues that would round to zero milliseconds", () => {
    expect(
      captions({ ...recording, durationMs: 500.1 }, [entry(500, "Too short")], t),
    ).not.toContain(" --> ");
  });
  it("states that a journal is not a success certificate and never emits raw HTML", () => {
    const text = writtenGuide(
      recording,
      [entry(0, "observe", "ok", { kind: "inspect" })],
      null,
      labels,
      t,
    );
    expect(text).toContain("These actions do not prove the goal was achieved.");
    expect(text).toContain("No actions were logged.");
    expect(text).not.toContain("<real>");
  });
});
