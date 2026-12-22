import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROOF_ORIGIN, type JournalEntry, type Recording } from "../../shared/protocol";
import { browserPage } from "./snapshot-script";
import { keyEvents, resolveKey } from "./keys";
import { MAX_RUN_TABS, type PageSnapshot } from "@enarro/shared";
import { approvedOrigins, originPermission, redactUrl, requireAllowedUrl } from "./safety";
import { RUN_WALL_MS } from "../agent/budget.ts";
import type * as DriverModule from "./driver";
import type * as CredentialModule from "./credentials";

type TestTab = Pick<
  chrome.tabs.Tab,
  "id" | "url" | "pendingUrl" | "status" | "title" | "windowId" | "index"
>;
interface ScriptOptions {
  target: { tabId: number; documentIds?: string[]; frameIds?: number[] };
  args: Parameters<typeof browserPage>;
}

const origin = "https://example.com";
const clickRef = "cfb56771-5b9c-4b5c-9066-486ca1480d75";
const textRef = "a1674b6e-cf6f-49c2-8472-87ff101826a8";
const passwordRef = "65be4c66-cedb-4d4e-92db-a49301754972";
let driverModule: typeof DriverModule;
let credentialModule: typeof CredentialModule;
let tab: TestTab;
let documentId: string;
let controls: PageSnapshot["controls"];
let detach: ((source: chrome.debugger.Debuggee) => void) | undefined;
type DebuggerListener = (
  source: chrome.debugger.DebuggerSession,
  method: string,
  params?: object,
) => void;
const debuggerListeners = new Set<DebuggerListener>();
const onCreatedNavigationTarget = {
  addListener: vi.fn<typeof chrome.webNavigation.onCreatedNavigationTarget.addListener>(),
  removeListener: vi.fn(),
};
let removed: ((tabId: number) => void) | undefined;
// Tabs the run opened, beside the first tab. shown: the tab Chrome shows in the focused window.
let others: Map<number, TestTab>;
let shown: number;
const create = vi.fn<(properties: chrome.tabs.CreateProperties) => Promise<TestTab>>();
const get = vi.fn<(tabId: number) => Promise<TestTab>>();
const update =
  vi.fn<(tabId: number, properties: chrome.tabs.UpdateProperties) => Promise<TestTab>>();
const contains = vi.fn<(permissions: chrome.permissions.Permissions) => Promise<boolean>>();
const attach = vi.fn<() => Promise<void>>();
const sendCommand =
  vi.fn<(target: chrome.debugger.Debuggee, method: string, params?: unknown) => Promise<unknown>>();
const executeScript = vi.fn<(options: ScriptOptions) => Promise<unknown>>();
const query = vi.fn<() => Promise<Pick<chrome.tabs.Tab, "id">[]>>();
const focusWindow = vi.fn<() => Promise<void>>();

function tabById(id: number): TestTab | undefined {
  return id === tab.id ? tab : others.get(id);
}

function testRecording(): Recording {
  return {
    id: "run-1",
    title: "Fixture",
    source: "tab",
    status: "recording",
    owner: "offscreen",
    tabId: 1,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    endedAt: null,
    durationMs: 0,
    bytes: 0,
    chunks: 0,
    mimeType: "video/webm",
    width: 1440,
    height: 900,
    error: null,
  };
}

function snapshot(tabId = 1): PageSnapshot {
  return {
    kind: "snapshot",
    url: redactUrl(tabById(tabId)?.url ?? ""),
    controls,
    truncated: false,
    text: "Example page",
    textTruncated: false,
  };
}

function scriptResult(result: unknown) {
  return [{ frameId: 0, documentId, result }];
}

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  detach = undefined;
  debuggerListeners.clear();
  removed = undefined;
  others = new Map();
  shown = 1;
  documentId = "document-1";
  tab = {
    id: 1,
    windowId: 1,
    index: 0,
    url: `${origin}/start`,
    status: "complete",
  };
  controls = [
    { ref: clickRef, role: "button", name: "Save note", kind: "click", href: null },
    { ref: textRef, role: "textbox", name: "Note", kind: "text", href: null },
    { ref: passwordRef, role: "textbox", name: "Password", kind: "password", href: null },
  ];
  get.mockImplementation((tabId) => {
    const found = tabById(tabId);
    return found
      ? Promise.resolve({ ...found, active: shown === tabId })
      : Promise.reject(new Error("No tab"));
  });
  update.mockImplementation((tabId, properties) => {
    const found = tabById(tabId);
    if (!found) return Promise.reject(new Error("No tab"));
    if (properties.url !== undefined) found.url = properties.url;
    if (properties.active) shown = tabId;
    return Promise.resolve({ ...found });
  });
  create.mockImplementation(({ url = "" }) => {
    const id = 2 + others.size;
    others.set(id, { id, index: id - 1, windowId: 1, url, status: "complete", title: `Tab ${id}` });
    shown = id;
    return get(id);
  });
  query.mockImplementation(() => Promise.resolve([{ id: shown }]));
  focusWindow.mockResolvedValue();
  contains.mockResolvedValue(true);
  attach.mockResolvedValue();
  sendCommand.mockResolvedValue(undefined);
  executeScript.mockImplementation(({ args, target }) => {
    if (args[0].kind === "snapshot") return Promise.resolve(scriptResult(snapshot(target.tabId)));
    if (args[0].kind === "point")
      return Promise.resolve(scriptResult({ kind: "point", x: 30, y: 40 }));
    if (args[0].kind === "scroll") return Promise.resolve(scriptResult({ kind: "scrolled" }));
    return Promise.resolve(scriptResult({ kind: "filled" }));
  });
  vi.stubGlobal("chrome", {
    permissions: { contains },
    webNavigation: { onCreatedNavigationTarget },
    tabs: {
      create,
      get,
      update,
      query,
      onRemoved: {
        addListener: (listener: (tabId: number) => void) => {
          removed = listener;
        },
      },
    },
    windows: { update: focusWindow },
    debugger: {
      attach,
      detach: vi.fn<() => Promise<void>>().mockResolvedValue(),
      sendCommand,
      onEvent: {
        addListener: (listener: DebuggerListener) => {
          debuggerListeners.add(listener);
        },
        removeListener: (listener: DebuggerListener) => {
          debuggerListeners.delete(listener);
        },
      },
      onDetach: {
        addListener: (listener: (source: chrome.debugger.Debuggee) => void) => {
          detach = listener;
        },
      },
    },
    scripting: { executeScript },
  });
  driverModule = await import("./driver");
  credentialModule = await import("./credentials");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function driver(
  origins: readonly string[] = [origin],
  followTabs = false,
  conversation?: DriverModule.ConversationTabs,
  followSiteTabs = false,
) {
  await driverModule.prepareBrowser("run-1", 1, origins);
  return driverModule.createBrowserDriver(
    "run-1",
    1,
    new AbortController().signal,
    followTabs,
    conversation,
    followSiteTabs,
  );
}

function debuggerEvent(...args: Parameters<DebuggerListener>): void {
  for (const listener of debuggerListeners) listener(...args);
}

/** A page reported a popup; Chrome does not identify its target tab in this event. */
function popup(sourceTabId = 1): void {
  debuggerEvent({ tabId: sourceTabId }, "Page.windowOpen");
}

/** The opened tab goes to another page on its own, as a sign-in redirect does. */
function moveTab(id: number, url: string): void {
  const moved = others.get(id);
  if (!moved) throw new Error(`No tab ${id}`);
  moved.url = url;
}

/** The tab closes, as a sign-in window does once it is done. */
function closeTab(id: number): void {
  others.delete(id);
  if (shown === id) shown = 1;
  removed?.(id);
}

const mutationKinds = ["navigate", "fill", "scroll", "click", "credential"] as const;

function mutation(
  browser: DriverModule.AgentBrowserDriver,
  kind: (typeof mutationKinds)[number],
): Promise<unknown> {
  switch (kind) {
    case "navigate":
      return browser.navigate(`${origin}/next`);
    case "fill":
      return browser.fill(textRef, "A note");
    case "scroll":
      return browser.scroll("down");
    case "click":
      return browser.click(clickRef, true);
    case "credential": {
      const credentials = new credentialModule.RunCredentials("run-1", origin);
      return browser.fillCredential(passwordRef, credentials, credentials.add("local-password"));
    }
  }
}

