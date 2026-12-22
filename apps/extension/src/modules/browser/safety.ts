import { z } from "zod";
import type { RunNotice } from "../../shared/agent";
import { PROOF_ORIGIN } from "../../shared/protocol";

type ProofErrorCode =
  | "stopped"
  | "interrupted"
  | "origin"
  | "permission"
  | "owner"
  | "busy"
  | "attach"
  | "timeout"
  | "page"
  | "control"
  | NonNullable<RunNotice["controlIssue"]>
  | "click-unknown"
  | "field-unknown"
  | "tab-limit"
  | "read-changed"
  | "scroll"
  | "input"
  | "credential"
  | "browser"
  | "journal"
  | "used"
  // A tab the run opened that the agent cannot use: a site outside the plan, or one too many.
  | "other-tab"
  | "tab-read"
  // A tab the run opened while only the first tab is being recorded.
  | "tab-recording"
  | "dialog"
  | "input-blocked"
  // A screenshot Chrome would not take. It changes nothing, so the agent hears it and goes on.
  | "capture"
  // The tab is on a site the plan does not list, as a sign-in is on its way back to the app.
  | "off-plan";

export class ProofError extends Error {
  /** Only failures proven to precede the press, field write or tab switch. */
  get notSent(): RunNotice["controlIssue"] {
    switch (this.code) {
      case "stale":
      case "covered":
      case "target-moved":
      case "target-blocked":
      case "tab-unavailable":
        return this.code;
      default:
        return undefined;
    }
  }

  /** Chrome's own words for a failure it reported, its addresses cut to origin and path. */
  detail?: string;
  /** The agent's tool call and page that met the failure, once the executor knows it. */
  action?: string;

  /** Site names an unapproved tab. Tab ID names the run's tab behind a browser prompt. */
  constructor(
    readonly code: ProofErrorCode,
    readonly site?: string,
    readonly tabId?: number,
    readonly reason?: RunNotice["reason"],
  ) {
    super(`browser-${code}`);
    this.name = "ProofError";
  }
}

/** Chrome acknowledged mousePressed but we withheld mouseReleased. Never an unsent action. */
export class UnconfirmedPress extends ProofError {
  constructor(
    readonly issue: NonNullable<RunNotice["pressIssue"]>,
    tabId: number,
  ) {
    super("click-unknown", undefined, tabId);
  }
}

export function safeError(error: unknown): ProofError {
  if (error instanceof ProofError) return error;
  const safe = new ProofError("browser");
  const message = error instanceof Error ? error.message.trim() : "";
  if (message) safe.detail = withoutQueries(message).slice(0, 300);
  return safe;
}

/** A message with each address cut to its origin and path, so no token in a query goes along. */
export function withoutQueries(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, (raw) => redactUrl(raw) || "[URL]");
}

/** What a failure was: its code, the call that met it and what Chrome said. */
export function explain(error: ProofError): string {
  const site = error.site ? ` (${error.site})` : "";
  const during = error.action ? ` during ${error.action}` : "";
  const said = error.detail ? `. Chrome said: ${error.detail}` : "";
  return `${error.message}${site}${during}${said}`;
}

export function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ProofError("stopped");
}

export const TIMEOUT_MS = 5_000;

export function bounded<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  checkSignal(signal);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (result: { value: T } | { error: ProofError }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if ("error" in result) reject(result.error);
      else resolve(result.value);
    };
    const abort = () => finish({ error: new ProofError("stopped") });
    const timer = setTimeout(() => finish({ error: new ProofError("timeout") }), TIMEOUT_MS);
    signal?.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        checkSignal(signal);
        return operation();
      })
      .then(
        (value) => finish({ value }),
        (error: unknown) => finish({ error: safeError(error) }),
      );
  });
}

export function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

export function approvedOrigins(values: readonly string[]): readonly string[] {
  if (!Array.isArray(values) || values.length === 0 || values.length > 16)
    throw new ProofError("origin");
  const origins = values.map((value) => {
    try {
      if (typeof value !== "string") throw new ProofError("origin");
      const url = new URL(value);
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.hostname.includes("*") &&
        !url.username &&
        !url.password &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash
      )
        return url.origin;
    } catch {
      // Approval accepts exact HTTP(S) origins, never URL patterns.
    }
    throw new ProofError("origin");
  });
  return Object.freeze([...new Set(origins)].sort());
}

export function requireAllowedUrl(value: string | undefined, origins: readonly string[]): URL {
  try {
    const url = new URL(value ?? "");
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      origins.includes(url.origin) &&
      !url.username &&
      !url.password
    )
      return url;
  } catch {
    // Invalid and missing URLs are treated like an unapproved origin.
  }
  throw new ProofError("origin", URL.parse(value ?? "")?.host || undefined);
}

export function requireProofUrl(value: string | undefined): URL {
  return requireAllowedUrl(value, [PROOF_ORIGIN]);
}

export const SITE_TAB_PERMISSION: chrome.permissions.Permissions = {
  permissions: ["webNavigation"],
};

export function originPermission(origin: string): string {
  approvedOrigins([origin]);
  const url = new URL(origin);
  // Chrome host grants cover all ports. The session still checks the exact origin.
  return `${url.protocol}//${url.hostname}/*`;
}

export async function requireHostPermission(origin: string, signal: AbortSignal): Promise<void> {
  const granted = await bounded(
    () => chrome.permissions.contains({ origins: [originPermission(origin)] }),
    signal,
  );
  checkSignal(signal);
  if (!granted) throw new ProofError("permission");
}

export async function currentBrowserTab(
  tabId: number,
  origins: readonly string[],
  signal: AbortSignal,
  requirePermission: boolean,
): Promise<chrome.tabs.Tab> {
  const tab = await bounded(() => chrome.tabs.get(tabId), signal);
  checkSignal(signal);
  const current = requireAllowedUrl(tab.url, origins);
  const pending = tab.pendingUrl ? requireAllowedUrl(tab.pendingUrl, origins) : undefined;
  if (requirePermission) {
    await requireHostPermission(current.origin, signal);
    if (pending && pending.origin !== current.origin)
      await requireHostPermission(pending.origin, signal);
  }
  checkSignal(signal);
  return tab;
}

/** What the page answers to a text or password fill. It checks everything before it writes. */
export const FillResultSchema = z.object({ kind: z.enum(["filled", "blocked", "stale"]) }).strict();
/** Whether a password field holds a password. Never its value. */
export const PasswordStateSchema = z
  .object({ kind: z.enum(["filled", "empty", "blocked", "stale"]) })
  .strict();

/** Any answer but "filled" from the page itself means nothing was typed. */
export function assertFilled(
  { documentId, result }: { documentId: string; result: z.infer<typeof FillResultSchema> },
  expectedDocument: string,
): void {
  if (documentId !== expectedDocument) throw new ProofError("field-unknown");
  if (result.kind !== "filled")
    throw new ProofError(result.kind === "stale" ? "stale" : "target-blocked");
}

// T reaches the return type (`result` is the schema's output). tsgolint misses that through zod's types.
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
export function scriptResult<T extends z.ZodType>(raw: unknown, schema: T) {
  const parsed = z
    .array(
      z.object({
        frameId: z.literal(0),
        documentId: z.string().min(1),
        result: schema,
      }),
    )
    .length(1)
    .safeParse(raw);
  const result = parsed.success ? parsed.data[0] : undefined;
  if (!result) throw new ProofError("browser");
  return result;
}
