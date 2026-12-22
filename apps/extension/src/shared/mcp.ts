import { z } from "zod";
import {
  McpHoldSchema,
  McpPortSchema,
  McpRecordingStatusSchema,
  McpRequestViewSchema,
} from "@enarro/shared";

export type { McpRecordingRequest } from "@enarro/shared";

/** The names AI apps send when they connect (MCP clientInfo), as their makers write them. */
const APP_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-ai": "Claude",
  "cursor-vscode": "Cursor",
  "codex-mcp-client": "Codex",
};
const ACRONYMS = new Set(["ai", "cli", "ide", "mcp", "vs"]);

/**
 * The name people know an AI app by, from the name it sent when it connected: "claude-code" reads
 * "Claude Code". Undefined when it sent none, so the caller says "An AI app".
 */
export function appLabel(clientName: string | undefined): string | undefined {
  const name = clientName?.trim();
  if (!name) return undefined;
  const key = name.toLowerCase();
  if (Object.hasOwn(APP_NAMES, key)) return APP_NAMES[key];
  // ponytail: an app we don't list keeps a name it wrote for people ("Visual Studio Code"); a
  // machine name ("gemini-cli-mcp-client") loses its "client" part and gets capitals. Add an app
  // to APP_NAMES when its name still reads wrong.
  if (/[A-Z\s]/.test(name)) return name;
  const words = name
    .replace(/[-_](?:mcp[-_])?client$/, "")
    .split(/[-_.]+/)
    .filter(Boolean);
  const label = words
    .map((word) =>
      ACRONYMS.has(word) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(" ");
  return label || undefined;
}

export const McpConfigSchema = z
  .object({
    enabled: z.boolean(),
    port: McpPortSchema,
    // AI apps record without asking: plan, start, drive the plan's sites and save the video.
    // A setting saved before this switch existed reads as on.
    autonomous: z.boolean().default(true),
  })
  .strict();
export type McpConfig = z.infer<typeof McpConfigSchema>;

export const McpUiRequestSchema = z.discriminatedUnion("type", [
  z.object({ target: z.literal("mcp"), type: z.literal("status") }).strict(),
  z
    .object({
      target: z.literal("mcp"),
      type: z.literal("set-config"),
      enabled: z.boolean(),
      port: McpPortSchema,
      autonomous: z.boolean(),
    })
    .strict(),
  z
    .object({ target: z.literal("mcp"), type: z.literal("use-request"), requestId: z.uuid() })
    .strict(),
  z
    .object({ target: z.literal("mcp"), type: z.literal("cancel-request"), requestId: z.uuid() })
    .strict(),
  z
    .object({
      target: z.literal("mcp"),
      type: z.literal("allow-export"),
      requestId: z.uuid(),
      recordingId: z.uuid(),
      allowed: z.boolean(),
      outputDirectory: z.string().min(1).max(4096).optional(),
    })
    .strict(),
]);
export type McpUiRequest = z.infer<typeof McpUiRequestSchema>;

/** Only these planning failures can reach the panel, a notification or the calling app. */
export const PlanningIssueSchema = z.enum([
  "browser-window",
  "browser-timeout",
  "browser-tab-site",
  "browser-permission",
  "agent-instructions-unavailable",
  "agent-plan-too-long",
  "mcp-connection",
]);
export type PlanningIssue = z.infer<typeof PlanningIssueSchema>;
const RequestHoldSchema = McpHoldSchema.or(
  z.object({ reason: z.literal("failed"), cause: PlanningIssueSchema }).strict(),
);
export type RequestHold = z.infer<typeof RequestHoldSchema>;

export const McpUiEntrySchema = z
  .object({
    // Sign-ins name their site and account only: a page never receives a password.
    request: McpRequestViewSchema,
    status: McpRecordingStatusSchema,
    owned: z.boolean(),
    selected: z.boolean(),
    // It arrived while AI apps could record without asking.
    autonomous: z.boolean(),
    // Enarro typed a password while it recorded, so the person allows the export even then.
    passwordRecorded: z.literal(true).optional(),
    hold: RequestHoldSchema.optional(),
    exportState: z.enum(["idle", "sending", "saved", "failed"]),
    sentBytes: z.number().int().nonnegative(),
  })
  .strict();

export const McpUiStateSchema = z
  .object({
    enabled: z.boolean(),
    port: McpPortSchema,
    autonomous: z.boolean(),
    connection: z.enum(["disabled", "waiting", "connecting", "connected", "error"]),
    error: z.enum(["protocol", "storage"]).nullable(),
    outputDirectory: z.string().max(4096).nullable(),
    maxRecordingBytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024)
      .nullable(),
    requests: z.array(McpUiEntrySchema).max(100),
  })
  .strict();
export type McpUiState = z.infer<typeof McpUiStateSchema>;
