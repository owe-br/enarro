import { z } from "zod";
import { MAX_RUN_TABS } from "./browser.ts";
import { ActionSchema, DECLINE_NOTE_MAX, ToolUrlSchema, WaitSchema } from "./runs.ts";

const ScrollSchema = z
  .object({ kind: z.literal("scroll"), direction: z.enum(["up", "down"]) })
  .strict();
export const SwitchTabSchema = z
  .object({ kind: z.literal("switch_tab"), tab: z.number().int().min(1).max(MAX_RUN_TABS) })
  .strict();
export const OpenTabSchema = z.object({ kind: z.literal("open_tab"), url: ToolUrlSchema }).strict();
export const AgentMessageSchema = z
  .object({ message: z.string().trim().min(1).max(2000) })
  .strict();
/** The requesting app learns why help is needed without receiving the agent's words from the page. */
export const HandoffBlockerSchema = z.enum([
  "account-unverified",
  "account-unavailable",
  "login-required",
  "verification",
  "control-unavailable",
  "unexpected-page",
  "outcome-unknown",
  "approval",
]);
export const HandoffArgumentsSchema = AgentMessageSchema.extend({ blocker: HandoffBlockerSchema });
// Required on new model calls. Older saved runs can lack the reason.
const HandoffSchema = HandoffArgumentsSchema.partial({ blocker: true }).extend({
  kind: z.literal("handoff"),
});
export const BrowserToolSchema = z.union([
  ActionSchema,
  z.object({ kind: z.literal("observe") }).strict(),
  ScrollSchema,
  SwitchTabSchema,
  OpenTabSchema,
  HandoffSchema,
  WaitSchema.extend({ kind: z.literal("wait") }),
]);

const BrowserToolResultSchema = z
  .object({
    id: z.uuid(),
    // checked: a press without a release, resolved by the control opening or the user
    // confirming this step. Neither is a receipt for a complete click.
    outcome: z.enum(["ok", "declined", "unknown", "checked"]),
    // The executor's guidance or the person's note when an action did not run.
    note: z.string().trim().min(1).max(DECLINE_NOTE_MAX).optional(),
  })
  .strict()
  .refine((result) => result.note === undefined || result.outcome === "declined", {
    message: "A note travels only with a declined action.",
  });
export type BrowserToolResult = z.infer<typeof BrowserToolResultSchema>;

/** Returning control confirms neither a site action nor the result of a plan step. */
export function toolReceipt(
  kind: string,
  { outcome, note }: BrowserToolResult,
): Record<string, unknown> {
  if (outcome === "checked") {
    return {
      actionPerformed: null,
      outcome,
      instruction:
        "The control opened or the user confirmed this step after a mouse press. No full click was confirmed. Do not click again. Check the fresh page for the planned result before continuing.",
    };
  }
  return {
    actionPerformed: outcome === "ok" && kind !== "handoff",
    outcome,
    ...(note ? { feedback: note } : {}),
    ...(outcome === "unknown"
      ? { instruction: "This action may already have started. Do not repeat it." }
      : {}),
    ...(kind === "handoff" && outcome === "ok"
      ? {
          instruction:
            "The user returned control. Verify the result on this fresh page. Use only current refs. Do not repeat a previous action.",
        }
      : {}),
  };
}
