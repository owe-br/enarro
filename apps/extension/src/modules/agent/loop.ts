import {
  DECLINE_NOTE_MAX,
  type AgentAction,
  type ClickAction,
  type RunDraft,
  type PageSnapshot,
  type SetupEnd,
} from "@enarro/shared";
import type { AgentBrowserDriver } from "../browser/driver.ts";
import { sha256Hex } from "../../lib/sha256.ts";
import { resolveKey } from "../browser/keys.ts";
import { ProofError, redactUrl, UnconfirmedPress } from "../browser/safety.ts";
import type { ScriptOutcome } from "../browser/script.ts";
import type { JournalEntry } from "../../shared/protocol.ts";
import type { RunNotice } from "../../shared/agent.ts";
import { redactSecrets, scrubPage } from "./budget.ts";
import { isConsequential } from "./consequential.ts";
import { AgentToolSchema, type AgentTool } from "./page-tools.ts";
import { RunError, SetupStop, type ToolDecision, type ToolResult } from "./decision.ts";

/** Tools that only look: they leave the last click and the route as they were. */
const READS: readonly AgentTool["kind"][] = ["observe", "screenshot", "wait"];

/** The person's answer to one action. A skip may say what to do instead. */
export type ApprovalAnswer = { approved: true } | { approved: false; note?: string };

/** What the service lends the executor: the browser, the run's log and the person. */
interface ExecutorOptions {
  driver: AgentBrowserDriver;
  draft: RunDraft;
  signal: AbortSignal;
  secrets: readonly string[];
  /** Whether the run has a password for this site that was not filled yet. */
  hasPassword: (origin: string) => boolean;
  /** Whether the run took a password for this site at Start, filled or not. */
  hadPassword: (origin: string) => boolean;
  /** Fills the password the person added for this site into the field, once. */
  fillCredential: (ref: string, origin: string) => Promise<void>;
  /** Runs and logs one step. `onError` names the logged outcome when the step throws. */
  step: <T>(
    kind: JournalEntry["kind"],
    label: string,
    action: () => Promise<T>,
    onError?: (error: ProofError) => JournalEntry["outcome"],
  ) => Promise<T>;
  /** Logs an action that never ran, from the moment it was asked, with the person's note. */
  declined: (
    kind: AgentAction["kind"],
    label: string,
    askedAt: number,
    note?: string,
  ) => Promise<void>;
  /** The plan steps the person allowed to act as them with consequences, from 1. */
  consequentialSteps: readonly number[];
  /** Setup marks every step for permission, even a read-only inspection. */
  preparing?: boolean;
  /** The person's steps in this stage, in order, from 1. */
  manualSteps?: readonly number[];
  protectedSteps?: () => ReadonlySet<number> | undefined;
  /** A pressed control stays off limits across refs, providers, setup and recording. */
  pressedTargets?: Set<string>;
  /** The number of steps in this stage, required when the person has steps. */
  stepCount?: number;
  /** Asks the person about one consequential click the plan did not name. */
  approve: (action: ClickAction, control: string, url: string) => Promise<ApprovalAnswer>;
  /** Shows the action the agent starts now, when nobody had to be asked. */
  acting: (action: AgentAction, control: string, url: string) => Promise<void>;
  /**
   * Given while the video follows the tab with a screencast: pauses the video while Chrome does
   * not draw the tab (true) and goes on once it does again (false).
   */
  hidden?: (hidden: boolean) => Promise<void>;
  /** The person takes control: for the agent's message, or for a tab the executor cannot use. */
  handoff: (message: string, notice?: RunNotice) => Promise<void>;
  waitForControl: () => Promise<void>;
  controlVersion?: () => number;
  takeControlNote?: () => string | undefined;
  /** The approved plan step the model says this call works on. */
  progress?: (step: number) => Promise<void>;
  completed?: (step: number) => Promise<void>;
}

/** A page the agent saw, and the control turn it was read in. */
export interface Seen {
  page: PageSnapshot;
  controlVersion: number;
  takeoverNote?: string;
}

/** The one browser executor beneath the agent's decisions. */
export interface Executor {
  /** Reads the page for the next decision, once the agent has control. */
  observe(): Promise<Seen>;
  /** Runs one decision made on that page: its checks, approval, log and takeover. */
  execute(decision: ToolDecision, seen: Seen): Promise<ToolResult>;
  /** Waits while a page loads. Ends early when the person takes control, and throws on stop. */
  wait(ms: number, seen: Seen): Promise<void>;
  /** A planned stop is not a successful setup. Returning normally would start capture. */
  endSetup(result: SetupEnd, seen: Seen): Promise<never>;
  /** The agent's closing message, scrubbed, unless the person took control since that page. */
  finish(message: string, seen: Seen, completedStep?: number): Promise<string>;
}