describe("approved browser sessions", () => {
  it("waits for Chrome's debugging bar to shorten the tab before a recording reads its size", async () => {
    // No session of Enarro's was on, so attaching brings the bar; the tab reports its new height a
    // little later. (The other tests' tabs state no height, so they do not wait.)
    const heights: number[] = [];
    get.mockImplementation(() => {
      heights.push(attach.mock.calls.length && heights.length > 2 ? 757 : 813);
      return Promise.resolve({ ...tab, height: heights.at(-1) });
    });
    await driver();
    // Without the wait, the last read before a recording starts would still be the taller tab.
    expect(heights.at(-1)).toBe(757);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("checks a surviving debugger read-only and never attaches again after cancellation", async () => {
    sendCommand.mockRejectedValueOnce(new Error("not attached"));
    await expect(driverModule.prepareBrowser("run-1", 1, [origin], "resume")).rejects.toMatchObject(
      { code: "attach" },
    );
    expect(attach).not.toHaveBeenCalled();
    expect(sendCommand.mock.calls.map(([, name]) => name)).toEqual(["Page.getFrameTree"]);
    await driverModule.prepareBrowser("run-1", 1, [origin], "resume");
    expect(attach).not.toHaveBeenCalled();
  });

  it("requires host permission before attaching", async () => {
    contains.mockResolvedValue(false);
    await expect(driver()).rejects.toMatchObject({ code: "permission" });
    expect(attach).not.toHaveBeenCalled();
    expect(executeScript).not.toHaveBeenCalled();
  });

  it.each(["url", "pendingUrl"] as const)(
    "rejects an unapproved %s before attaching",
    async (key) => {
      tab[key] = "https://unapproved.example/start";
      await expect(driver()).rejects.toMatchObject({ code: "origin" });
      expect(attach).not.toHaveBeenCalled();
    },
  );

  it("copies approved origins and rejects changes to an existing session", async () => {
    const origins = [origin];
    const browser = await driver(origins);
    origins.push("https://unapproved.example");
    await expect(driverModule.prepareBrowser("run-1", 1, origins)).rejects.toMatchObject({
      code: "origin",
    });
    await expect(browser.navigate("https://unapproved.example/start")).rejects.toMatchObject({
      code: "origin",
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("rechecks pending navigation and permission before acting", async () => {
    const browser = await driver();
    await browser.snapshot();
    const scriptCalls = executeScript.mock.calls.length;
    tab.pendingUrl = "https://unapproved.example/";
    // Nothing goes out to a page leaving the plan. The tab stays the run's, for a redirect.
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({
      code: "off-plan",
      site: "unapproved.example",
    });
    expect(browser.signal.aborted).toBe(false);
    expect(executeScript).toHaveBeenCalledTimes(scriptCalls);

    await driverModule.releaseBrowser("run-1");
    delete tab.pendingUrl;
    const next = await driver();
    await next.snapshot();
    contains.mockResolvedValue(false);
    await expect(next.fill(textRef, "A note")).rejects.toMatchObject({ code: "permission" });
  });

  it("freezes approval metadata and rejects stale refs after every mutation", async () => {
    const browser = await driver();
    const page = await browser.snapshot();
    expect(Object.isFrozen(page)).toBe(true);
    expect(Object.isFrozen(page.controls)).toBe(true);
    expect(Object.isFrozen(page.controls[0])).toBe(true);
    await browser.fill(textRef, "A note");
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "stale" });
    await browser.snapshot();
    await expect(browser.scroll("down")).resolves.toBe(true);
    await expect(browser.fill(textRef, "Another note")).rejects.toMatchObject({ code: "stale" });
    await browser.snapshot();
    browser.invalidateSnapshot();
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "stale" });
  });

  it("rejects refs from a changed document before sending mouse events", async () => {
    const browser = await driver();
    await browser.snapshot();
    documentId = "document-2";
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "stale" });
    expect(
      sendCommand.mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(0);
  });

  it("blocks an unapproved link before looking up its click point", async () => {
    controls = [
      {
        ref: clickRef,
        role: "link",
        name: "Other site",
        kind: "click",
        href: "https://unapproved.example/",
      },
    ];
    const browser = await driver();
    await browser.snapshot();
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "origin" });
    expect(executeScript).toHaveBeenCalledTimes(1);
  });

  it("checks host permission for an approved link destination before clicking", async () => {
    const destination = "https://other.example";
    controls = [
      { ref: clickRef, role: "link", name: "Other site", kind: "click", href: `${destination}/` },
    ];
    const browser = await driver([origin, destination]);
    await browser.snapshot();
    contains.mockImplementation((permissions) =>
      Promise.resolve(!permissions.origins?.includes(`${destination}/*`)),
    );
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "permission" });
    expect(
      sendCommand.mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(0);
  });

  it("checks the link before each mouse event and leaves a page that moves away after release to the next read", async () => {
    const browser = await driver();
    await browser.snapshot();
    let mouseEvents = 0;
    sendCommand.mockImplementation((_target, method) => {
      if (method === "Input.dispatchMouseEvent") {
        mouseEvents += 1;
        if (mouseEvents === 3) tab.pendingUrl = "https://unapproved.example/";
      }
      return Promise.resolve();
    });
    // The release went out: the click happened, wherever the page goes next.
    await expect(browser.click(clickRef, true)).resolves.toEqual({ x: 30, y: 40 });
    expect(
      executeScript.mock.calls.filter(([options]) => options.args[0].kind === "point"),
    ).toHaveLength(3);
    expect(browser.signal.aborted).toBe(false);
  });

  it.each(["detach", "close"] as const)("aborts when Chrome reports %s", async (event) => {
    const browser = await driver();
    if (event === "detach") detach?.({ tabId: 1 });
    else removed?.(1);
    expect(browser.signal.aborted).toBe(true);
    await expect(browser.snapshot()).rejects.toMatchObject({ code: "stopped" });
  });

  it("only resolves passwords through one-use origin and run-bound local handles", async () => {
    const browser = await driver();
    const credentials = new credentialModule.RunCredentials("run-1", origin);
    const reference = credentials.add("private-password");
    await browser.snapshot();
    await expect(browser.fill(passwordRef, "not-a-password-path")).rejects.toMatchObject({
      code: "stale",
    });
    await browser.snapshot();
    await browser.fillCredential(passwordRef, credentials, reference);
    await browser.snapshot();
    await expect(browser.fillCredential(passwordRef, credentials, reference)).rejects.toMatchObject(
      { code: "credential" },
    );
    expect(JSON.stringify(snapshot())).not.toContain("private-password");
    const other = new credentialModule.RunCredentials("another-run", origin);
    await browser.snapshot();
    await expect(
      browser.fillCredential(passwordRef, other, other.add("other-password")),
    ).rejects.toMatchObject({ code: "credential" });
    const wrongOrigin = new credentialModule.RunCredentials("run-1", "https://other.example");
    await browser.snapshot();
    await expect(
      browser.fillCredential(passwordRef, wrongOrigin, wrongOrigin.add("other-password")),
    ).rejects.toMatchObject({ code: "origin" });
  });

  it("accepts credential lifetimes up to the longest run", () => {
    const credentials = new credentialModule.RunCredentials("run-1", origin);
    expect(typeof credentials.add("local-password", RUN_WALL_MS)).toBe("symbol");
    expect(() => credentials.add("local-password", RUN_WALL_MS + 1)).toThrow();
  });

  it("keeps the one password fill when the page refused it before typing, and spends it after", async () => {
    const browser = await driver();
    const credentials = new credentialModule.RunCredentials("run-1", origin);
    const reference = credentials.add("private-password");
    for (const [kind, code] of [
      ["stale", "stale"],
      ["blocked", "target-blocked"],
    ] as const) {
      await browser.snapshot();
      executeScript.mockResolvedValueOnce(scriptResult({ kind }));
      await expect(
        browser.fillCredential(passwordRef, credentials, reference),
      ).rejects.toMatchObject({ code, notSent: code });
    }
    await browser.snapshot();
    await browser.fillCredential(passwordRef, credentials, reference);
    await browser.snapshot();
    await expect(browser.fillCredential(passwordRef, credentials, reference)).rejects.toMatchObject(
      { code: "credential", notSent: undefined },
    );
    // An answer from another document proves nothing, so the fill counts as spent.
    const next = credentials.add("private-password");
    await browser.snapshot();
    executeScript.mockImplementationOnce(() => {
      documentId = "document-2";
      return Promise.resolve(scriptResult({ kind: "stale" }));
    });
    await expect(browser.fillCredential(passwordRef, credentials, next)).rejects.toMatchObject({
      code: "field-unknown",
    });
  });

  it.each(["fill", "credential", "scroll"] as const)(
    "reads again instead of ending when the address changed before %s",
    async (kind) => {
      const browser = await driver();
      await browser.snapshot();
      tab.url = `${origin}/signed-in`;
      const before = executeScript.mock.calls.length;
      await expect(mutation(browser, kind)).rejects.toMatchObject({ code: "stale" });
      expect(executeScript).toHaveBeenCalledTimes(before);
    },
  );

  it("keeps the local fixture at eleven journal steps after refreshing filled refs", async () => {
    tab.url = `${PROOF_ORIGIN}/start`;
    const paths = ["/start", "/details", "/done", "/finish"];
    let pathIndex = 0;
    executeScript.mockImplementation(({ args }) => {
      if (args[0].kind === "snapshot") {
        const path = paths[pathIndex];
        controls =
          path === "/start"
            ? [
                {
                  ref: clickRef,
                  role: "link",
                  name: "Start the walkthrough",
                  kind: "click",
                  href: `${PROOF_ORIGIN}/details`,
                },
              ]
            : path === "/details"
              ? [
                  {
                    ref: passwordRef,
                    role: "textbox",
                    name: "Test password",
                    kind: "password",
                    href: null,
                  },
                  {
                    ref: clickRef,
                    role: "button",
                    name: "Send test note",
                    kind: "click",
                    href: null,
                  },
                ]
              : path === "/done"
                ? [
                    {
                      ref: clickRef,
                      role: "link",
                      name: "Show result",
                      kind: "click",
                      href: `${PROOF_ORIGIN}/finish`,
                    },
                  ]
                : [];
        return Promise.resolve(scriptResult(snapshot()));
      }
      if (args[0].kind === "point")
        return Promise.resolve(scriptResult({ kind: "point", x: 30, y: 40 }));
      return Promise.resolve(scriptResult({ kind: "filled" }));
    });
    sendCommand.mockImplementation((_target, method, params) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        typeof params === "object" &&
        params &&
        "type" in params &&
        params.type === "mouseReleased"
      ) {
        pathIndex += 1;
        tab.url = `${PROOF_ORIGIN}${paths[pathIndex]}`;
        documentId = `document-${pathIndex}`;
      }
      return Promise.resolve();
    });
    await driverModule.prepareBrowser("run-1", 1);
    const { runFixtureProof } = await import("./proof");
    const recording = testRecording();
    const entries: JournalEntry[] = [];
    await runFixtureProof(recording, {
      signal: new AbortController().signal,
      onEntry: (entry) => {
        entries.push(entry);
        return Promise.resolve();
      },
    });
    expect(entries).toHaveLength(11);
    expect(entries.every((entry) => entry.outcome === "ok")).toBe(true);
    expect(contains).not.toHaveBeenCalled();
    expect(
      executeScript.mock.calls.filter(([options]) => options.args[0].kind === "snapshot"),
    ).toHaveLength(5);
  });
});

