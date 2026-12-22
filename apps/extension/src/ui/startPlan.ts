import { RunSchema, SavedLoginsSchema, type AgentRun, type AgentRequest } from "../shared/agent.ts";
import { request } from "../shared/request.ts";
import { originPermission, SITE_TAB_PERMISSION } from "../modules/browser/safety.ts";
import {
  filledPasswords,
  passwordRows,
  rememberedPasswords,
  type PasswordRow,
} from "./passwords.ts";

type Source = Extract<AgentRequest, { type: "start" }>["source"];

/**
 * Chrome's question for the plan's sites, and for the tabs they open when the run follows them.
 * Call it first in the click: Chrome only asks inside one. False when the person refused.
 */
export function askPlanAccess(run: AgentRun, followSiteTabs: boolean): Promise<boolean> {
  return chrome.permissions
    .request({
      origins: run.draft.allowedOrigins.map(originPermission),
      ...(followSiteTabs ? SITE_TAB_PERMISSION : {}),
    })
    .catch(() => false);
}

/**
 * Starts the plan exactly as the person reviewed it, with the passwords they typed for it and the
 * saved logins they picked.
 */
export async function startPlan(
  run: AgentRun,
  {
    source,
    followSiteTabs,
    typed,
    picked,
  }: {
    source: Source;
    followSiteTabs: boolean;
    typed: readonly PasswordRow[];
    picked: readonly string[];
  },
): Promise<void> {
  const rows = passwordRows(run.draft.allowedOrigins, typed);
  // A password the person asked to remember is saved for its account first, for later runs.
  for (const { origin, username = "", password } of rememberedPasswords(rows))
    await request(
      { target: "agent", type: "save-password", origin, username, password, remember: true },
      SavedLoginsSchema,
    );
  await request(
    {
      target: "agent",
      type: "start",
      id: run.id,
      source,
      followSiteTabs: followSiteTabs || undefined,
      reviewedAt: run.updatedAt,
      passwords: filledPasswords(rows),
      ...(picked.length ? { logins: [...picked] } : {}),
    },
    RunSchema,
  );
}