/** Makes the decisions, one or more tool calls at a time. */
export interface DecisionLoop {
  /** Throws once these decisions may no longer drive the browser. */
  assertActive?: () => Promise<void>;
  /** Drives the executor until the agent is done, and returns its closing message. */
  run(executor: Executor, signal: AbortSignal): Promise<string>;
}

export function runGoal(options: ExecutorOptions & { decide: DecisionLoop }): Promise<string> {
  const { decide } = options;
  return decide.run(createExecutor(options, decide.assertActive), options.signal);
}

// Only remember successful navigation, scoped to one executor and one turn in control.
// Refs change on every read. A round trip can also change incidental text like a clock.
function navigationGuard() {
  const recent: string[] = [];
  let blocked: string[] = [];
  let previousText: string | undefined;
  let unchanged = false;
  let version = -1;
  function reset(): void {
    recent.length = 0;
    previousText = undefined;
    unchanged = false;
    blocked = [];
  }
  return {
    reset,
    check(key: string, text: string, controlVersion: number) {
      if (version !== controlVersion) {
        reset();
        version = controlVersion;
      }
      if (blocked.includes(key)) return "decline";
      // Two complete passes of up to four actions, then a proposal to start another.
      for (let size = 1; size <= 4 && 2 * size <= recent.length; size++) {
        const pass = recent.slice(-size);
        if (pass[0] !== key) continue;
        // A single control (e.g. Next) can legitimately advance through different content.
        if (size === 1 && (!unchanged || previousText !== text)) continue;
        if (size > 1 && pass.every((item) => item === key)) continue;
        if (!pass.every((item, i) => item === recent.at(i - 2 * size))) continue;
        blocked = pass;
        return "decline";
      }
      return "allow";
    },
    record(key: string, text: string) {
      if (recent.length === 8) recent.shift();
      recent.push(key);
      unchanged = previousText === text;
      previousText = text;
      blocked = [];
    },
  };
}

// A new ref, route, step number or tab does not make a repeat safe. Keep only digests
// in the recording's pause checkpoint, never page text, URLs or document references.
async function pressKeys(
  page: PageSnapshot,
  control?: PageSnapshot["controls"][number],
  url?: string,
): Promise<string[]> {
  const keys: string[] = [];
  if (control) {
    const label = (control.name || control.role).normalize("NFKC").toLowerCase();
    keys.push(JSON.stringify([siteOf(page), label]));
  }
  const target = control?.href ?? url;
  if (target) keys.push(redactUrl(target));
  return Promise.all(keys.map(sha256Hex));
}

