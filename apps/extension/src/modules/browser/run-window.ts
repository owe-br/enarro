import { z } from "zod";

const OwnedWindowSchema = z.object({ id: z.number().int(), tabs: z.array(z.number().int()) });
type OwnedWindow = z.infer<typeof OwnedWindowSchema>;

function key(scope: string): string {
  return `enarro-run-window:${scope}`;
}

async function saved(scope: string): Promise<OwnedWindow | undefined> {
  return OwnedWindowSchema.safeParse((await chrome.storage.session.get(key(scope)))[key(scope)])
    .data;
}

/** Save only a tab Enarro opened, and only while it still belongs to the conversation's window. */
export async function rememberRunTab(scope: string, id: number, windowId: number): Promise<void> {
  const owned = await saved(scope);
  if (!owned || owned.id !== windowId || owned.tabs.includes(id)) return;
  await chrome.storage.session.set({ [key(scope)]: { ...owned, tabs: [...owned.tabs, id] } });
}

/** Reuse only a live tab Enarro put in this conversation's window. */
export async function findRunTab(
  scope: string,
  origin: string,
  inUse: readonly number[] = [],
): Promise<chrome.tabs.Tab | undefined> {
  const owned = await saved(scope);
  if (!owned) return undefined;
  const window = await chrome.windows.get(owned.id, { populate: true }).catch(() => null);
  return window?.tabs?.find(
    (tab) =>
      tab.id !== undefined &&
      owned.tabs.includes(tab.id) &&
      !inUse.includes(tab.id) &&
      !tab.pendingUrl &&
      URL.parse(tab.url ?? "")?.origin === origin,
  );
}

/** Finds a tab Enarro owns, or opens one in the conversation's own window. */
export async function openConversationTab(
  scope: string,
  url: string,
  options: { displayOrigins?: readonly string[]; preferredId?: number } = {},
): Promise<chrome.tabs.Tab> {
  const next = new URL(url);
  const owned = await saved(scope);
  const window =
    owned && (await chrome.windows.get(owned.id, { populate: true }).catch(() => null));
  // A tab moved out of the window is no longer ours, and a tab moved in never was.
  const tabs = window?.tabs?.filter(({ id }) => id !== undefined && owned?.tabs.includes(id)) ?? [];
  const { displayOrigins, preferredId } = options;
  const inScope = (address: string | undefined) =>
    Boolean(address && displayOrigins?.includes(URL.parse(address)?.origin ?? ""));
  const clean =
    !displayOrigins ||
    (window?.tabs?.length === tabs.length &&
      tabs.every(({ url, pendingUrl }) => inScope(url) && (!pendingUrl || inScope(pendingUrl))));
  const windowId = window?.id;
  if (windowId !== undefined && clean) {
    const exact = tabs.filter(({ url, pendingUrl }) => (pendingUrl || url) === next.href);
    const sameSite =
      exact.find(({ id }) => id === preferredId) ??
      exact[0] ??
      tabs.find(
        ({ url, pendingUrl }) => URL.parse(pendingUrl ?? url ?? "")?.origin === next.origin,
      );
    if (sameSite?.id !== undefined) {
      const update = exact.includes(sameSite) ? { active: true } : { active: true, url: next.href };
      const tab = await chrome.tabs.update(sameSite.id, update);
      if (!tab) throw new Error("browser-window");
      await chrome.windows.update(windowId, { focused: true });
      return tab;
    }
    const tab = await chrome.tabs.create({ url: next.href, windowId, active: true });
    if (tab.id !== undefined)
      await chrome.storage.session.set({
        [key(scope)]: { id: windowId, tabs: [...tabs.flatMap(({ id }) => id ?? []), tab.id] },
      });
    await chrome.windows.update(windowId, { focused: true });
    return tab;
  }
  const created = await chrome.windows.create({ url: next.href, type: "normal", focused: true });
  const first = created?.tabs?.[0];
  if (created?.id === undefined || first?.id === undefined) throw new Error("browser-window");
  try {
    // Chrome may carry Enarro's panel into a new window. Close it only in this window.
    await chrome.sidePanel.close({ windowId: created.id });
  } catch {
    // Chrome before 141 has no close method, and a window with no panel has nothing to close.
  }
  await chrome.storage.session.set({ [key(scope)]: { id: created.id, tabs: [first.id] } });
  return first;
}
