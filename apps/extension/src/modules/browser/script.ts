import { z } from "zod";

/** What the agent's script gave back. password: it did not run, a password field holds one. */
export type ScriptOutcome =
  | { kind: "value"; text: string }
  | { kind: "threw"; text: string }
  | { kind: "timeout" }
  | { kind: "password" };

export const SCRIPT_MAX = 8000;
const RESULT_MAX = 8000;
/** Under the 5-second browser command limit, so a slow script never reads as a broken tab. */
export const SCRIPT_TIMEOUT_MS = 4000;

/**
 * Whether any password field holds a value, in the page, its open shadow roots and its same-site
 * frames. Only yes or no leaves the page. Too many roots to check counts as yes.
 */
export const HOLDS_PASSWORD = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    if (i === 200) return true;
    const root = roots[i];
    for (const input of root.querySelectorAll('input[type="password"]')) if (input.value) return true;
    for (const element of root.querySelectorAll("*")) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element.tagName === "IFRAME") {
        try {
          if (element.contentDocument) roots.push(element.contentDocument);
        } catch {}
      }
    }
  }
  return false;
})()`;

const RemoteObjectSchema = z
  .object({ type: z.string(), value: z.unknown().optional(), description: z.string().optional() })
  .loose();
export const EvaluationSchema = z
  .object({
    result: RemoteObjectSchema,
    exceptionDetails: z
      .object({
        text: z.string(),
        exception: z.object({ description: z.string().optional() }).loose().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

function cut(text: string): string {
  return text.length > RESULT_MAX
    ? `${text.slice(0, RESULT_MAX)}... (${text.length} characters in all)`
    : text;
}

/**
 * A result as the model reads it: a string as it is, other values as JSON. A DOM node or a
 * function does not travel by value, so its description stands in ("div.cart").
 */
export function scriptText(result: z.infer<typeof RemoteObjectSchema>): string {
  if (result.value !== undefined)
    return cut(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
  if (result.type === "undefined") return "undefined";
  return cut(result.description ?? result.type);
}

/** What a script threw, as the model reads it. */
export function scriptError(
  details: NonNullable<z.infer<typeof EvaluationSchema>["exceptionDetails"]>,
): string {
  return cut(details.exception?.description ?? details.text);
}
