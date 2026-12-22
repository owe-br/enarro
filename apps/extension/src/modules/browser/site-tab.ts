import { z } from "zod";
import { SITE_TAB_PERMISSION, bounded, requireAllowedUrl } from "./safety";

const windowOpen = z.object({ url: z.string(), userGesture: z.literal(true) });

/** Listen only around one click. Page.windowOpen identifies a gesture, not its target. Chrome's
 * navigation event identifies the exact new tab. Neither alone authorizes a page read. */
export function watchSiteTab(source: number, origins: readonly string[]) {
  let navigation: typeof chrome.webNavigation.onCreatedNavigationTarget;
  let destination: { id: number; url: string } | undefined;
  let expected: string | undefined;
  let ambiguous = false;
  function created(event: chrome.webNavigation.WebNavigationSourceCallbackDetails): void {
    if (event.sourceTabId !== source) return;
    if (destination || event.sourceFrameId !== 0 || event.tabId === source) ambiguous = true;
    else destination = { id: event.tabId, url: event.url };
  }
  try {
    navigation = chrome.webNavigation.onCreatedNavigationTarget;
    navigation.addListener(created, {
      url: origins.map((origin) => ({ urlPrefix: `${origin}/` })),
    });
  } catch {
    // Access was not granted or has been removed. The usual handoff still works.
    return;
  }
  return {
    opened(tabId: number | undefined, params: unknown) {
      const event = windowOpen.safeParse(params);
      if (expected || tabId !== source || !event.success) ambiguous = true;
      else expected = event.data.url;
    },
    get hasTarget() {
      return Boolean(destination) || ambiguous;
    },
    get ready() {
      return ambiguous || Boolean(destination && expected);
    },
    stop() {
      navigation.removeListener(created);
    },
    async target(signal: AbortSignal): Promise<number | undefined> {
      if (ambiguous || !destination || !expected || destination.url !== expected) return;
      const { id } = destination;
      // The URL may include a one-use sign-in code. Never log it, send it or navigate to it.
      requireAllowedUrl(expected, origins);
      const allowed = await bounded(() => chrome.permissions.contains(SITE_TAB_PERMISSION), signal);
      return allowed ? id : undefined;
    },
  };
}
