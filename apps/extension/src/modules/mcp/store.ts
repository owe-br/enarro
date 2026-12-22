import { z } from "zod";
import {
  ExtensionIdSchema,
  MCP_DEFAULT_PORT,
  McpPortSchema,
  McpRecordingRequestSchema,
  McpRecordingStatusSchema,
} from "@enarro/shared";
import { McpConfigSchema, McpUiEntrySchema, type McpConfig } from "../../shared/mcp.ts";

const MCP_REQUESTS_KEY = "enarro-mcp-requests";
const MCP_CONFIG_KEY = "enarro-mcp-config";
export const MAX_REQUESTS = 100;
// The bridge stays off until the person turns it on. Once it is on, AI apps record without asking.
export const DEFAULT_MCP_CONFIG: McpConfig = {
  enabled: false,
  port: MCP_DEFAULT_PORT,
  autonomous: true,
};

const McpOwnerSchema = z
  .object({
    brokerId: z.uuid(),
    clientId: z.uuid(),
    port: McpPortSchema,
    extensionId: ExtensionIdSchema,
  })
  .strict();

const EntrySchema = z
  .object({
    request: McpRecordingRequestSchema,
    status: McpRecordingStatusSchema,
    owner: McpOwnerSchema,
    selected: z.boolean(),
    autonomous: z.boolean().default(false),
    hold: McpUiEntrySchema.shape.hold,
    // Enarro pressed Start for this run once. A start that failed is never pressed again.
    autoStarted: z.boolean().default(false),
    // The run typed a password while it recorded: its video is never saved without the person.
    passwordRecorded: z.literal(true).optional(),
    captioned: z.literal(true).optional(),
    exportState: McpUiEntrySchema.shape.exportState,
    sentBytes: McpUiEntrySchema.shape.sentBytes,
    runStartedAt: z.number().nonnegative().optional(),
    stopping: z.boolean(),
  })
  .strict()
  .refine((entry) => entry.status.requestId === entry.request.requestId);

export type McpEntry = z.infer<typeof EntrySchema>;
export type McpOwner = z.infer<typeof McpOwnerSchema>;

export async function readMcpStore(): Promise<{ config: McpConfig; entries: McpEntry[] }> {
  await Promise.all([
    chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
    chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  ]);
  const [local, session]: [Record<string, unknown>, Record<string, unknown>] = await Promise.all([
    chrome.storage.local.get(MCP_CONFIG_KEY),
    chrome.storage.session.get(MCP_REQUESTS_KEY),
  ]);
  const saved = local[MCP_CONFIG_KEY];
  const config = saved === undefined ? DEFAULT_MCP_CONFIG : McpConfigSchema.parse(saved);
  const rawEntries = session[MCP_REQUESTS_KEY];
  const parsedEntries =
    rawEntries === undefined
      ? { success: true as const, data: [] }
      : z.array(EntrySchema).max(MAX_REQUESTS).safeParse(rawEntries);
  if (!parsedEntries.success) throw new Error("mcp-storage");
  const entries = parsedEntries.data;
  if (new Set(entries.map((entry) => entry.request.requestId)).size !== entries.length)
    throw new Error("mcp-storage");
  return { config, entries };
}

export async function saveMcpConfig(config: McpConfig): Promise<void> {
  await chrome.storage.local.set({ [MCP_CONFIG_KEY]: McpConfigSchema.parse(config) });
}

export async function saveMcpEntries(entries: McpEntry[]): Promise<void> {
  await chrome.storage.session.set({
    [MCP_REQUESTS_KEY]: z.array(EntrySchema).max(MAX_REQUESTS).parse(entries),
  });
}