describe("takeover interrupts", () => {
  it.each(mutationKinds)(
    "stops %s while a guard is pending and keeps the session resumable",
    async (kind) => {
      const browser = await driver();
      await browser.snapshot();
      executeScript.mockClear();
      sendCommand.mockClear();
      const pending = Promise.withResolvers<TestTab>();
      const requested = Promise.withResolvers<undefined>();
      get.mockImplementationOnce(() => {
        requested.resolve(undefined);
        return pending.promise;
      });
      const running = mutation(browser, kind);
      const interrupted = expect(running).rejects.toMatchObject({
        code: "interrupted",
        message: "browser-interrupted",
      });
      await requested.promise;
      browser.interrupt();
      await interrupted;
      pending.resolve({ ...tab });
      expect(update).not.toHaveBeenCalled();
      expect(executeScript).not.toHaveBeenCalled();
      expect(sendCommand).not.toHaveBeenCalled();
      expect(browser.signal.aborted).toBe(false);
      await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "stale" });
      await expect(browser.snapshot()).resolves.toMatchObject({ documentId });
    },
  );

  it.each(mutationKinds)("rechecks cancellation inside the queued %s callback", async (kind) => {
    const browser = await driver();
    await browser.snapshot();
    executeScript.mockClear();
    sendCommand.mockClear();
    const safety = await import("./safety");
    const originalBounded = safety.bounded;
    vi.spyOn(safety, "bounded").mockImplementationOnce((action, signal) =>
      originalBounded(() => {
        browser.interrupt();
        return action();
      }, signal),
    );
    await expect(mutation(browser, kind)).rejects.toMatchObject({ code: "interrupted" });
    expect(update).not.toHaveBeenCalled();
    expect(executeScript).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();
    expect(browser.signal.aborted).toBe(false);
  });

  it("reports interruption after navigation was sent without undoing or repeating it", async () => {
    const browser = await driver();
    const pending = Promise.withResolvers<TestTab>();
    const sent = Promise.withResolvers<undefined>();
    update.mockImplementationOnce(() => {
      sent.resolve(undefined);
      return pending.promise;
    });
    const running = browser.navigate(`${origin}/next`);
    const interrupted = expect(running).rejects.toMatchObject({ code: "interrupted" });
    await sent.promise;
    browser.interrupt();
    await interrupted;
    tab.url = `${origin}/next`;
    pending.resolve({ ...tab });
    expect(update).toHaveBeenCalledOnce();
    expect(browser.signal.aborted).toBe(false);
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${origin}/next` });
    expect(update).toHaveBeenCalledOnce();
  });

  it.each([
    [1, "covered", 0],
    [2, "target-moved", 1],
    [3, "click-unknown", 2],
  ] as const)("distinguishes a changed click target at probe %i", async (badProbe, code, count) => {
    const browser = await driver();
    await browser.snapshot();
    let probe = 0;
    executeScript.mockImplementation(() => {
      const changed = ++probe === badProbe;
      return Promise.resolve(
        scriptResult(
          changed && badProbe === 1
            ? { kind: "covered" }
            : { kind: "point", x: changed ? 50 : 30, y: 40 },
        ),
      );
    });
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code });
    expect(
      sendCommand.mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(count);
  });

  it("keeps the pressed point when a row animates under the pointer", async () => {
    const browser = await driver();
    const button = new PageButton();
    button.label = "Open thread";
    const row = page([button]).controls[0];
    if (!row) throw new Error("Missing row");
    controls = [row];
    await browser.snapshot();
    const hit = vi.spyOn(document, "elementFromPoint");
    executeScript.mockImplementation(({ args }) =>
      Promise.resolve(scriptResult(browserPage(...args))),
    );
    sendCommand.mockImplementation((_, method, params) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        params &&
        typeof params === "object" &&
        "type" in params
      ) {
        if (params.type === "mouseMoved" && window.__enarroRefs?.move)
          window.__enarroRefs.move.seen = true;
        if (params.type === "mousePressed") {
          const control = window.__enarroRefs?.controls.get(row.ref);
          if (!control) throw new Error("Missing pressed control");
          window.__enarroPress = { control };
          button.top = 3;
        }
      }
      return Promise.resolve();
    });
    await expect(browser.click(row.ref, true)).resolves.toEqual({ x: 50, y: 20 });
    expect(hit).toHaveBeenLastCalledWith(50, 20);
    expect(
      sendCommand.mock.calls
        .filter(([, method]) => method === "Input.dispatchMouseEvent")
        .map(([, , params]) => params),
    ).toMatchObject([
      { type: "mouseMoved", x: 50, y: 20 },
      { type: "mousePressed", x: 50, y: 20 },
      { type: "mouseReleased", x: 50, y: 20 },
    ]);
  });

  it("clicks an ordinary control at once: one read, then the move, press and release", async () => {
    const browser = await driver();
    const button = new PageButton();
    button.label = "Following";
    const row = page([button]).controls[0];
    if (!row) throw new Error("Missing row");
    controls = [row];
    await browser.snapshot();
    let reads = 0;
    executeScript.mockImplementation(({ args }) => {
      reads += 1;
      return Promise.resolve(scriptResult(browserPage(...args)));
    });
    sendCommand.mockImplementation((_, method, params) => {
      // A hover relabels the button and moves it. TabRunner's click does not look again.
      if (method === "Input.dispatchMouseEvent" && typeof params === "object" && params) {
        button.label = "Unfollow";
        button.top = 3;
      }
      return Promise.resolve();
    });
    await expect(browser.click(row.ref, false)).resolves.toEqual({ x: 50, y: 20 });
    expect(reads).toBe(1);
    expect(
      sendCommand.mock.calls
        .filter(([, method]) => method === "Input.dispatchMouseEvent")
        .map(([, , params]) => params),
    ).toMatchObject([
      { type: "mouseMoved", x: 50, y: 20 },
      { type: "mousePressed", x: 50, y: 20 },
      { type: "mouseReleased", x: 50, y: 20 },
    ]);
  });

  it("runs the agent's script, as the console does, only while no password field holds one", async () => {
    const browser = await driver();
    await browser.snapshot();
    const scripts: string[] = [];
    let holds = false;
    sendCommand.mockImplementation((_, method, params) => {
      if (method !== "Runtime.evaluate" || typeof params !== "object" || !params)
        return Promise.resolve();
      const expression = String(Reflect.get(params, "expression"));
      if (expression.includes('input[type="password"]'))
        return Promise.resolve({ result: { type: "boolean", value: holds } });
      scripts.push(expression);
      return Promise.resolve(
        expression.startsWith("(async")
          ? { result: { type: "number", value: 42 } }
          : {
              result: { type: "object" },
              // Chrome's real shape: the message is in the exception, not in the text.
              exceptionDetails: {
                text: "Uncaught",
                exception: { description: "SyntaxError: Illegal return statement" },
              },
            },
      );
    });
    await expect(browser.evaluate("return 6 * 7")).resolves.toEqual({ kind: "value", text: "42" });
    expect(scripts).toEqual(["return 6 * 7", "(async () => {\nreturn 6 * 7\n})()"]);
    holds = true;
    await expect(browser.evaluate("document.title")).resolves.toEqual({ kind: "password" });
    expect(scripts).toHaveLength(2);
  });

  it("tries a screenshot again after a redirect, and says what Chrome said when it never works", async () => {
    const browser = await driver();
    await browser.snapshot();
    let captures = 0;
    let refuse = 1;
    sendCommand.mockImplementation((_, method) => {
      if (method !== "Page.captureScreenshot") return Promise.resolve(undefined);
      captures += 1;
      return captures <= refuse
        ? Promise.reject(new Error("Unable to capture screenshot https://example.com/x?token=1"))
        : Promise.resolve({ data: "aW1hZ2U=" });
    });
    await expect(browser.screenshot()).resolves.toBe("aW1hZ2U=");
    expect(captures).toBe(2);
    captures = 0;
    refuse = 2;
    await expect(browser.screenshot()).rejects.toMatchObject({
      code: "capture",
      detail: "Unable to capture screenshot https://example.com/x",
    });
    // A refused picture leaves the tab in the run's hands.
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${origin}/start` });
  });

  it("presses keys and types as trusted input, and types nothing beside a filled password", async () => {
    const browser = await driver();
    await browser.snapshot();
    let holds = false;
    sendCommand.mockImplementation((_, method) =>
      Promise.resolve(
        method === "Runtime.evaluate"
          ? { result: { type: "boolean", value: holds } }
          : method === "Page.captureScreenshot"
            ? { data: "aW1hZ2U=" }
            : undefined,
      ),
    );
    await expect(browser.screenshot()).resolves.toBe("aW1hZ2U=");
    await expect(
      browser.pressKey({ key: "Enter", code: "Enter", vkc: 13, text: "\r" }, []),
    ).resolves.toBe("pressed");
    await expect(browser.typeText("hello")).resolves.toBe("typed");
    holds = true;
    await expect(browser.typeText("other@example.com")).resolves.toBe("password");
    // Enter submits the sign-in: it types nothing, so it goes even beside a password.
    await expect(
      browser.pressKey({ key: "Enter", code: "Enter", vkc: 13, text: "\r" }, []),
    ).resolves.toBe("pressed");
    const sent = sendCommand.mock.calls
      .filter(([, method]) => method.startsWith("Input."))
      .map(([, method, params]) => [method, params]);
    expect(sent).toMatchObject([
      ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", text: "\r" }],
      ["Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" }],
      ["Input.insertText", { text: "hello" }],
      ["Input.dispatchKeyEvent", { type: "keyDown", key: "Enter" }],
      ["Input.dispatchKeyEvent", { type: "keyUp", key: "Enter" }],
    ]);
  });

  it("does not press the mouse when the page did not get the move", async () => {
    const browser = await driver();
    await browser.snapshot();
    executeScript.mockImplementation(({ args }) => {
      const request = args[0];
      return Promise.resolve(
        scriptResult(
          request.kind === "point" && !request.watchMove
            ? { kind: "no-move" }
            : { kind: "point", x: 30, y: 40 },
        ),
      );
    });
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({
      code: "input-blocked",
      tabId: 1,
    });
    expect(browser.signal.aborted).toBe(false);
    expect(
      sendCommand.mock.calls.flatMap(([, method, params]) =>
        method === "Input.dispatchMouseEvent" ? [params] : [],
      ),
    ).toEqual([expect.objectContaining({ type: "mouseMoved" })]);
  });

  it("cuts a blocked mouse release short when a JS dialog opens and can read again when it closes", async () => {
    const browser = await driver();
    await browser.snapshot();
    const release = Promise.withResolvers<undefined>();
    sendCommand.mockImplementation((_target, method, params) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        typeof params === "object" &&
        params !== null &&
        "type" in params &&
        params.type === "mouseReleased"
      ) {
        debuggerEvent({ tabId: tab.id }, "Page.javascriptDialogOpening");
        return release.promise;
      }
      return Promise.resolve();
    });
    await expect(browser.click(clickRef, true)).rejects.toMatchObject({ code: "dialog" });
    await expect(browser.snapshot()).rejects.toMatchObject({ code: "dialog" });
    expect(browser.signal.aborted).toBe(false);
    debuggerEvent({ tabId: tab.id }, "Page.javascriptDialogClosed");
    release.resolve(undefined);
    await expect(browser.snapshot()).resolves.toMatchObject({ documentId });
    expect(sendCommand.mock.calls.map(([, method]) => method)).not.toContain(
      "Page.handleJavaScriptDialog",
    );
  });

  it.each(["mouseMoved", "mousePressed", "mouseReleased"] as const)(
    "sends no later mouse event after interrupting %s",
    async (phase) => {
      const browser = await driver();
      await browser.snapshot();
      const pending = Promise.withResolvers<undefined>();
      const sent = Promise.withResolvers<undefined>();
      const events: string[] = [];
      sendCommand.mockImplementation((_target, method, params) => {
        if (
          method === "Input.dispatchMouseEvent" &&
          typeof params === "object" &&
          params &&
          "type" in params &&
          typeof params.type === "string"
        ) {
          events.push(params.type);
          if (params.type === phase) {
            sent.resolve(undefined);
            return pending.promise;
          }
        }
        return Promise.resolve();
      });
      const running = browser.click(clickRef, true);
      const interrupted = expect(running).rejects.toMatchObject({ code: "interrupted" });
      await sent.promise;
      browser.interrupt();
      await interrupted;
      pending.resolve(undefined);
      const phases = ["mouseMoved", "mousePressed", "mouseReleased"];
      expect(events).toEqual(phases.slice(0, phases.indexOf(phase) + 1));
      expect(browser.signal.aborted).toBe(false);
      await browser.snapshot();
      expect(events).toEqual(phases.slice(0, phases.indexOf(phase) + 1));
    },
  );
});

