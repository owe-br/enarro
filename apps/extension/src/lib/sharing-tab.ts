import { z } from "zod";

import { DisplayContextSchema } from "../shared/protocol.ts";

export const DisplayIntentSchema = DisplayContextSchema.extend({
  tabId: z.number().int().nonnegative(),
  agent: z.boolean(),
});

export function displayIntentKey(id: string): string {
  return `enarro-display:${id}`;
}

/** Undefined before the sharing page opens. Null if the page was closed or left. */
export async function findSharingTab(
  recordingId: string,
): Promise<chrome.tabs.Tab | null | undefined> {
  const key = displayIntentKey(recordingId);
  const stored: Record<string, unknown> = await chrome.storage.session.get(key);
  const intent = DisplayIntentSchema.safeParse(stored[key]);
  if (!intent.success) return undefined;
  const tab = await chrome.tabs.get(intent.data.tabId).catch(() => null);
  if (!tab?.url?.startsWith(`${chrome.runtime.getURL("capture.html")}?`)) return null;
  return new URL(tab.url).searchParams.get("recording") === recordingId ? tab : null;
}

/** The sharing tab tells people which window or screen to choose. */
export function sharingChoice(url: string): { screen: boolean; site?: string } {
  const params = new URL(url).searchParams;
  const site = z.string().min(1).max(253).safeParse(params.get("site"));
  return {
    screen: params.get("surface") === "monitor",
    ...(site.success ? { site: site.data } : {}),
  };
}

export async function focusTab(id: number, windowId: number): Promise<void> {
  await chrome.tabs.update(id, { active: true });
  await chrome.windows.update(windowId, { focused: true });
}
