import { afterEach, describe, expect, it, vi } from "vitest";
import { displayIntentKey, findSharingTab, sharingChoice } from "./sharing-tab.ts";

const base = "chrome-extension://proof/capture.html";
const id = "b1df55b5-12f2-4a03-9ed9-15c8f6fe92aa";
const url = `${base}?recording=${id}&surface=window&site=app.example.com`;

function chromeTab(intent: unknown, tabUrl: string) {
  vi.stubGlobal("chrome", {
    storage: { session: { get: () => ({ [displayIntentKey(id)]: intent }) } },
    tabs: { get: () => Promise.resolve({ id: 10, windowId: 1, url: tabUrl }) },
    runtime: { getURL: () => base },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("findSharingTab", () => {
  it("distinguishes opening, opened and a tab that is no longer the sharing page", async () => {
    chromeTab(undefined, url);
    await expect(findSharingTab(id)).resolves.toBeUndefined();

    const intent = { tabId: 10, agent: true, language: "en" };
    chromeTab(intent, url);
    await expect(findSharingTab(id)).resolves.toMatchObject({ url });

    chromeTab(intent, `${base}?recording=another-recording`);
    await expect(findSharingTab(id)).resolves.toBeNull();
  });
});

describe("sharingChoice", () => {
  it("names the site Chrome will show without confusing window and screen picks", () => {
    expect(sharingChoice(url)).toEqual({ screen: false, site: "app.example.com" });
    expect(sharingChoice(url.replace("surface=window", "surface=monitor"))).toEqual({
      screen: true,
      site: "app.example.com",
    });
  });
});