describe("shared action journal", () => {
  it("records bounded labels, timing, points and redacted URLs", async () => {
    const { createJournal } = await import("./journal");
    const onEntry = vi.fn<(entry: JournalEntry) => Promise<void>>().mockResolvedValue();
    const journal = createJournal(
      testRecording(),
      onEntry,
      () => "https://user:password@example.com/path?private=1#private",
    );
    const point = { x: 10, y: 20 };
    await expect(
      journal.step("click", "x".repeat(200), () => Promise.resolve(point), {
        point: (value) => value,
      }),
    ).resolves.toEqual(point);
    expect(onEntry.mock.calls[0]?.[0]).toMatchObject({
      label: "x".repeat(160),
      outcome: "ok",
      url: `${origin}/path`,
      error: null,
      x: 10,
      y: 20,
    });
    expect(onEntry.mock.calls[0]?.[0].atMs).toBeGreaterThanOrEqual(0);
    expect(onEntry.mock.calls[0]?.[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it("saves fixed failure codes without raw error data", async () => {
    const { createJournal } = await import("./journal");
    const onEntry = vi.fn<(entry: JournalEntry) => Promise<void>>().mockResolvedValue();
    const journal = createJournal(testRecording(), onEntry, () => "");
    await expect(
      journal.step("fill", "Fill note", () => Promise.reject(new Error("private-password"))),
    ).rejects.toMatchObject({ code: "browser" });
    expect(onEntry.mock.calls[0]?.[0]).toMatchObject({
      outcome: "failed",
      error: "browser-browser",
      url: "",
    });
    expect(JSON.stringify(onEntry.mock.calls)).not.toContain("private-password");
  });

  it("saves the stopped step and never retries an action after a journal failure", async () => {
    const { createJournal } = await import("./journal");
    const { ProofError } = await import("./safety");
    const onEntry = vi.fn<(entry: JournalEntry) => Promise<void>>().mockResolvedValue();
    const journal = createJournal(testRecording(), onEntry, () => "");
    await expect(
      journal.step("inspect", "Inspect page", () => Promise.reject(new ProofError("stopped"))),
    ).rejects.toMatchObject({ code: "stopped" });
    expect(onEntry.mock.calls[0]?.[0].error).toBe("browser-stopped");
    onEntry.mockRejectedValue(new Error("private-storage-error"));
    const action = vi.fn(() => Promise.resolve("done"));
    await expect(journal.step("click", "Save note", action)).rejects.toMatchObject({
      code: "journal",
    });
    expect(action).toHaveBeenCalledOnce();
  });

  it("logs an interrupted action's outcome and a handoff without running anything", async () => {
    const { createJournal } = await import("./journal");
    const onEntry = vi.fn<(entry: JournalEntry) => Promise<void>>().mockResolvedValue();
    const recording = { ...testRecording(), startedAt: 1_000 };
    const journal = createJournal(recording, onEntry, () => "");
    await expect(
      journal.step("click", "Save", () => Promise.reject(new Error("browser-interrupted")), {
        onError: () => "unknown",
      }),
    ).rejects.toMatchObject({ code: "browser" });
    await journal.note(
      { kind: "handoff", label: "", outcome: "ok", startedBy: "person" },
      3_000,
      8_000,
    );
    expect(onEntry.mock.calls.map(([entry]) => entry)).toMatchObject([
      { kind: "click", outcome: "unknown" },
      {
        kind: "handoff",
        outcome: "ok",
        startedBy: "person",
        atMs: 2_000,
        durationMs: 5_000,
        error: null,
      },
    ]);
  });
});

class PageElement {
  isConnected = true;
  isContentEditable = false;
  parentElement = null;
  labels: PageElement[] = [];
  tagName = "DIV";
  label = "";
  title = "";
  alt = "";
  hidden = false;
  top = 0;
  scrollIntoView = vi.fn();
  getAnimations = vi.fn<() => { playState: string }[]>().mockReturnValue([]);
  querySelector = vi.fn<() => PageElement | null>().mockReturnValue(null);
  focus = vi.fn();
  dispatchEvent = vi.fn();
  placeholder = "";
  getAttribute(attribute: string): string | null {
    if (attribute === "title") return this.title || null;
    if (attribute === "alt") return this.alt || null;
    if (attribute === "placeholder") return this.placeholder || null;
    return attribute === "aria-label" ? this.label : null;
  }
  closest(selector: string): this | null {
    if (selector.includes("[hidden]") && this.hidden) return this;
    if (selector === "a[href]" && this instanceof PageAnchor) return this;
    if (selector.includes("input,textarea") && this instanceof PageInput) return this;
    return null;
  }
  matches(selector: string): boolean {
    if (selector.includes("[aria-label]")) return !!(this.label || this.alt || this.title);
    return !!this.closest(selector);
  }
  contains(element: unknown): boolean {
    return element === this;
  }
  getBoundingClientRect() {
    return { width: 100, height: 40, left: 0, right: 100, top: this.top, bottom: this.top + 40 };
  }
}

class PageInput extends PageElement {
  override tagName = "INPUT";
  type = "text";
  readOnly = false;
  autocomplete = "";
  written = "";
  get value(): string {
    throw new Error("Snapshot must never read input values");
  }
  set value(value: string) {
    this.written = value;
  }
}

class PageTextArea extends PageInput {}
class PageSelect extends PageElement {
  override tagName = "SELECT";
  multiple = false;
  value = "";
  options = [
    { value: "br", label: "Brasil", disabled: false },
    { value: "pt", label: "Portugal", disabled: false },
  ];
}
class PageButton extends PageElement {
  override tagName = "BUTTON";
  type = "submit";
  form: { action: string; method: string; target: string } | null = null;
  formTarget = "";
  formAction = "";
  hasAttribute(attribute: string): boolean {
    return attribute === "formaction" && !!this.formAction;
  }
}
class PageAnchor extends PageElement {
  override tagName = "A";
  href = `${origin}/details?private=secret#secret`;
  target = "";
}

function page(
  elements: PageElement[],
  publicText:
    | string
    | [
        PageElement,
        string,
      ][] = "A public note https://user:private@example.com/path?secret=1#private",
) {
  const body = new PageElement();
  const nodes: [PageElement, string][] =
    typeof publicText === "string" ? [[body, publicText]] : publicText;
  for (const element of elements) {
    if (element instanceof PageInput) nodes.push([element, "private-input-value"]);
  }
  vi.stubGlobal("Element", PageElement);
  vi.stubGlobal("HTMLElement", PageElement);
  vi.stubGlobal("HTMLInputElement", PageInput);
  vi.stubGlobal("HTMLTextAreaElement", PageTextArea);
  vi.stubGlobal("HTMLSelectElement", PageSelect);
  vi.stubGlobal("HTMLButtonElement", PageButton);
  vi.stubGlobal("HTMLAnchorElement", PageAnchor);
  vi.stubGlobal("location", { href: `${origin}/start?private=1#private`, origin });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("NodeFilter", {
    SHOW_TEXT: 4,
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  });
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 900);
  vi.stubGlobal("getComputedStyle", () => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
  }));
  vi.stubGlobal("document", {
    body,
    documentElement: body,
    querySelectorAll: () => elements,
    querySelector: () => null,
    getElementById: () => null,
    elementFromPoint: () => elements[0],
    createTreeWalker: (root: PageElement, show: number, filter: (node: unknown) => number) => {
      function* walk() {
        for (const [parentElement, textContent] of nodes) {
          if (root !== body && !root.contains(parentElement)) continue;
          if (show & NodeFilter.SHOW_ELEMENT) {
            const result = filter(parentElement);
            if (result === NodeFilter.FILTER_REJECT) continue;
            if (result === NodeFilter.FILTER_ACCEPT) yield parentElement;
          }
          const text = { parentElement, textContent };
          if (textContent && filter(text) === NodeFilter.FILTER_ACCEPT) yield text;
        }
      }
      const entries = walk();
      return { nextNode: () => entries.next().value ?? null };
    },
  });
  const result = browserPage({ kind: "snapshot", origin });
  if (result.kind !== "snapshot") throw new Error("Expected snapshot");
  return result;
}

class PageColumn extends PageElement {
  scrollTop = 0;
  scrollHeight = 2000;
  clientHeight = 800;
  constructor(
    public clientWidth: number,
    private limits: [number, number],
  ) {
    super();
  }
  scrollBy({ top }: { top: number }) {
    const [min, max] = this.limits;
    this.scrollTop = Math.min(max, Math.max(min, this.scrollTop + top));
  }
}

describe("isolated page operations", () => {
  it("scrolls the chat column that can still move when the page itself cannot", () => {
    const still = new PageColumn(1440, [0, 0]);
    const list = new PageColumn(400, [0, 1200]);
    // A chat that starts at its last message counts up from there with negative offsets.
    const messages = new PageColumn(1000, [-1200, 0]);
    page([list, messages]);
    vi.stubGlobal("getComputedStyle", () => ({ overflowY: "auto" }));
    const top = vi.fn<() => PageElement>();
    Object.assign(document, { scrollingElement: still, elementFromPoint: top });
    top.mockReturnValueOnce(list).mockReturnValueOnce(messages);
    expect(browserPage({ kind: "scroll", origin, direction: "down" })).toEqual({
      kind: "scrolled",
    });
    expect([list.scrollTop, messages.scrollTop]).toEqual([640, 0]);
    top.mockReturnValueOnce(list).mockReturnValueOnce(messages);
    browserPage({ kind: "scroll", origin, direction: "up" });
    expect([list.scrollTop, messages.scrollTop]).toEqual([640, -640]);
    // An open dialog covers both columns.
    top.mockReturnValue(new PageElement());
    expect(browserPage({ kind: "scroll", origin, direction: "up" })).toEqual({
      kind: "scroll-end",
    });
    expect([list.scrollTop, messages.scrollTop]).toEqual([640, -640]);
  });

  it.each([
    "current-password",
    "new-password",
    "one-time-code",
    "section-billing cc-number",
    "cc-csc",
  ])("rejects nonsecret fill for %s", (autocomplete) => {
    const input = new PageInput();
    input.label = "Sensitive field";
    input.autocomplete = autocomplete;
    const result = page([input]);
    const control = result.controls[0];
    if (!control) throw new Error("Expected control");
    expect(control.kind).toBe("other");
    expect(browserPage({ kind: "text", origin, ref: control.ref, text: "not allowed" })).toEqual({
      kind: "blocked",
    });
    expect(input.written).toBe("");
  });

  it("fills ordinary text without reading the old value and consumes the ref", () => {
    const input = new PageInput();
    input.label = "Note";
    const result = page([input]);
    const control = result.controls[0];
    if (!control) throw new Error("Expected control");
    expect(browserPage({ kind: "text", origin, ref: control.ref, text: "A new note" })).toEqual({
      kind: "filled",
    });
    expect(input.written).toBe("A new note");
    expect(browserPage({ kind: "text", origin, ref: control.ref, text: "Again" })).toEqual({
      kind: "stale",
    });
  });

  it("excludes field values and marks bounded text and controls as truncated", () => {
    const input = new PageInput();
    input.label = "Note";
    expect(JSON.stringify(page([input]))).not.toContain("private-input-value");
    const bounded = page([input], "x".repeat(9000));
    expect(bounded.text).toHaveLength(8000);
    expect(bounded.textTruncated).toBe(true);
    expect(page([], "x".repeat(9000)).textTruncated).toBe(true);
    const many = page(Array.from({ length: 257 }, () => new PageInput()));
    expect(many.controls).toHaveLength(256);
    expect(many.truncated).toBe(true);
  });

  it("keeps the visible reply and speaker badges after a long list, without drafts or hidden labels", () => {
    const row = (props: Partial<PageElement>) => Object.assign(new PageElement(), props);
    const result = page(
      [],
      [
        [row({ top: -80, label: "Older" }), "Older message ".repeat(800)],
        [row({ hidden: true, title: "Hidden" }), "Hidden text"],
        [row({ isContentEditable: true, label: "Draft" }), "Not sent"],
        [new PageInput(), "Private field"],
        [row({ tagName: "IMG", alt: "Guest" }), ""],
        [new PageElement(), "Are you open?"],
        [row({ label: "Assistant" }), "Yes, until six."],
        [row({ title: "Sent https://user:secret@example.com/thread?token=abc" }), ""],
        [row({ label: "<div>not a label</div>" }), ""],
        [row({ top: 910, title: "Below" }), "More messages"],
      ],
    );
    expect(result.text).toBe(
      "Guest Are you open? Assistant Yes, until six. Sent https://example.com/thread",
    );
    expect(result.textTruncated).toBe(true);
  });

  it("redacts URL userinfo before clipping visible text", () => {
    const result = page(
      [],
      `${"x".repeat(7980)} https://private-user:private-password@example.com/path?private=1`,
    );
    expect(result.text).not.toContain("private");
    expect(result.text.length).toBeLessThanOrEqual(8000);
    expect(result.textTruncated).toBe(true);
  });

  it("leaves a visible button in place and refuses a covered one", () => {
    const button = new PageButton();
    button.label = "Switch";
    const control = page([button]).controls[0];
    if (!control) throw new Error("Expected control");
    const request = {
      kind: "point",
      origin,
      ref: control.ref,
      allowedOrigins: [origin],
      consume: false,
      watchMove: true,
    } as const;
    expect(browserPage(request).kind).toBe("point");
    expect(button.scrollIntoView).not.toHaveBeenCalled();
    vi.spyOn(document, "elementFromPoint").mockReturnValue(null);
    expect(browserPage({ ...request, watchMove: undefined, consume: true }).kind).toBe("covered");
    expect(button.scrollIntoView).not.toHaveBeenCalled();
  });

  it("refuses to follow a moved button or release over a new control at the original point", () => {
    const row = new PageButton();
    row.label = "Thread";
    const control = page([row]).controls[0];
    if (!control) throw new Error("Missing row");
    const request = {
      kind: "point",
      origin,
      ref: control.ref,
      allowedOrigins: [origin],
      at: { x: 50, y: 20 },
      consume: false,
    } as const;
    row.top = 30;
    expect(browserPage(request).kind).toBe("moved");
    row.top = 3;
    vi.spyOn(document, "elementFromPoint").mockReturnValue(null);
    expect(browserPage(request).kind).toBe("covered");
    row.label = "Send";
    expect(browserPage({ ...request, consume: true }).kind).toBe("stale");
  });

  it("does not release when the original row moved back without receiving the press", () => {
    const ref = page([new PageButton()]).controls[0]?.ref;
    if (!ref) throw new Error("Missing row");
    const request = {
      kind: "point",
      origin,
      allowedOrigins: [origin],
      ref,
      consume: true,
      at: { x: 50, y: 20 },
    } as const;
    expect(browserPage(request)).toEqual({ kind: "no-press" });
  });

  it("lists a menu that is fading in, and leaves out one that stays transparent", () => {
    const item = new PageButton();
    item.label = "Desconectar";
    page([item]);
    vi.stubGlobal("getComputedStyle", () => ({
      display: "block",
      visibility: "visible",
      opacity: "0",
    }));
    function controls() {
      const result = browserPage({ kind: "snapshot", origin });
      if (result.kind !== "snapshot") throw new Error("Not a page read");
      return result.controls;
    }
    expect(controls()).toEqual([]);
    item.getAnimations.mockReturnValue([{ playState: "running" }]);
    expect(controls()).toEqual([expect.objectContaining({ name: "Desconectar", kind: "click" })]);
  });

  it("types into a message box as one edit and never names it by its draft", () => {
    const box = new PageElement();
    box.isContentEditable = true;
    const attribute = box.getAttribute.bind(box);
    vi.spyOn(box, "getAttribute").mockImplementation((key) => {
      if (key === "role") return "textbox";
      if (key === "contenteditable") return "true";
      return attribute(key);
    });
    const read = page([box], [[box, "a private draft"]]);
    expect(read.controls).toEqual([
      expect.objectContaining({ role: "textbox", name: "", kind: "text" }),
    ]);
    expect(JSON.stringify(read)).not.toContain("private draft");
    const ref = read.controls[0]?.ref;
    if (!ref) throw new Error("Missing message box");
    const selection = { removeAllRanges: vi.fn(), addRange: vi.fn() };
    const insert = vi.fn(() => true);
    Object.assign(window, { getSelection: () => selection });
    Object.assign(document, {
      createRange: () => ({ selectNodeContents: vi.fn() }),
      execCommand: insert,
    });
    expect(browserPage({ kind: "text", origin, ref, text: "Oi" })).toEqual({ kind: "filled" });
    // What the box held is selected first, so a second fill replaces it.
    expect(selection.addRange).toHaveBeenCalledOnce();
    expect(insert).toHaveBeenCalledWith("insertText", false, "Oi");
  });

  it("blocks native form submissions to unapproved origins before mouse events", () => {
    const button = new PageButton();
    button.label = "Save note";
    button.form = {
      action: "https://unapproved.example/submit?private=1",
      method: "post",
      target: "",
    };
    const result = page([button]);
    const control = result.controls[0];
    if (!control) throw new Error("Expected control");
    expect(control.href).toBe("https://unapproved.example/submit");
    expect(
      browserPage({
        kind: "point",
        origin,
        ref: control.ref,
        allowedOrigins: [origin],
        consume: true,
      }),
    ).toEqual({ kind: "blocked" });
  });

  it("names an icon-only link from its visible icon and checks that name before the press", () => {
    const anchor = new PageAnchor();
    const icon = new PageElement();
    icon.tagName = "svg";
    icon.label = "Inbox";
    icon.closest = (selector) => (selector.includes("a[href]") ? anchor : null);
    anchor.querySelector.mockReturnValue(icon);
    const control = page([anchor]).controls[0];
    if (!control) throw new Error("Expected a link");
    expect(control.name).toBe("Inbox");
    icon.label = "Send";
    expect(
      browserPage({
        kind: "point",
        origin,
        ref: control.ref,
        allowedOrigins: [origin],
        consume: false,
        watchMove: true,
      }),
    ).toEqual({ kind: "stale" });
    icon.closest = () => null;
    expect(page([anchor]).controls[0]?.name).toBe("");
  });

  it("blocks changed link destinations and never exposes URL secrets", () => {
    const anchor = new PageAnchor();
    anchor.label = "Open details";
    const result = page([anchor]);
    const control = result.controls[0];
    if (!control) throw new Error("Expected control");
    expect(control.href).toBe(`${origin}/details`);
    expect(JSON.stringify(result)).not.toContain("secret");
    anchor.href = "https://unapproved.example/";
    expect(
      browserPage({
        kind: "point",
        origin,
        ref: control.ref,
        allowedOrigins: [origin],
        consume: true,
      }),
    ).toEqual({ kind: "stale" });
  });

  it.each([
    ["_blank", origin, "point"],
    ["_blank", "https://unapproved.example", "blocked"],
    ["preview", origin, "blocked"],
  ] as const)("a link to a %s target on %s is %s", (target, site, expected) => {
    // A new tab on an approved site is followed by the run. A named frame is not.
    const anchor = new PageAnchor();
    anchor.label = "Connect";
    anchor.href = `${site}/connect`;
    anchor.target = target;
    const control = page([anchor]).controls[0];
    if (!control) throw new Error("Expected control");
    expect(
      browserPage({
        kind: "point",
        origin,
        ref: control.ref,
        allowedOrigins: [origin],
        consume: true,
      }).kind,
    ).toBe(expected);
  });

  it("requires a fresh snapshot when the control label or page URL changes", () => {
    const input = new PageInput();
    input.label = "Note";
    const result = page([input]);
    const control = result.controls[0];
    if (!control) throw new Error("Expected control");
    input.label = "Changed field";
    expect(browserPage({ kind: "text", origin, ref: control.ref, text: "A note" })).toEqual({
      kind: "stale",
    });
    const refreshed = page([input]);
    const next = refreshed.controls[0];
    if (!next) throw new Error("Expected control");
    vi.stubGlobal("location", { href: `${origin}/start?different=1`, origin });
    expect(browserPage({ kind: "text", origin, ref: next.ref, text: "A note" })).toEqual({
      kind: "stale",
    });
  });
});

describe("URL approval", () => {
  it("accepts exact origins, rejects patterns and strips URL credentials", () => {
    expect(approvedOrigins([origin, `${origin}/`])).toEqual([origin]);
    expect(originPermission("http://localhost:43127")).toBe("http://localhost/*");
    expect(() => approvedOrigins([`${origin}/path`])).toThrow();
    expect(() => approvedOrigins(["https://*.example.com"])).toThrow();
    expect(() => requireAllowedUrl(`https://user:password@example.com/`, [origin])).toThrow();
    expect(() => requireAllowedUrl(`https://example.com.evil.test/`, [origin])).toThrow();
    expect(redactUrl("https://user:password@example.com/path?secret=1#secret")).toBe(
      `${origin}/path`,
    );
  });
});

describe("run tabs", () => {
  const other = "https://login.example";

  it("opens an approved page in a new tab and takes it into the same tab cap", async () => {
    const browser = await driver([origin, other], true);
    await expect(browser.openTab("https://bad.example/")).rejects.toMatchObject({ code: "origin" });
    await expect(browser.openTab("https://user:secret@login.example/")).rejects.toMatchObject({
      code: "origin",
    });
    contains.mockImplementation(({ origins = [] }) =>
      Promise.resolve(!origins.includes(`${other}/*`)),
    );
    await expect(browser.openTab(`${other}/login`)).rejects.toMatchObject({ code: "permission" });
    expect(create).not.toHaveBeenCalled();
    contains.mockResolvedValue(true);

    for (let index = 1; index < MAX_RUN_TABS; index++) {
      const url = `${other}/page-${index}`;
      await browser.openTab(url);
      expect(create).toHaveBeenLastCalledWith({
        url,
        active: true,
        windowId: 1,
        index,
        openerTabId: index,
      });
      const current = await browser.snapshot();
      expect(current.url).toBe(url);
      expect(current.tabs?.find((item) => item.current)?.tab).toBe(index + 1);
    }
    expect(browser.canOpenTab()).toBe(false);
    await expect(browser.openTab(`${other}/one-too-many`)).rejects.toMatchObject({
      code: "tab-limit",
    });
    expect(create).toHaveBeenCalledTimes(MAX_RUN_TABS - 1);
  });

  it("takes an idle tab of the same conversation without opening another", async () => {
    const idle = {
      id: 7,
      windowId: 1,
      index: 1,
      url: `${other}/previous`,
      status: "complete",
    } satisfies TestTab;
    others.set(idle.id, idle);
    const find = vi
      .fn<DriverModule.ConversationTabs["find"]>()
      .mockImplementation(async (_origin, inUse) =>
        inUse.includes(idle.id) ? undefined : chrome.tabs.get(idle.id),
      );
    const browser = await driver([origin, other], true, {
      find,
      remember: vi.fn(() => Promise.resolve()),
    });
    await browser.openTab(`${other}/login`);
    expect(find).toHaveBeenLastCalledWith(other, [1]);
    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(idle.id, { active: true, url: `${other}/login` });
    expect((await browser.snapshot()).tabs?.find(({ current }) => current)?.tab).toBe(2);
    await browser.openTab(`${other}/second`);
    expect(find).toHaveBeenLastCalledWith(other, [1, idle.id]);
    expect(create).toHaveBeenCalledOnce();
  });

  it("keeps the requested tab through focus changes and follows a person's choice on resume", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    await browser.openTab(`${other}/account`);
    shown = 1;
    expect((await browser.snapshot()).url).toBe(`${other}/account`);
    expect(shown).toBe(2);
    await browser.switchTab(1);
    shown = 2;
    expect((await browser.snapshot()).url).toBe(`${origin}/start`);
    expect(shown).toBe(1);
    browser.invalidateSnapshot();
    shown = 2;
    expect((await browser.snapshot()).url).toBe(`${other}/account`);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("re-reads a changing second document without reopening the tab or acting on the opener", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    await browser.openTab(`${other}/account`);
    executeScript.mockRejectedValueOnce(new Error("Frame was removed"));
    const page = await browser.snapshot();
    expect(page.url).toBe(`${other}/account`);
    expect(shown).toBe(2);
    expect(create).toHaveBeenCalledTimes(1);
    expect(executeScript.mock.calls.map(([{ target }]) => target.tabId)).toEqual([1, 2, 2]);
  });

  it("does not lose the created tab when Chrome briefly cannot look it up", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    create.mockImplementationOnce(({ url }) => {
      const opened: TestTab = { id: 2, windowId: 1, index: 1, url, status: "complete" };
      others.set(2, opened);
      get
        .mockRejectedValueOnce(new Error("Tabs are being edited"))
        .mockRejectedValueOnce(new Error("Tabs are being edited"));
      return Promise.resolve(opened);
    });
    await browser.openTab(`${other}/account`);
    expect((await browser.snapshot()).url).toBe(`${other}/account`);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("lists explicitly opened tabs and can switch back", async () => {
    const browser = await driver([origin, other], true);
    expect((await browser.snapshot()).tabs).toBeUndefined();
    await browser.openTab(`${other}/login`);

    const opened = await browser.snapshot();
    expect(opened.url).toBe(`${other}/login`);
    expect(opened.tabs).toEqual([
      { tab: 1, title: "", url: `${origin}/start`, current: false },
      { tab: 2, title: "Tab 2", url: `${other}/login`, current: true },
    ]);
    expect(attach).toHaveBeenCalledTimes(2);

    await browser.switchTab(1);
    expect(update).toHaveBeenLastCalledWith(1, { active: true });
    expect(focusWindow).toHaveBeenCalledTimes(1);
    const back = await browser.snapshot();
    expect(back.url).toBe(`${origin}/start`);
    expect(back.tabs?.find((item) => item.current)?.tab).toBe(1);
    await expect(browser.switchTab(3)).rejects.toMatchObject({ code: "tab-unavailable" });
  });

  it("names the run’s second tab when it is the one blocked by a browser dialog", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    await browser.openTab(`${other}/login`);
    await browser.snapshot();
    debuggerEvent({ tabId: 2 }, "Page.javascriptDialogOpening");
    await expect(browser.snapshot()).rejects.toMatchObject({ code: "dialog", tabId: 2 });
    debuggerEvent({ tabId: 2 }, "Page.javascriptDialogClosed");
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${other}/login` });
  });

  it("stays on the tab that the page opened after it lands back on an approved site", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    await browser.openTab(`${other}/login`);
    await browser.snapshot();
    // The sign-in finishes inside the new tab, on the app's own page. The tab stays open.
    moveTab(2, `${origin}/connected`);
    const page = await browser.snapshot();
    expect(page.url).toBe(`${origin}/connected`);
    expect(page.tabs?.map((item) => item.tab)).toEqual([1, 2]);
  });

  it("hands over a popup from an owned page without adopting either matching tab", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    for (const id of [2, 3])
      others.set(id, { id, windowId: 1, index: id, url: `${other}/login`, status: "complete" });
    popup();
    await expect(browser.snapshot()).rejects.toMatchObject({ code: "other-tab", site: undefined });
    shown = 2;
    expect(await browser.snapshot()).toMatchObject({ url: `${origin}/start` });
    expect(attach).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  const login = `${other}/login?state=first`;
  const target = { sourceTabId: 1, sourceFrameId: 0, sourceProcessId: 1, tabId: 3, url: login };

  async function clickOpeningTab({
    targets = [target],
    landing = login,
    foreground = target.tabId,
    optedIn = true,
    permission = true,
  } = {}) {
    const browser = await driver([origin, other], true, undefined, optedIn);
    await browser.snapshot();
    sendCommand.mockImplementation((_source, method, params) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        typeof params === "object" &&
        params &&
        "type" in params &&
        params.type === "mouseReleased"
      ) {
        // Both tabs can show the same URL. Only Chrome's navigation event identifies the target.
        others.set(2, { id: 2, windowId: 1, index: 1, url: login, status: "complete" });
        others.set(3, { id: 3, windowId: 1, index: 2, url: landing, status: "complete" });
        shown = foreground;
        debuggerEvent({ tabId: 1 }, "Page.windowOpen", { url: login, userGesture: true });
        const created = onCreatedNavigationTarget.addListener.mock.lastCall?.[0];
        for (const event of targets) created?.({ ...event, timeStamp: Date.now() });
        if (!permission)
          contains.mockImplementation(({ permissions }) =>
            Promise.resolve(!permissions?.includes("webNavigation")),
          );
      }
      return Promise.resolve();
    });
    await browser.click(clickRef, true);
    return browser;
  }

  it("follows only Chrome's target after one click, without reopening the sign-in URL", async () => {
    const browser = await clickOpeningTab();
    const page = await browser.snapshot();
    expect(browser.currentTabId).toBe(3);
    expect(page.url).toBe(`${other}/login`);
    expect(page.tabs).toHaveLength(2);
    expect(get).not.toHaveBeenCalledWith(2);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(onCreatedNavigationTarget.removeListener).toHaveBeenCalledWith(
      onCreatedNavigationTarget.addListener.mock.lastCall?.[0],
    );
    expect(create).not.toHaveBeenCalled();
    expect(update.mock.calls.map(([, change]) => change.url)).not.toContain(login);
    expect(
      sendCommand.mock.calls.filter(([, method]) => method === "Input.dispatchMouseEvent"),
    ).toHaveLength(3);
  });

  it("keeps the verified callback even when the opener regains focus", async () => {
    const browser = await clickOpeningTab({
      foreground: 1,
      landing: `${origin}/start?profile=test`,
    });
    const page = await browser.snapshot();
    expect(page.url).toBe(`${origin}/start`);
    expect(browser.currentTabId).toBe(3);
    expect(shown).toBe(3);
    expect(page.tabs?.find((entry) => entry.current)?.tab).toBe(2);
    expect(get).not.toHaveBeenCalledWith(2);
    expect(JSON.stringify(page)).not.toContain("profile=test");
  });

  it("keeps the click's target through the first read, not through a takeover", async () => {
    const browser = await driver([origin, other], true, undefined, true);
    await browser.snapshot();
    vi.useFakeTimers();
    try {
      await browser.click(clickRef, true);
      const read = browser.snapshot();
      await vi.advanceTimersByTimeAsync(3100);
      expect((await read).url).toBe(`${origin}/start`);
      expect(browser.pendingTab).toBe("watching");
      others.set(3, { id: 3, windowId: 1, index: 1, url: login, status: "complete" });
      shown = 3;
      onCreatedNavigationTarget.addListener.mock.lastCall?.[0]({
        ...target,
        timeStamp: Date.now(),
      });
      debuggerEvent({ tabId: 1 }, "Page.windowOpen", { url: login, userGesture: true });
      expect(browser.pendingTab).toBe("opened");
      expect((await browser.snapshot()).url).toBe(`${other}/login`);
      expect(browser.pendingTab).toBeUndefined();
      await browser.click(clickRef, true);
      browser.interrupt();
      expect(onCreatedNavigationTarget.removeListener).toHaveBeenCalledTimes(2);
      popup(3);
      browser.invalidateSnapshot();
      expect(browser.pendingTab).toBeUndefined();
      expect((await browser.snapshot()).url).toBe(`${other}/login`);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["a mismatched URL", { targets: [{ ...target, url: `${other}/login?state=second` }] }],
    ["two targets", { targets: [target, { ...target, tabId: 2 }] }],
    ["a child frame", { targets: [{ ...target, sourceFrameId: 1 }] }],
    ["an off-plan redirect", { landing: "https://outside.example/login" }],
    ["a same-site decoy in front", { foreground: 2 }],
    ["no opt-in", { optedIn: false }],
    ["revoked navigation access", { permission: false }],
  ])("hands the click over without attaching to either tab for %s", async (_reason, options) => {
    const browser = await clickOpeningTab(options);
    await expect(browser.snapshot()).rejects.toMatchObject({ code: "other-tab" });
    expect(browser.currentTabId).toBe(1);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("does not adopt a same-site user tab opened near the agent's click", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    sendCommand.mockImplementation((_target, method, params) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        (params as { type: string }).type === "mouseReleased"
      ) {
        // The browser's New Tab action, even if it sets an opener, sends no page creation event.
        others.set(2, { id: 2, windowId: 1, index: 1, url: `${other}/login`, status: "complete" });
        shown = 2;
      }
      return Promise.resolve();
    });
    await browser.click(clickRef, true);
    expect((await browser.snapshot()).url).toBe(`${origin}/start`);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("leaves alone a tab another tab opened when the agent did not just click", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    popup(9);
    expect((await browser.snapshot()).url).toBe(`${origin}/start`);
  });

  it("goes back to the opener when the opened tab closes, also during a click", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    await browser.openTab(`${other}/login`);
    await browser.snapshot();
    // The window closes itself on this click: the click still happened.
    sendCommand.mockImplementation((_target, method, params) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        (params as { type: string }).type === "mouseReleased"
      )
        closeTab(2);
      return Promise.resolve();
    });
    await expect(browser.click(clickRef, true)).resolves.toEqual({ x: 30, y: 40 });
    const page = await browser.snapshot();
    expect(page.url).toBe(`${origin}/start`);
    expect(page.tabs).toBeUndefined();
    expect(browser.signal.aborted).toBe(false);
  });

  it("waits for an owned secondary tab that leaves the plan, then asks once and follows it back", async () => {
    const browser = await driver([origin, other], true);
    await browser.openTab(`${other}/login`);
    moveTab(2, "https://unapproved.example/consent");
    vi.useFakeTimers();
    try {
      await Promise.all([
        expect(browser.snapshot()).rejects.toMatchObject({
          code: "other-tab",
          site: "unapproved.example",
        }),
        vi.advanceTimersByTimeAsync(11_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect((await browser.snapshot()).url).toBe(`${origin}/start`);
    moveTab(2, `${other}/done`);
    expect((await browser.snapshot()).url).toBe(`${other}/done`);
  });

  it("reads a tab where it lands after a redirect through a site outside the plan", async () => {
    const browser = await driver([origin, other], true);
    await browser.openTab(`${other}/consent`);
    moveTab(2, "https://hop.example/redirect");
    vi.useFakeTimers();
    try {
      const reading = browser.snapshot();
      await vi.advanceTimersByTimeAsync(3_000);
      moveTab(2, `${other}/connected`);
      await Promise.all([
        expect(reading).resolves.toMatchObject({ url: `${other}/connected` }),
        vi.advanceTimersByTimeAsync(1_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(browser.currentTabId).toBe(2);
  });

  it("keeps the first tab while it is away, and names the site when it stays there", async () => {
    const browser = await driver();
    await browser.snapshot();
    tab.url = "https://hop.example/redirect";
    vi.useFakeTimers();
    try {
      await Promise.all([
        expect(browser.snapshot()).rejects.toMatchObject({
          code: "off-plan",
          site: "hop.example",
          tabId: 1,
        }),
        vi.advanceTimersByTimeAsync(11_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(browser.signal.aborted).toBe(false);
    tab.url = `${origin}/start`;
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${origin}/start` });
  });

  it("reads an interactive document when a feed image keeps the tab loading", async () => {
    const browser = await driver([origin, other], true);
    await browser.openTab(`${other}/login`);
    const opened = others.get(2);
    if (!opened) throw new Error("No tab");
    opened.status = "loading";
    // The top document is still parsing on the first probe, interactive on the next.
    executeScript
      .mockResolvedValueOnce(scriptResult(false))
      .mockResolvedValueOnce(scriptResult(true));
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${other}/login` });
    expect(executeScript.mock.calls.map(([{ target }]) => target.tabId)).toEqual([2, 2, 2]);
    expect(shown).toBe(2);
    expect(create).toHaveBeenCalledOnce();
  });

  it("waits for a slow owned tab without replaying the navigation or waiting for images", async () => {
    const browser = await driver([origin, other], true);
    await browser.openTab(`${other}/login`);
    const opened = others.get(2);
    if (!opened) throw new Error("No tab");
    opened.status = "loading";
    vi.useFakeTimers();
    try {
      const started = Date.now();
      // A busy renderer misses two probes. The document becomes interactive after 18 s.
      executeScript.mockImplementation(({ args, target }) => {
        if (args[0].kind === "snapshot")
          return Promise.resolve(scriptResult(snapshot(target.tabId)));
        const elapsed = Date.now() - started;
        if (elapsed < 10_000) return Promise.withResolvers<unknown>().promise;
        return Promise.resolve(scriptResult(elapsed >= 18_000));
      });
      await Promise.all([
        expect(browser.snapshot()).resolves.toMatchObject({ url: `${other}/login` }),
        vi.advanceTimersByTimeAsync(18_500),
      ]);
      expect(browser.currentTabId).toBe(2);
      expect(create).toHaveBeenCalledOnce();
      expect(update.mock.calls.every(([, change]) => !change.url)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a stalled load and stops waiting immediately on takeover", async () => {
    const browser = await driver([origin, other], true);
    await browser.openTab(`${other}/login`);
    const opened = others.get(2);
    if (!opened) throw new Error("No tab");
    opened.pendingUrl = `${other}/callback`;
    vi.useFakeTimers();
    try {
      await Promise.all([
        expect(browser.snapshot()).rejects.toMatchObject({
          code: "tab-read",
          reason: "loading",
          tabId: 2,
        }),
        vi.advanceTimersByTimeAsync(61_000),
      ]);
      const reading = browser.snapshot();
      await vi.advanceTimersByTimeAsync(1_000);
      browser.interrupt();
      await expect(reading).rejects.toMatchObject({ code: "interrupted" });
      expect(executeScript).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read an old interactive document during a pending off-plan redirect", async () => {
    const browser = await driver([origin, other], true);
    await browser.openTab(`${other}/login`);
    const opened = others.get(2);
    if (!opened) throw new Error("No tab");
    opened.status = "loading";
    opened.pendingUrl = "https://outside.example/path";
    vi.useFakeTimers();
    try {
      await Promise.all([
        expect(browser.snapshot()).rejects.toMatchObject({ code: "other-tab" }),
        vi.advanceTimersByTimeAsync(11_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
    expect(executeScript).not.toHaveBeenCalled();
  });

  it("recovers from a lost read of the first tab without replaying the navigation", async () => {
    const browser = await driver();
    await browser.navigate(`${origin}/inbox`);
    executeScript.mockRejectedValueOnce(new Error("Frame removed"));
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${origin}/inbox` });
    expect(executeScript).toHaveBeenCalledTimes(2);
    executeScript.mockRejectedValueOnce(new Error("Busy")).mockRejectedValueOnce(new Error("Busy"));
    await expect(browser.snapshot()).rejects.toMatchObject({
      code: "tab-read",
      tabId: 1,
      reason: "snapshot",
    });
    expect(browser.signal.aborted).toBe(false);
    await expect(browser.snapshot()).resolves.toMatchObject({ url: `${origin}/inbox` });
    expect(update).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
  });

  it("keeps an approved tab on a failed read so the same document can recover without navigation", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    await browser.openTab(`${other}/login`);
    executeScript
      .mockRejectedValueOnce(new Error("Frame removed"))
      .mockRejectedValueOnce(new Error("Cannot access contents"));
    await expect(browser.snapshot()).rejects.toMatchObject({
      code: "tab-read",
      reason: "snapshot",
      tabId: 2,
    });
    expect(shown).toBe(2);
    expect(browser.currentTabId).toBe(2);
    shown = 1;
    browser.invalidateSnapshot();
    expect((await browser.snapshot()).url).toBe(`${other}/login`);
    expect(shown).toBe(2);
    expect(attach).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledOnce();
    expect(update.mock.calls.every(([, change]) => !change.url)).toBe(true);
  });

  it("identifies a failed debugger attachment and retries only the owned target on resume", async () => {
    const browser = await driver([origin, other], true);
    attach.mockRejectedValueOnce(new Error("Busy")).mockRejectedValueOnce(new Error("Busy"));
    await browser.openTab(`${other}/login`);
    await expect(browser.snapshot()).rejects.toMatchObject({
      code: "tab-read",
      reason: "attach",
      tabId: 2,
    });
    browser.invalidateSnapshot();
    expect((await browser.snapshot()).url).toBe(`${other}/login`);
    expect(create).toHaveBeenCalledOnce();
  });

  it("hands over a new tab while only the first tab is recorded", async () => {
    const browser = await driver([origin, other]);
    await browser.snapshot();
    popup();
    await expect(browser.snapshot()).rejects.toMatchObject({ code: "tab-recording" });
    shown = 1;
    expect((await browser.snapshot()).url).toBe(`${origin}/start`);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it("ignores tabs opened by tabs outside the run", async () => {
    const browser = await driver([origin, other], true);
    await browser.snapshot();
    others.set(7, { id: 7, windowId: 1, index: 6, url: `${other}/elsewhere`, status: "complete" });
    popup(42);
    expect((await browser.snapshot()).url).toBe(`${origin}/start`);
  });
});

