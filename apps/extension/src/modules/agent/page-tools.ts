import { BrowserToolSchema } from "@enarro/shared";
import { z } from "zod";
import { KEY_NAMES, MODIFIERS, resolveKey } from "../browser/keys";
import { SCRIPT_MAX } from "../browser/script";

// TabRunner's page tools, for the person's own AI. Enarro AI's server does not offer them.
const ScreenshotArgs = z.object({}).strict();
const EvaluateArgs = z.object({ script: z.string().trim().min(1).max(SCRIPT_MAX) }).strict();
const PressKeyArgs = z
  .object({
    key: z
      .string()
      .refine(
        (key) => resolveKey(key) !== undefined,
        `Use one of ${KEY_NAMES.join(", ")} or one character.`,
      ),
    modifiers: z.array(z.enum(MODIFIERS)).max(MODIFIERS.length),
  })
  .strict();
const TypeArgs = z.object({ text: z.string().min(1).max(2000) }).strict();

export const AgentToolSchema = z.union([
  BrowserToolSchema,
  ScreenshotArgs.extend({ kind: z.literal("screenshot") }),
  EvaluateArgs.extend({ kind: z.literal("evaluate") }),
  PressKeyArgs.extend({ kind: z.literal("press_key") }).refine(
    ({ key, modifiers }) =>
      key.toLowerCase() !== "v" || modifiers.every((name) => name === "Shift" || name === "Alt"),
    "Paste is not available: the clipboard is the person's and may hold a password. Use type or fill.",
  ),
  TypeArgs.extend({ kind: z.literal("type") }),
]);
export type AgentTool = z.infer<typeof AgentToolSchema>;

const SCREENSHOT_DESCRIPTION =
  "See the current tab as an image: layout, icons, images and anything the page read leaves out. Read-only.";
const EVALUATE_DESCRIPTION = `Run JavaScript in the current tab's page, as in the browser console, and get its result back as text (up to ${SCRIPT_MAX} characters). Use an expression, or statements that return a value; await works. Use it to read what the page read misses (attributes, values of non-password fields, shadow roots, same-site frames, data the page loaded) or to reach a control a click cannot. A click it makes counts as the user's. It does not run while a password field holds a password. Never use it to send, post, pay, delete or sign in: click those controls, so the plan's rules apply.`;
const PRESS_KEY_DESCRIPTION = `Press one key on whatever has focus: ${KEY_NAMES.join(", ")}, or one character. modifiers: any of ${MODIFIERS.join(", ")} held for a shortcut (Mod is Command on a Mac, Control elsewhere), [] for none. Enter submits a focused form or sends a focused message box.`;
const TYPE_DESCRIPTION =
  "Type text into whatever has focus, as the user would. Click the field first. Use fill instead to replace a field's whole value.";

/** The page tools as the own AI's tool list offers them. */
export const PAGE_TOOLS: readonly {
  name: AgentTool["kind"];
  description: string;
  schema: z.ZodObject;
}[] = [
  { name: "screenshot", description: SCREENSHOT_DESCRIPTION, schema: ScreenshotArgs },
  { name: "evaluate", description: EVALUATE_DESCRIPTION, schema: EvaluateArgs },
  { name: "press_key", description: PRESS_KEY_DESCRIPTION, schema: PressKeyArgs },
  { name: "type", description: TYPE_DESCRIPTION, schema: TypeArgs },
];

/** How the own AI reaches a page: the read, a screenshot when it sees images, a script, keys. */
export function pageToolsRule(screenshots: boolean): string {
  const look = screenshots
    ? " Take a screenshot when the page read leaves something out, such as icons, images, layout or a control with no name."
    : "";
  return `Each page read lists the top document's controls with fresh refs.${look} Run a script with evaluate to read or reach what the list misses: open shadow roots, same-site frames, a value or attribute, or a control a click cannot reach. Use press_key for Enter, Escape, Tab and the arrows, and type for text into the field that has focus. When an action does not work, look again and try another way yourself before you hand off. A file chooser needs takeover.`;
}
