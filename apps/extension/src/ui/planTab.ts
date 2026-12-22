import { OriginSchema } from "@enarro/shared";
import type { TargetTab } from "../shared/protocol.ts";

/**
 * Where a waiting plan stands against the tab the person is on. A plan is about its sites, not
 * about one tab: Start works from any tab on a site of the plan, and the run moves to that tab.
 * The one exception is a tab recording that already runs: the run joins it, so it must start there.
 *
 * - same: the plan's tab, still on a site of the plan.
 * - adopt: another tab, on a site of the plan.
 * - recording: another tab than the one a recording already runs in.
 * - elsewhere: not on a site of the plan, and the plan's tab is open on one: Go to it works.
 * - away: not on a site of the plan, and no open tab of the plan is on one.
 */
type PlanTab = "same" | "adopt" | "recording" | "elsewhere" | "away";

type Tab = Pick<TargetTab, "id" | "url">;

function onSite(tab: Tab, allowedOrigins: readonly string[]): boolean {
  const origin = OriginSchema.safeParse(tab.url).data;
  return origin !== undefined && allowedOrigins.includes(origin);
}

/**
 * `current` is the tab Enarro would record (null on a page it cannot record). `home` is the tab the
 * run belongs to while it is open: the plan's own tab, or the recording's when a tab recording
 * runs (then `joinsRecording` is true).
 */
export function planTab(
  current: Tab | null,
  home: Tab | null,
  allowedOrigins: readonly string[],
  joinsRecording = false,
): PlanTab {
  if (current && onSite(current, allowedOrigins)) {
    if (home?.id === current.id) return "same";
    return joinsRecording ? "recording" : "adopt";
  }
  // The current tab is the freshest news about itself: if it is the home tab, it has left the site.
  return home && home.id !== current?.id && onSite(home, allowedOrigins) ? "elsewhere" : "away";
}