describe("keys", () => {
  it("names the edit a Mac shortcut stands for, since a Mac's menu makes it, not the page", () => {
    const a = resolveKey("a");
    const z = resolveKey("z");
    if (!a || !z) throw new Error("Missing key");
    expect(keyEvents(a, ["Mod"], true)[0]).toMatchObject({ modifiers: 4, commands: ["selectAll"] });
    expect(keyEvents(z, ["Mod", "Shift"], true)[0]).toMatchObject({ commands: ["redo"] });
    expect(keyEvents(a, ["Mod"], false)[0]).toEqual({
      type: "keyDown",
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      modifiers: 2,
    });
    expect(keyEvents(a, ["Shift"], true)[0]).toMatchObject({ key: "A", text: "A" });
  });
});

describe("TabRunner's reach in a page read", () => {
  it("lists what is on screen first when a page has more controls than a read holds", () => {
    const below = Array.from({ length: 300 }, () => {
      const button = new PageButton();
      button.label = "Older post";
      button.top = 5000;
      return button;
    });
    const shown = new PageButton();
    shown.label = "Reply";
    const result = page([...below, shown]);
    expect(result.controls).toHaveLength(256);
    expect(result.truncated).toBe(true);
    expect(result.controls.at(-1)?.name).toBe("Reply");
  });

  it("names a field by its placeholder and chooses an option in a list by its label", () => {
    const search = new PageInput();
    search.placeholder = "Search messages";
    const country = new PageSelect();
    country.label = "Country";
    const [field, list] = page([search, country]).controls;
    expect(field).toMatchObject({ name: "Search messages", kind: "text" });
    expect(list).toMatchObject({ name: "Country", role: "combobox", kind: "text" });
    if (!list) throw new Error("Missing list");
    expect(browserPage({ kind: "text", origin, ref: list.ref, text: "portugal" })).toEqual({
      kind: "filled",
    });
    expect(country.value).toBe("pt");
    expect(country.dispatchEvent).toHaveBeenCalledTimes(2);
    page([search, country]);
    const again = window.__enarroRefs?.controls.keys().next().value;
    const refs = [...(window.__enarroRefs?.controls.keys() ?? [])];
    expect(again).toBeDefined();
    expect(browserPage({ kind: "text", origin, ref: refs[1] ?? "", text: "Chile" })).toEqual({
      kind: "blocked",
    });
  });
});
