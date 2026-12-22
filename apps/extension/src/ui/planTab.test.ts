import { describe, expect, it } from "vitest";
import { planTab } from "./planTab.ts";

const sites = ["https://my.acme.example", "https://auth.acme.example"];
const home = { id: 7, url: "https://my.acme.example/settings" };

describe("planTab", () => {
  it("is the same tab when the plan's own tab is on a site of the plan, whatever its path", () => {
    const current = { id: 7, url: "https://my.acme.example/billing/invoices" };
    expect(planTab(current, home, sites)).toBe("same");
  });

  it("adopts another tab on a site of the plan", () => {
    const current = { id: 9, url: "https://auth.acme.example/login" };
    expect(planTab(current, home, sites)).toBe("adopt");
  });

  it("adopts a tab on a site of the plan when the plan's own tab is closed", () => {
    const current = { id: 9, url: "https://my.acme.example/" };
    expect(planTab(current, null, sites)).toBe("adopt");
  });

  it("is elsewhere on another site while the plan's own tab is still on a site of the plan", () => {
    const current = { id: 9, url: "https://example.com/" };
    expect(planTab(current, home, sites)).toBe("elsewhere");
  });

  it("is elsewhere on a page Enarro cannot record while the plan's own tab is on a site", () => {
    expect(planTab(null, home, sites)).toBe("elsewhere");
  });

  it("is away when the plan's own tab is the one that went to another site", () => {
    // The panel's copy of the plan's tab may be older than the current tab: the current one wins.
    const current = { id: 7, url: "https://example.com/" };
    expect(planTab(current, home, sites)).toBe("away");
  });

  it("is away when the plan's own tab is open but not on a site of the plan any more", () => {
    const moved = { id: 7, url: "https://example.org/" };
    const current = { id: 9, url: "https://example.com/" };
    expect(planTab(current, moved, sites)).toBe("away");
    expect(planTab(null, moved, sites)).toBe("away");
  });

  it("is away on another site or on an unrecordable page when the plan's own tab is closed", () => {
    expect(planTab({ id: 9, url: "https://example.com/" }, null, sites)).toBe("away");
    expect(planTab(null, null, sites)).toBe("away");
  });

  it("does not treat another port, scheme or subdomain of a site as the site", () => {
    expect(planTab({ id: 7, url: "https://my.acme.example:8443/" }, home, sites)).toBe("away");
    expect(planTab({ id: 7, url: "http://my.acme.example/" }, home, sites)).toBe("away");
    expect(planTab({ id: 7, url: "https://acme.example/" }, home, sites)).toBe("away");
  });

  it("treats a URL it cannot read as not on a site of the plan", () => {
    expect(planTab({ id: 9, url: "not a url" }, home, sites)).toBe("elsewhere");
    expect(planTab({ id: 9, url: "https://example.com/" }, { id: 7, url: "nope" }, sites)).toBe(
      "away",
    );
  });

  describe("when a tab recording already runs", () => {
    const recording = { id: 7, url: "https://my.acme.example/dashboard" };

    it("starts only from the recording's own tab", () => {
      expect(planTab(recording, recording, sites, true)).toBe("same");
    });

    it("blocks another tab on a site of the plan", () => {
      const current = { id: 9, url: "https://my.acme.example/billing" };
      expect(planTab(current, recording, sites, true)).toBe("recording");
    });

    it("sends a tab on another site to the recording's tab", () => {
      const current = { id: 9, url: "https://example.com/" };
      expect(planTab(current, recording, sites, true)).toBe("elsewhere");
    });
  });
});