function createExecutor(options: ExecutorOptions, assertActive?: () => Promise<void>): Executor {
  const { driver, signal, secrets, manualSteps = [], stepCount = 0 } = options;
  const scrub = (text: string) => redactSecrets(text, secrets);
  const version = () => options.controlVersion?.() ?? 0;
  if (manualSteps.length && !stepCount) throw new Error("agent-not-ready");
  // A numbered call shows the agent worked on a step. Only an explicit report checks it off.
  const handled = new Set<number>();
  const navigation = navigationGuard();
  // Never reopen a site's sign-in flow from its stale opener, even after returning control.
  const openedTabs = new Set<string>();
  const pressedTargets = options.pressedTargets ?? new Set<string>();
  let replayDeclined = false;
  let lastClick: { key: string; tab: number; protect: () => Promise<void> } | undefined;
  let checkedHelp: string | undefined;
  let assignments = manualSteps.length
    ? `The user will do these steps in this stage: ${manualSteps.join(", ")}. Call handoff with each of those step numbers in order. Never do them yourself. Number each action. Use observe for any other step already done.`
    : "";
  /**
   * Why the person must sign in themselves: the page asks for a password on a site the run was
   * never given one for, typed or saved. Nothing when the run had one: it may be wrong, or used.
   */
  function missingPassword(page: PageSnapshot): RunNotice | undefined {
    const site = siteOf(page);
    if (!site || options.hadPassword(site)) return undefined;
    if (!page.controls.some((control) => control.kind === "password")) return undefined;
    return { kind: "password", site: new URL(site).host };
  }
  async function check(): Promise<void> {
    await options.waitForControl();
    signal.throwIfAborted();
    await assertActive?.();
    signal.throwIfAborted();
  }
  // The person's step always belongs to them. An earlier one blocks only until they resume.
  function reservedStep(step: number): number | undefined {
    return manualSteps.find((n) => n === step || (n < step && !handled.has(n)));
  }
  async function reportCompleted(step: number): Promise<void> {
    if (manualSteps.length) {
      if (step > stepCount || reservedStep(step) !== undefined) return;
      // The agent can verify a result already on the page without acting on it.
      handled.add(step);
    }
    await options.completed?.(step);
  }
  async function handoffStep(
    step: number,
    controlVersion: number,
    terminal?: true,
  ): Promise<boolean> {
    await options.progress?.(step);
    signal.throwIfAborted();
    if (version() !== controlVersion) return false;
    await options.handoff("", { kind: "manual-step", ...(terminal ? { terminal } : {}) });
    driver.invalidateSnapshot();
    await check();
    handled.add(step);
    return true;
  }
  async function handoffBrowser(error: unknown): Promise<boolean> {
    if (signal.aborted || !(error instanceof ProofError)) return false;
    const tab = error.tabId === undefined ? {} : { tabId: error.tabId };
    let notice: RunNotice;
    switch (error.code) {
      case "tab-read":
        // The result may be in a popup that arrived during the failed read. Protect
        // its opener before a handoff clears the tab watcher.
        await lastClick?.protect();
        notice = { kind: error.code, ...tab, reason: error.reason };
        break;
      case "other-tab":
      case "tab-recording":
        if (lastClick) openedTabs.add(lastClick.key);
        notice = { kind: error.code, ...(error.site ? { site: error.site } : {}) };
        break;
      case "dialog":
        notice = { kind: "browser-dialog", ...tab };
        break;
      case "input-blocked":
        notice = { kind: "browser-input-blocked", ...tab };
        break;
      case "off-plan":
        // A read waited for the tab to come back from a site outside the plan, and it did not.
        notice = error.site
          ? { kind: "tab-read", ...tab, reason: "off-plan", site: error.site }
          : { kind: "tab-read", ...tab, reason: "loading" };
        break;
      default:
        return false;
    }
    await options.handoff("", notice);
    driver.invalidateSnapshot();
    return true;
  }
  async function read(checkPress?: string) {
    for (;;) {
      await check();
      const before = version();
      let page;
      try {
        page = await options.step("inspect", "observe", () => driver.snapshot(checkPress));
      } catch (error) {
        // A tab or browser prompt the agent cannot use: the person handles it, then it reads again.
        if (version() === before && (await handoffBrowser(error))) continue;
        // Take over cuts a read short. Reading changes nothing, so read again once control is back.
        if (signal.aborted || version() === before) throw error;
        continue;
      }
      await check();
      if (version() !== before) continue;
      if (lastClick) {
        if (lastClick.tab !== driver.currentTabId) openedTabs.add(lastClick.key);
        if (!driver.pendingTab) lastClick = undefined;
      }
      return { page, controlVersion: before };
    }
  }
  async function observe(): Promise<Seen> {
    const { page, controlVersion } = await read();
    // Keep the assignments and as much of the person's latest update as fits beside them.
    const note = [scrub(options.takeControlNote?.() ?? ""), assignments]
      .filter(Boolean)
      .join("\n")
      .slice(-DECLINE_NOTE_MAX)
      .trim();
    assignments = "";
    return {
      page: scrubPage(page, secrets),
      controlVersion,
      ...(note ? { takeoverNote: note } : {}),
    };
  }
  /** Keep both decision loops here until the original control gives evidence or the
   * person confirms the step. The journal still says unknown: there was no release. */
  async function checkPress(error: UnconfirmedPress, ref: string, step: number): Promise<void> {
    while (!options.protectedSteps?.()?.has(step)) {
      for (const delay of [150, 500]) {
        await pause(delay, signal);
        await read(ref);
        if (options.protectedSteps?.()?.has(step)) return;
        if (driver.currentTabId !== error.tabId) break;
      }
      await options.handoff("", {
        kind: "agent-help",
        blocker: "outcome-unknown",
        pressIssue: error.issue,
        tabId: error.tabId,
      });
      await check();
    }
  }
  async function wait(ms: number, { controlVersion }: Seen): Promise<void> {
    await check();
    const until = Date.now() + ms;
    // ponytail: nothing announces a takeover here, so the wait looks for one every 250 ms.
    while (
      !signal.aborted &&
      version() === controlVersion &&
      driver.pendingTab !== "opened" &&
      Date.now() < until
    )
      await pause(Math.min(250, until - Date.now()), signal);
    signal.throwIfAborted();
  }
  /** Sites whose one password fill is spent, once the agent was told so. */
  const spentPasswords = new Set<string>();
  // Count only attempts proven not to have run. Fresh refs and a different step number
  // don't change the target. A different route gets a chance, not an unbounded retry.
  let blockedVersion = -1;
  const blockedTargets: string[] = [];
  async function execute(decision: ToolDecision, seen: Seen): Promise<ToolResult> {
    try {
      const result = await attempt(decision, seen);
      const kind = decision.tool.kind;
      if (
        (result.outcome === "ok" || result.outcome === "checked") &&
        !READS.includes(kind) &&
        kind !== "scroll"
      )
        blockedTargets.length = 0;
      return result;
    } catch (error) {
      if (away(error) && !signal.aborted) {
        driver.invalidateSnapshot();
        return {
          id: decision.id,
          outcome: "declined",
          note: `The tab is on ${error.site ?? "another site"} right now, outside the plan's sites, as when a sign-in goes back to the app. The next read waits for it to land on a plan site. Check there whether this ${decision.tool.kind} took effect before you do it again.`,
        };
      }
      const issue = error instanceof ProofError ? error.notSent : undefined;
      if (!issue || signal.aborted) {
        // Say which call and which page met it, so a failed run explains itself.
        if (error instanceof ProofError)
          error.action ??= `${decision.tool.kind} on ${driver.url || "the page"}`;
        throw error;
      }
      driver.invalidateSnapshot();
      if (version() !== seen.controlVersion) return { id: decision.id, outcome: "declined" };
      if (blockedVersion !== seen.controlVersion) {
        blockedVersion = seen.controlVersion;
        blockedTargets.length = 0;
      }
      const { tool } = decision;
      const target = "ref" in tool ? seen.page.controls.find((c) => c.ref === tool.ref) : undefined;
      const key = JSON.stringify([
        driver.currentTabId,
        seen.page.url,
        tool.kind,
        tool.kind === "switch_tab" ? tool.tab : [target?.role, target?.name, target?.href],
      ]);
      blockedTargets.push(key);
      const same = blockedTargets.filter((value) => value === key).length;
      // Like TabRunner, the agent hears why and tries again. Only the agent hands off.
      let guidance =
        "Check the current tab and find the item again using only the fresh refs. A stale ref does not mean the item is gone.";
      if (blockedTargets.length >= 2)
        guidance =
          "Try a different route to the same approved result. Check the fresh page for another control, the site's search or an already open tab. For ordinary navigation you can use a current same-site link. Never guess a URL or bypass a consent, sign-in or submission.";
      if (same >= 3)
        guidance += " If no route works, hand off with control-unavailable and name the control.";
      await wait(same > 1 ? 500 : 250, seen);
      signal.throwIfAborted();
      return {
        id: decision.id,
        outcome: "declined",
        note: `The browser did not perform this action (${issue}). ${guidance} Do not repeat any action that may have run.`,
      };
    }
  }

  /** An address on a site the plan approved, with no account in it. */
  function approved(address: string): boolean {
    if (!URL.canParse(address)) return false;
    const url = new URL(address);
    return options.draft.allowedOrigins.includes(url.origin) && !url.username && !url.password;
  }
  /** The tab is passing through a site the plan does not list: the agent hears it and goes on. */
  function away(error: unknown): error is ProofError {
    return error instanceof ProofError && error.code === "off-plan";
  }
  /** Another site is refused, and the agent hears which ones it may use. */
  function offPlan(id: string): ToolResult {
    return {
      id,
      outcome: "declined",
      note: `That site is not in the approved plan, so nothing opened. The plan's sites: ${options.draft.allowedOrigins.join(", ")}. Only the user can add a site.`.slice(
        0,
        DECLINE_NOTE_MAX,
      ),
    };
  }

  function missingControl(kind: "click" | "fill" | "credential"): Promise<never> {
    return options.step(
      kind,
      "",
      () => Promise.reject(new ProofError("stale")),
      () => "declined",
    );
  }

  async function attempt(
    decision: ToolDecision,
    { page, controlVersion }: Seen,
  ): Promise<ToolResult> {
    await check();
    const { id, step } = decision;
    if (version() !== controlVersion) return { id, outcome: "declined" };
    const command = AgentToolSchema.parse(decision.tool);
    const protectedSteps = options.protectedSteps?.();
    if (
      protectedSteps?.size &&
      (step === undefined ||
        !Number.isInteger(step) ||
        step < 1 ||
        step > stepCount ||
        protectedSteps.has(step)) &&
      ![...READS, "switch_tab", "scroll", "handoff"].includes(command.kind)
    )
      return {
        id,
        outcome: "declined",
        note: "The user had control of this step. Verify the result on the fresh page, do not act again. Number each remaining step.",
      };
    const tab = driver.currentTabId;
    const clicked =
      command.kind === "click" ? page.controls.find((item) => item.ref === command.ref) : undefined;
    const clickKey =
      clicked && JSON.stringify([tab, page.url, clicked.role, clicked.name, clicked.href]);
    async function protect(): Promise<void> {
      for (const key of await pressKeys(page, clicked)) pressedTargets.add(key);
    }
    if (
      pressedTargets.size &&
      (clicked || command.kind === "navigate" || command.kind === "open_tab")
    ) {
      const keys = await pressKeys(page, clicked, "url" in command ? command.url : undefined);
      signal.throwIfAborted();
      if (version() !== controlVersion) return { id, outcome: "declined" };
      if (keys.some((key) => pressedTargets.has(key))) {
        if (replayDeclined) {
          await options.handoff("", { kind: "action-cycle" });
          driver.invalidateSnapshot();
        }
        replayDeclined = !replayDeclined;
        return {
          id,
          outcome: "declined",
          note: "That control already received a press. Do not click again or reopen its destination. Inspect the result instead.",
        };
      }
    }
    // A sign-in API may still be fetching the one-use URL. Don't act on an old page
    // or ask for help if the browser opened its target while the model was deciding.
    if (lastClick && (command.kind === "handoff" || clickKey === lastClick.key)) {
      while (driver.pendingTab === "watching" && version() === controlVersion) {
        await pause(100, signal);
        signal.throwIfAborted();
      }
      // The site can also finish in this tab. Read that result before handing off.
      if (command.kind === "handoff") return { id, outcome: "declined" };
    }
    if (version() !== controlVersion || driver.pendingTab === "opened")
      return { id, outcome: "declined" };
    if (decision.completedStep) {
      await reportCompleted(decision.completedStep);
      signal.throwIfAborted();
      if (version() !== controlVersion) return { id, outcome: "declined" };
    }
    if (manualSteps.length) {
      const needsStep = ![...READS, "handoff"].includes(command.kind);
      if (step === undefined ? needsStep : !Number.isInteger(step) || step < 1 || step > stepCount)
        return {
          id,
          outcome: "declined",
          note: `Include the current step number (1 to ${stepCount}) with each action. Leave the user's steps to them.`,
        };
      const reserved = step === undefined ? undefined : reservedStep(step);
      if (reserved !== undefined) {
        if (!handled.has(reserved) && !(await handoffStep(reserved, controlVersion)))
          return { id, outcome: "declined" };
        return {
          id,
          outcome: "declined",
          note: `The user took over step ${reserved}. Do not perform it. Continue from the fresh page with the next unfinished step.`,
        };
      }
    }
    if (step !== undefined) {
      await options.progress?.(step);
      signal.throwIfAborted();
      if (version() !== controlVersion) return { id, outcome: "declined" };
    }
    if (clickKey && openedTabs.has(clickKey)) {
      return {
        id,
        outcome: "declined",
        note: "This already opened a tab. Check the result there. Do not click again.",
      };
    }
    // Control left the agent: a started step may have happened, an unstarted one never ran.
    const interrupted = () => signal.aborted || version() !== controlVersion;
    let outcome: ToolResult["outcome"] = "ok";
    let note: string | undefined;
    let route: string | undefined;
    let script: string | undefined;
    let image: string | undefined;
    /** A key, typing or a script: one dispatch, logged, that the person can interrupt. */
    async function pageCommand(
      tool: Extract<AgentTool, { kind: "evaluate" | "press_key" | "type" }>,
    ): Promise<{
      outcome: ToolResult["outcome"];
      result?: ScriptOutcome | "pressed" | "typed" | "password";
    }> {
      const dispatch = { started: false };
      let kind: JournalEntry["kind"] = "script";
      let label = "script";
      if (tool.kind === "type") [kind, label] = ["type", "text"];
      else if (tool.kind === "press_key")
        [kind, label] = ["key", [...tool.modifiers, tool.key].join("+")];
      try {
        const result = await options.step(
          kind,
          label,
          async () => {
            await check();
            if (interrupted()) throw new Error("browser-interrupted");
            dispatch.started = true;
            switch (tool.kind) {
              case "evaluate":
                return driver.evaluate(tool.script);
              case "type":
                return driver.typeText(tool.text);
              case "press_key": {
                const key = resolveKey(tool.key);
                if (!key) throw new ProofError("input");
                return driver.pressKey(key, tool.modifiers);
              }
            }
          },
          (error) => {
            if (error.notSent) return "declined";
            if (interrupted() || error.code === "dialog")
              return dispatch.started ? "unknown" : "declined";
            return "failed";
          },
        );
        return { outcome: "ok", result };
      } catch (error) {
        if (away(error)) throw error;
        if (version() === controlVersion && !(await handoffBrowser(error))) throw error;
        signal.throwIfAborted();
        return { outcome: dispatch.started ? "unknown" : "declined" };
      }
    }
    if (command.kind === "click" || command.kind === "navigate" || command.kind === "switch_tab") {
      let target: string | number | (string | null)[];
      if (command.kind === "click") {
        if (!clicked) return missingControl("click");
        target = [clicked.role, clicked.name, clicked.href];
      } else target = command.kind === "navigate" ? command.url : command.tab;
      route = JSON.stringify([
        step,
        page.tabs?.find((tab) => tab.current)?.tab,
        page.url,
        command.kind,
        target,
      ]);
      if (navigation.check(route, page.text, controlVersion) !== "allow") {
        return {
          id,
          outcome: "declined",
          note: "Navigation cycle blocked. This action did not run. Do not repeat the same route. Check the current page against the plan, continue with the next step only if verified, or hand off if blocked.",
        };
      }
    }
    if (command.kind === "observe") {
      // The fresh observation below is the tool's entire result.
    } else if (command.kind === "scroll") {
      try {
        const moved = await options.step(
          "scroll",
          command.direction,
          () => driver.scroll(command.direction),
          (error) => {
            if (error.code === "dialog" || error.notSent) return "declined";
            return interrupted() ? "unknown" : "failed";
          },
        );
        if (!moved) {
          outcome = "declined";
          note =
            "Nothing moved. This is the end in that direction. Wait if more should load, or try another route.";
        }
      } catch (error) {
        if (version() === controlVersion && !(await handoffBrowser(error))) throw error;
        signal.throwIfAborted();
        // Take over cut the scroll short. The fresh page read after it is the whole result, so
        // the agent hears that it did not run.
        outcome = "declined";
      }
    } else if (command.kind === "switch_tab") {
      // Only a tab the page listed. Switching shows another tab and changes nothing on a site.
      const target = page.tabs?.find((item) => item.tab === command.tab);
      if (!target)
        return {
          id,
          outcome: "declined",
          note: `There is no tab ${command.tab}. The page lists ${page.tabs?.map(({ tab }) => tab).join(", ") || "no other tabs"}.`,
        };
      try {
        await options.step(
          "switch",
          scrub(target.url),
          () => driver.switchTab(command.tab),
          (error) =>
            interrupted() || error.code === "dialog" || error.notSent ? "declined" : "failed",
        );
      } catch (error) {
        if (version() === controlVersion && !(await handoffBrowser(error))) throw error;
        signal.throwIfAborted();
        outcome = "declined";
      }
    } else if (command.kind === "open_tab") {
      if (command.url !== scrub(command.url)) throw new Error("agent-secret-blocked");
      if (!driver.canOpenTab()) return { id, outcome: "declined" };
      if (!approved(command.url)) return offPlan(id);
      const dispatch = { started: false };
      try {
        await options.step(
          "navigate",
          redactUrl(command.url),
          async () => {
            await check();
            if (interrupted()) throw new Error("browser-interrupted");
            dispatch.started = true;
            await driver.openTab(command.url);
          },
          () => (!interrupted() ? "failed" : dispatch.started ? "unknown" : "declined"),
        );
      } catch (error) {
        if (!interrupted() || signal.aborted) throw error;
        outcome = dispatch.started ? "unknown" : "declined";
      }
    } else if (command.kind === "handoff") {
      const { blocker } = command;
      // A model asking for a check is not proof of a failed control. Both loops read again
      // after a decline. Allow one check per step and turn, even if the page looks identical.
      const checkKey = `${controlVersion}:${step ?? 0}`;
      if (
        checkedHelp !== checkKey &&
        (blocker === "control-unavailable" ||
          blocker === "outcome-unknown" ||
          blocker === "unexpected-page" ||
          blocker === "account-unverified")
      ) {
        checkedHelp = checkKey;
        driver.invalidateSnapshot();
        return {
          id,
          outcome: "declined",
          note: "Verify this approved step yourself on the fresh page. Use current controls to inspect the planned candidate, history and labels, or switch to the result tab. Do not repeat an action or send anything to test it. Continue if verified. If still blocked, name the exact missing evidence and the one action only the user can take.",
        };
      }
      // A password field elsewhere on the page does not turn an approval into a sign-in.
      const password = !blocker || blocker === "login-required" ? missingPassword(page) : undefined;
      const notice: RunNotice | undefined = blocker ? { kind: "agent-help", blocker } : undefined;
      await options.handoff(scrub(command.message), password ?? notice);
      driver.invalidateSnapshot();
    } else if (command.kind === "wait") {
      // Like a page read, it changes nothing: the fresh page read after it is the result.
      await wait(command.seconds * 1000, { page, controlVersion });
    } else if (command.kind === "screenshot") {
      try {
        image = await options.step("inspect", "screenshot", () => driver.screenshot());
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProofError && error.code === "capture") {
          // A picture changes nothing on the page: the agent reads it instead and goes on.
          note = `Chrome did not take the screenshot${error.detail ? ` (${error.detail})` : ""}. Use observe to read the page instead.`;
        } else if (away(error)) throw error;
        else if (version() === controlVersion && !(await handoffBrowser(error))) throw error;
        signal.throwIfAborted();
        outcome = "declined";
      }
    } else if (
      command.kind === "evaluate" ||
      command.kind === "press_key" ||
      command.kind === "type"
    ) {
      if (command.kind !== "press_key") {
        const text = command.kind === "evaluate" ? command.script : command.text;
        if (text !== scrub(text)) throw new Error("agent-secret-blocked");
      }
      const done = await pageCommand(command);
      outcome = done.outcome;
      const result = typeof done.result === "object" ? done.result : undefined;
      if (done.result === "password" || result?.kind === "password") {
        outcome = "declined";
        note =
          command.kind === "evaluate"
            ? "No script ran: a password field on this page holds a password, and a script could read it. Submit or leave the sign-in form first, or use click, fill and press_key."
            : "Nothing was typed: a password field on this page holds a password. Use fill on the account field, so the password never goes with another account, or submit the form.";
      } else if (result?.kind === "value") {
        script = scrub(result.text);
      } else if (result?.kind === "threw") {
        outcome = "declined";
        note = `The script threw: ${scrub(result.text)}`.slice(0, DECLINE_NOTE_MAX);
      } else if (result?.kind === "timeout") {
        // It may still be running, and may still act.
        outcome = "unknown";
      }
    } else {
      const action = command;
      if (action.kind === "fill" && action.text !== scrub(action.text))
        throw new Error("agent-secret-blocked");
      if (action.kind === "navigate" && action.url !== scrub(action.url))
        throw new Error("agent-secret-blocked");
      let control = "";
      let url = driver.url;
      // The password belongs to one site: the one the page the agent read is on.
      const site = siteOf(page);
      if (action.kind === "credential" && !options.hasPassword(site)) {
        // The page never shows what a field holds, so the agent may ask for the one fill again
        // before it submits, or the browser may have filled its own saved password. Say so once.
        // No password, or asked again: the person signs in.
        const filledBefore = options.hadPassword(site);
        if (
          !spentPasswords.has(site) &&
          (filledBefore || (await driver.passwordFilled(action.ref).catch(() => false)))
        ) {
          spentPasswords.add(site);
          return {
            id,
            outcome: "declined",
            note: filledBefore
              ? "The password for this site was already filled once in this run and cannot be filled again. Submit the form if it is still open. If the site refused the password, hand off with login-required."
              : "The browser already filled its saved password in this field. Submit the form if it already shows the planned account or the plan names none. Typing another account clears that password. If the site refuses it, hand off with login-required.",
          };
        }
        await options.handoff(
          "",
          missingPassword(page) ?? { kind: "agent-help", blocker: "login-required" },
        );
        driver.invalidateSnapshot();
        return { id, outcome: "declined" };
      }
      if (action.kind === "navigate") {
        if (!approved(action.url)) return offPlan(id);
        url = redactUrl(action.url);
        control = url;
      } else {
        const target = page.controls.find((item) => item.ref === action.ref);
        if (!target) return missingControl(action.kind);
        control = target.name || target.role;
        if (action.kind === "click" && target.href && !approved(target.href))
          return {
            id,
            outcome: "declined",
            note: `"${scrub(control).slice(0, 80)}" opens ${URL.parse(target.href)?.host ?? "another site"}, which is not one of the plan's sites, so Enarro did not click it. Use another control. Only the user can add a site.`,
          };
      }
      const label = scrub(control).slice(0, 160);
      const askedAt = Date.now();
      // The approved plan is the permission. Only a click that may pay, send, delete or grant
      // access, on a step the plan did not mark, asks the person first: for that one action.
      // ponytail: the step is the model's own claim (decision.step), so a page that talks the
      // model into naming a marked step lets any consequential click on it through, "Delete
      // account" included. Upgrade: the planner names the expected control for each marked step
      // ("Allow" on step 5), and a marked step passes only a consequential control of that name.
      const marked = step !== undefined && options.consequentialSteps.includes(step);
      // A control that may send, pay or delete gets the careful click, which never repeats.
      const careful = action.kind === "click" && isConsequential(control);
      // A minimized window or one on another desktop gives the video no frames. Act only on a
      // page the video can show: wait, with the video paused, until the person brings it back.
      if (options.hidden && !(await driver.visible())) {
        await options.hidden(true);
        try {
          while (!signal.aborted && !(await driver.visible())) await pause(1_000, signal);
        } finally {
          await options.hidden(false);
        }
        await check();
      }
      let answer: ApprovalAnswer = { approved: true };
      if (careful && !marked) {
        answer = await options.approve(action, scrub(control), scrub(url));
        await check();
      } else {
        await options.acting(action, scrub(control), scrub(url));
      }
      if (answer.approved && version() === controlVersion) {
        const dispatch = { started: false };
        try {
          await options.step(
            action.kind,
            label,
            async () => {
              await check();
              if (version() !== controlVersion) throw new Error("browser-interrupted");
              dispatch.started = true;
              switch (action.kind) {
                case "click":
                  await driver.click(action.ref, careful);
                  break;
                case "fill":
                  await driver.fill(action.ref, action.text);
                  break;
                case "navigate":
                  await driver.navigate(action.url);
                  break;
                case "credential":
                  await options.fillCredential(action.ref, site);
                  break;
              }
            },
            (error) => {
              if (error.notSent || error.code === "input-blocked") return "declined";
              if (error.code === "click-unknown" || error.code === "field-unknown")
                return "unknown";
              if (interrupted() || error.code === "dialog")
                return dispatch.started ? "unknown" : "declined";
              return "failed";
            },
          );
        } catch (error) {
          const blocked =
            error instanceof ProofError && (error.code === "input-blocked" || error.notSent);
          if (
            careful &&
            clicked &&
            dispatch.started &&
            !signal.aborted &&
            !blocked &&
            (error instanceof UnconfirmedPress ||
              interrupted() ||
              (error instanceof ProofError && error.code === "dialog"))
          ) {
            await protect();
            if (error instanceof UnconfirmedPress && step && step <= stepCount) {
              await check();
              await checkPress(error, action.ref, step);
              if (manualSteps.length) handled.add(step);
              return { id, outcome: "checked" };
            }
          }
          if (away(error)) throw error;
          if (version() === controlVersion && !(await handoffBrowser(error))) throw error;
          signal.throwIfAborted();
          // A missing move is refused before the press; a confirmed dialog can interrupt a click
          // that was already sent. An unknown action must never be repeated.
          outcome = dispatch.started && !blocked ? "unknown" : "declined";
        }
      } else {
        outcome = "declined";
        // Only the person's own skip carries a note; a takeover or stop leaves none. Scrubbed
        // once, here, then cut to fit, since a redaction can make it longer.
        note =
          answer.approved || !answer.note
            ? undefined
            : scrub(answer.note).slice(0, DECLINE_NOTE_MAX);
        await options.declined(action.kind, label, askedAt, note);
      }
    }
    if (outcome === "ok" && !interrupted()) {
      if (clickKey) {
        lastClick = { key: clickKey, tab, protect };
      } else if (!READS.includes(command.kind)) {
        lastClick = undefined;
      }
      if (route) navigation.record(route, page.text);
      else if (!READS.includes(command.kind) && command.kind !== "scroll") navigation.reset();
    }
    if (manualSteps.length && step !== undefined && outcome === "ok") handled.add(step);
    return {
      id,
      outcome,
      ...(note ? { note } : {}),
      ...(script === undefined ? {} : { script }),
      ...(image ? { image } : {}),
    };
  }

  return {
    observe,
    execute,
    wait,
    async endSetup(result, { controlVersion }): Promise<never> {
      await check();
      if (version() !== controlVersion) throw new Error("agent-interrupted");
      if (!options.preparing || result.step > stepCount || reservedStep(result.step) !== undefined)
        throw new RunError("model-invalid-response", "The agent cannot end setup on this step.");
      await options.progress?.(result.step);
      signal.throwIfAborted();
      if (version() !== controlVersion) throw new Error("agent-interrupted");
      throw new SetupStop(result);
    },
    async finish(message, { controlVersion }, completedStep) {
      await check();
      if (version() !== controlVersion) throw new Error("agent-interrupted");
      if (completedStep) {
        await reportCompleted(completedStep);
        signal.throwIfAborted();
        if (version() !== controlVersion) throw new Error("agent-interrupted");
      }
      // Both providers have ended this stage. Give the person every remaining turn, but do
      // not report success if the agent skipped its own steps. There is no next decision.
      for (const step of manualSteps) {
        if (!handled.has(step) && !(await handoffStep(step, version(), true)))
          throw new Error("agent-interrupted");
      }
      if (manualSteps.length && handled.size < stepCount)
        throw new RunError(
          "model-invalid-response",
          `The AI stopped with ${stepCount - handled.size} of its steps left. Check the plan before trying again.`,
        );
      return scrub(message);
    },
  };
}

/** The site of the page the agent read. */
function siteOf(page: PageSnapshot): string {
  return URL.canParse(page.url) ? new URL(page.url).origin : "";
}

/** Resolves after `ms`, or at once when the run stops. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { once: true });
  });
}
