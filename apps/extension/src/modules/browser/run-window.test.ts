import { afterEach, expect, it, vi } from "vitest";
import { findRunTab, openConversationTab, rememberRunTab } from "./run-window.ts";

const start = "https://example.test/start";
const settings = "https://example.test/settings";
const second = "https://second.test/";
const tab = (id: number, windowId: number, url: string) => ({
  id,
  windowId,
  url,
  status: "complete",
});

function fixture() {
  const storage: Record<string, unknown> = {};
  const windows = new Map<number, ReturnType<typeof tab>[]>();
  let windowId = 0;
  let tabId = 0;
  const create = vi.fn(({ url }: { url: string }) => {
    const id = ++windowId;
    const tabs = [tab(++tabId, id, url)];
    windows.set(id, tabs);
    return Promise.resolve({ id, tabs });
  });
  const add = vi.fn(({ url, windowId }: { url: string; windowId: number }) => {
    const added = tab(++tabId, windowId, url);
    windows.get(windowId)?.push(added);
    return Promise.resolve(added);
  });
  const navigate = vi.fn((id: number, { url }: { url?: string }) => {
    const found = [...windows.values()].flat().find((tab) => tab.id === id);
    if (!found) return Promise.reject(new Error("No tab"));
    if (url) found.url = url;
    return Promise.resolve(found);
  });
  const closePanel = vi.fn(() => Promise.resolve());
  vi.stubGlobal("chrome", {
    sidePanel: { close: closePanel },
    storage: {
      session: {
        get: (key: string) => Promise.resolve({ [key]: storage[key] }),
        set: (value: Record<string, unknown>) => {
          Object.assign(storage, value);
          return Promise.resolve();
        },
      },
    },
    windows: {
      get: (id: number) => {
        const tabs = windows.get(id);
        return tabs ? Promise.resolve({ id, tabs }) : Promise.reject(new Error("No window"));
      },
      create,
      update: vi.fn(() => Promise.resolve()),
    },
    tabs: { create: add, update: navigate },
  });
  return { windows, create, navigate, add, closePanel };
}

afterEach(() => vi.unstubAllGlobals());

it("reuses its own tabs for later requests in the same conversation", async () => {
  const { windows, create, add, navigate, closePanel } = fixture();
  const original = await openConversationTab("thread", start);
  const reused = await openConversationTab("thread", settings);
  expect(reused.id).toBe(original.id);
  expect(navigate).toHaveBeenLastCalledWith(original.id, { active: true, url: settings });
  windows.get(original.windowId)?.push(tab(100, original.windowId, second));
  const added = await openConversationTab("thread", second);
  expect(added.id).not.toBe(100);
  expect(added.windowId).toBe(original.windowId);
  expect(await openConversationTab("thread", second)).toMatchObject({ id: added.id });
  expect(create).toHaveBeenCalledOnce();
  expect(closePanel).toHaveBeenCalledExactlyOnceWith({ windowId: original.windowId });
  expect(add).toHaveBeenCalledOnce();
});

it("keeps conversations apart, never reclaims a moved tab, and replaces a closed window", async () => {
  const { windows, create, add, navigate } = fixture();
  const original = await openConversationTab("client-a", start);
  const other = await openConversationTab("client-b", start);
  const main = windows.get(original.windowId);
  expect(main).toBeDefined();
  const moved = main?.pop();
  if (!moved) throw new Error("No original tab");
  windows.get(other.windowId)?.push({ ...moved, windowId: other.windowId });
  const inSameWindow = await openConversationTab("client-a", start);
  expect(inSameWindow.windowId).toBe(original.windowId);
  expect(add).toHaveBeenCalledOnce();
  expect(navigate).not.toHaveBeenCalled();
  windows.delete(original.windowId);
  const replacement = await openConversationTab("client-a", start);
  expect(replacement.windowId).not.toBe(inSameWindow.windowId);
  expect(create).toHaveBeenCalledTimes(3);
});

it("does not send a second navigation when the requested page is still pending", async () => {
  const { navigate } = fixture();
  const original = await openConversationTab("client", start);
  original.pendingUrl = settings;
  expect(await openConversationTab("client", settings)).toMatchObject({ id: original.id });
  expect(navigate).toHaveBeenCalledExactlyOnceWith(original.id, { active: true });
});

it("reuses a tab explicitly opened by the run", async () => {
  const { windows, add } = fixture();
  const original = await openConversationTab("client", start);
  windows.get(original.windowId)?.push(tab(100, original.windowId, second));
  await rememberRunTab("client", 100, original.windowId);
  expect(await findRunTab("client", new URL(second).origin, [100])).toBeUndefined();
  expect(await findRunTab("other-client", new URL(second).origin)).toBeUndefined();
  expect(await openConversationTab("client", second)).toMatchObject({ id: 100 });
  expect(add).not.toHaveBeenCalled();
});

it("does not share a reused window with an unowned tab in it", async () => {
  const { windows, create, navigate } = fixture();
  const original = await openConversationTab("thread", start);
  const user = tab(100, original.windowId, settings);
  windows.get(original.windowId)?.push(user);
  const display = await openConversationTab("thread", start, {
    displayOrigins: [new URL(start).origin],
  });
  expect(display.windowId).not.toBe(original.windowId);
  expect(windows.get(original.windowId)).toContain(user);
  expect(navigate).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(2);
});
