import { z } from "zod";
import {
  ConsequentialStepsSchema,
  PLAN_CAPTION_MAX,
  PLAN_STEPS_MAX,
  PlanCaptionsSchema,
  PlanSchema,
  planLength,
  OriginSchema,
  SetupStepsSchema,
  STEP_TITLE_RULE,
  siteOrigin,
} from "./runs.ts";

export const ExtensionIdSchema = z.string().regex(/^[a-p]{32}$/);

// 3: a request can carry the caller's own plan (title, steps, the steps that act for the user,
// sites) and ask for screen capture. setupSteps and captions came later in 3, so the broker sends
// them only to an extension that runs them (0.1.9 and 0.2.0 or newer).
export const MCP_PROTOCOL_VERSION = 3;
export const MCP_DEFAULT_PORT = 43129;
export const MCP_MAX_CHUNK_BYTES = 256 * 1024;
export const MCP_BINARY_HEADER_BYTES = 40;
export const MCP_MAX_VIDEO_BYTES = 512 * 1024 * 1024;

export const McpPortSchema = z.number().int().min(1024).max(65535);

export function validMcpPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function mcpEndpoint(port: number): string {
  const valid = McpPortSchema.parse(port);
  return `ws://127.0.0.1:${valid}/ws`;
}

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

export const McpBrokerInfoSchema = z
  .object({
    protocolVersion: z.literal(MCP_PROTOCOL_VERSION),
    brokerId: z.uuid(),
    port: McpPortSchema,
    extensionId: ExtensionIdSchema,
    maxChunkBytes: z.number().int().positive().max(MCP_MAX_CHUNK_BYTES),
    maxRecordingBytes: z.number().int().positive().max(MCP_MAX_VIDEO_BYTES),
    outputDirectory: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^\P{Cc}+$/u),
    // What this broker reads beyond protocol 3. Sent only to an extension new enough to parse the
    // list (MCP_FEATURES_SINCE), since an older one refuses an unknown field.
    features: z.array(z.string().min(1).max(40)).max(16).optional(),
  })
  .strict();
export type McpBrokerInfo = z.infer<typeof McpBrokerInfoSchema>;

/** A status may carry `hold`. A broker without it closes the connection on the field. */
export const MCP_FEATURE_STATUS_HOLD = "status-hold";
/** The first Enarro release that reads a broker's features. */
export const MCP_FEATURES_SINCE = [0, 2, 0] as const;

export const McpProviderInfoSchema = z
  .object({
    // Always the same since Enarro has no account. Brokers already installed require it.
    mode: z.literal("own-key"),
    ready: z.boolean(),
    provider: z.string().min(1).max(80).nullable(),
    model: z.string().min(1).max(160).nullable(),
    auth: z.enum(["subscription", "key", "local"]).nullable(),
    activeRecording: z.boolean(),
  })
  .strict();
export type McpProviderInfo = z.infer<typeof McpProviderInfoSchema>;

/**
 * A demo or test account's sign-in that an AI app sends with its request. Enarro types it on that
 * site's sign-in for this video only. Its AI sees the site and the account, never the password.
 */
export const McpLoginSchema = z
  .object({
    site: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .describe("The site this sign-in is for, such as app.example.com."),
    username: z
      .string()
      .trim()
      .max(320)
      .describe('The account\'s email or username. Use "" when the site asks only for a password.'),
    password: z.string().min(1).max(2000).describe("The account's password."),
  })
  .strict();
export type McpLogin = z.infer<typeof McpLoginSchema>;

const McpRecordingFields = z
  .object({
    goal: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .describe("What the video should show and who watches it, in plain words."),
    site: z
      .url()
      .max(2000)
      .refine((raw) => {
        if (!URL.canParse(raw)) return false;
        const url = new URL(raw);
        return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
      })
      .optional()
      .describe(
        "The page the recording starts on. Without it, Enarro uses the tab the user is on.",
      ),
    instructions: z
      .string()
      .trim()
      .max(8000)
      .optional()
      .describe("Anything else the agent should know, such as the data to use or what to avoid."),
    title: PlanSchema.shape.title
      .optional()
      .describe(
        "The video's title in 5 to 10 words. It also names the video in Enarro. Send it only with steps.",
      ),
    steps: PlanSchema.shape.steps
      .optional()
      .describe(
        `Only the requested scenes, in order. For message delivery, show the same existing message on both ends. If asked to reply, plan one reply and show it arriving. Don't require an automatic reply, a specific author or an extra test message unless asked. ${STEP_TITLE_RULE}`,
      ),
    setupSteps: SetupStepsSchema.optional().describe(
      `Only what's needed off camera before step 1. For connections, check the current status for the intended app and account. Don't rely on a stale page. Never reconnect an account that is already connected. Enarro runs setup first under the same rules as steps. Once approved, each setup step may sign in or accept a planned consent screen without asking again. Include setup sites in sites. Never put a password here: send a demo or test account's sign-in in logins. For the user's own accounts, Enarro uses the password the browser already filled or one the user saved in Enarro. Needs Enarro 0.1.9 or newer. Send only with steps; setupSteps and steps together hold at most 30. ${STEP_TITLE_RULE}`,
    ),
    captions: PlanCaptionsSchema.optional().describe(
      `The video's captions, one per step in the same order (as many as steps), each at most ${PLAN_CAPTION_MAX} characters: what the viewer reads on screen while that step plays. Put them here, not in the step text, and write them in the language the viewers read. An empty string leaves a step without a caption. From Enarro 0.3.15, save_recording includes visible captions for steps with recorded times. The original video, optional .vtt file and voice-over draft stay in Enarro. Without captions, the caption file names each action Enarro takes. Needs Enarro 0.2.0 or newer. Send only with steps.`,
    ),
    consequentialSteps: ConsequentialStepsSchema.optional().describe(
      'The numbers (from 1) of your steps that act for the user: send, pay, post, delete, sign in or accept a consent screen. Enarro does these without asking, and the plan shows them as "On your behalf". A click like that on any other step stops and waits for the user. Send only with steps.',
    ),
    sites: PlanSchema.shape.sites
      .optional()
      .describe(
        "Other sites the run opens besides site, setupSteps included, such as accounts.example.com. Enarro uses only sites the user allowed in Chrome.",
      ),
    logins: z
      .array(McpLoginSchema)
      .max(4)
      .optional()
      .describe(
        "Sign-ins for a test or demo account, when the user gave you one or the project already holds it (seed data, a test environment). One per site, and each site must be site or one of sites. Enarro uses them for this video only, types each on its site's sign-in, and its AI never sees the password. Never ask the user for a personal password in chat: for the user's own accounts, Enarro uses the password the browser already filled or one the user saved in Enarro. Needs Enarro 0.3.21 or newer.",
      ),
    capture: z
      .enum(["tab", "screen"])
      .optional()
      .describe(
        'What to record: "tab" (the default: follows the run\'s active tab and records the page only) or "screen" (the user picks a window or screen in Chrome; use it to show the address bar or the popup window itself). Enarro 0.2.0 and older need "screen" to follow tabs.',
      ),
  })
  .strict();

/** Every site is a real address, and a title and step numbers come with the steps they name. */
function checkPlan(input: z.infer<typeof McpRecordingFields>, context: z.RefinementCtx): void {
  if (input.title !== undefined && input.steps === undefined)
    context.addIssue({ code: "custom", path: ["title"], message: "Send title with steps." });
  if (input.setupSteps?.length && input.steps === undefined)
    context.addIssue({
      code: "custom",
      path: ["setupSteps"],
      message: "Send setupSteps with steps.",
    });
  if (input.steps && planLength({ steps: input.steps, setup: input.setupSteps }) > PLAN_STEPS_MAX)
    context.addIssue({
      code: "custom",
      path: ["setupSteps"],
      message: `setupSteps and steps together hold at most ${PLAN_STEPS_MAX}.`,
    });
  if (input.captions && input.captions.length !== (input.steps?.length ?? 0))
    context.addIssue({
      code: "custom",
      path: ["captions"],
      message: input.steps
        ? `Send one caption per step: ${input.steps.length} steps need ${input.steps.length} captions, not ${input.captions.length}. Use "" for a step without one.`
        : "Send captions with steps.",
    });
  for (const [index, step] of (input.consequentialSteps ?? []).entries())
    if (step > (input.steps?.length ?? 0))
      context.addIssue({
        code: "custom",
        path: ["consequentialSteps", index],
        message: input.steps
          ? `There is no step ${step}. Number your steps from 1.`
          : "Send consequentialSteps with steps.",
      });
  const planned = new Set<string>();
  for (const [index, site] of (input.sites ?? []).entries()) {
    try {
      planned.add(siteOrigin(site));
    } catch {
      context.addIssue({
        code: "custom",
        path: ["sites", index],
        message: "Use a website address such as example.com.",
      });
    }
  }
  if (input.site && URL.canParse(input.site)) planned.add(new URL(input.site).origin);
  const signedIn = new Set<string>();
  for (const [index, login] of (input.logins ?? []).entries()) {
    let origin: string;
    try {
      origin = siteOrigin(login.site);
    } catch {
      context.addIssue({
        code: "custom",
        path: ["logins", index, "site"],
        message: "Use a website address such as example.com.",
      });
      continue;
    }
    if (signedIn.has(origin))
      context.addIssue({
        code: "custom",
        path: ["logins", index, "site"],
        message: "Send one sign-in per site.",
      });
    else if (!planned.has(origin))
      context.addIssue({
        code: "custom",
        path: ["logins", index, "site"],
        message: "Add this site to site or sites too.",
      });
    signedIn.add(origin);
  }
}

export const McpRecordingInputSchema = McpRecordingFields.superRefine(checkPlan);

/** The request's own site and the other sites it names, as origins, each once. */
export function requestOrigins(request: Pick<McpRecordingInput, "site" | "sites">): string[] {
  const sites = [...(request.site ? [request.site] : []), ...(request.sites ?? [])];
  return [...new Set(sites.map(siteOrigin))];
}
export const McpRecordingRequestSchema = McpRecordingFields.extend({
  requestId: z.uuid(),
  clientName: z.string().trim().min(1).max(120).optional(),
}).superRefine(checkPlan);

/** A request as Enarro's pages see it: each sign-in names its site and account, never a password. */
export const McpRequestViewSchema = McpRecordingFields.extend({
  requestId: z.uuid(),
  clientName: z.string().trim().min(1).max(120).optional(),
  logins: z
    .array(McpLoginSchema.omit({ password: true }))
    .max(4)
    .optional(),
}).strict();
export type McpRequestView = z.infer<typeof McpRequestViewSchema>;

export function requestView({ logins, ...request }: McpRecordingRequest): McpRequestView {
  return {
    ...request,
    ...(logins ? { logins: logins.map(({ site, username }) => ({ site, username })) } : {}),
  };
}
export const McpRequestIdInputSchema = z.object({ requestId: z.uuid() }).strict();
export const McpGetStatusInputSchema = McpRequestIdInputSchema.extend({
  waitSeconds: z.number().min(0).max(55).optional(),
});
export type McpRecordingInput = z.infer<typeof McpRecordingInputSchema>;
export type McpRecordingRequest = z.infer<typeof McpRecordingRequestSchema>;
export type McpGetStatusInput = z.infer<typeof McpGetStatusInputSchema>;

export const McpMediaSchema = z
  .object({
    mimeType: z
      .string()
      .max(160)
      .regex(/^video\/(?:webm|mp4)(?:;[ -~]+)?$/),
    bytes: z.number().int().positive().max(MCP_MAX_VIDEO_BYTES),
    durationMs: z.number().nonnegative().optional(),
  })
  .strict();
export const McpErrorSchema = z
  .object({ code: z.string().min(1).max(80), message: z.string().min(1).max(1000) })
  .strict();
/**
 * Why a request that could record without asking waits for the person instead: Chrome does not
 * let Enarro use one of its sites yet, no AI is ready, Enarro has no tab for it, another video is
 * in progress, or planning could not start.
 */
export const McpHoldSchema = z.discriminatedUnion("reason", [
  z
    .object({
      reason: z.literal("site-access"),
      origins: z.array(OriginSchema).min(1).max(13),
    })
    .strict(),
  z.object({ reason: z.enum(["no-ai", "no-site", "busy", "failed"]) }).strict(),
]);
export type McpHold = z.infer<typeof McpHoldSchema>;

export const McpRecordingStatusSchema = z
  .object({
    requestId: z.uuid(),
    revision: z.number().int().nonnegative(),
    state: z.enum([
      "awaiting_user",
      "planning",
      "question",
      "approval",
      "starting",
      "running",
      "action",
      "takeover",
      "complete",
      "stopped",
      "failed",
      "unknown",
    ]),
    runId: z.uuid().optional(),
    recordingId: z.uuid().optional(),
    message: z.string().max(1000),
    error: McpErrorSchema.optional(),
    media: McpMediaSchema.optional(),
    exportAllowed: z.boolean().default(false),
    // What only the user can give before a request that records without asking goes on.
    hold: McpHoldSchema.optional(),
  })
  .strict();
export type McpRecordingStatus = z.infer<typeof McpRecordingStatusSchema>;

const scopedCommand = { clientId: z.uuid(), commandId: z.uuid(), requestId: z.uuid() };
export const McpBrowserMessageSchema = z.union([
  z
    .object({
      type: z.literal("hello"),
      protocolVersion: z.number().int().positive(),
      extensionId: ExtensionIdSchema,
      version: z.string().min(1).max(40),
    })
    .strict(),
  z.object({ type: z.literal("pong") }).strict(),
  z
    .object({
      type: z.literal("health-reply"),
      commandId: z.uuid(),
      ok: z.literal(true),
      info: McpProviderInfoSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("health-reply"),
      commandId: z.uuid(),
      ok: z.literal(false),
      error: McpErrorSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("client-closed"),
      commandId: z.uuid(),
      clientId: z.uuid(),
    })
    .strict(),
  z
    .object({ type: z.literal("status"), clientId: z.uuid(), status: McpRecordingStatusSchema })
    .strict(),
  z
    .object({
      type: z.literal("reply"),
      ...scopedCommand,
      ok: z.literal(true),
      status: McpRecordingStatusSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("reply"),
      ...scopedCommand,
      ok: z.literal(false),
      error: McpErrorSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("export-begin"),
      ...scopedCommand,
      recordingId: z.uuid(),
      media: McpMediaSchema,
    })
    .strict(),
  z.object({ type: z.literal("export-finish"), ...scopedCommand }).strict(),
]);
export type McpBrowserMessage = z.infer<typeof McpBrowserMessageSchema>;

export const McpServerMessageSchema = z.discriminatedUnion("type", [
  McpBrokerInfoSchema.extend({ type: z.literal("hello-accepted") }),
  z.object({ type: z.literal("ping"), clientIds: z.array(z.uuid()).max(256) }).strict(),
  z.object({ type: z.literal("health-request"), commandId: z.uuid() }).strict(),
  z.object({ type: z.literal("close-client"), commandId: z.uuid(), clientId: z.uuid() }).strict(),
  z
    .object({
      type: z.literal("request"),
      clientId: z.uuid(),
      commandId: z.uuid(),
      request: McpRecordingRequestSchema,
    })
    .strict(),
  z.object({ type: z.literal("status-request"), ...scopedCommand }).strict(),
  z.object({ type: z.literal("stop"), ...scopedCommand }).strict(),
  z.object({ type: z.literal("export-request"), ...scopedCommand, recordingId: z.uuid() }).strict(),
  z
    .object({
      type: z.literal("export-ack"),
      ...scopedCommand,
      sequence: z.number().int().min(-1),
      receivedBytes: z.number().int().nonnegative().max(MCP_MAX_VIDEO_BYTES),
    })
    .strict(),
  z
    .object({
      type: z.literal("export-result"),
      ...scopedCommand,
      ok: z.boolean(),
      bytes: z.number().int().positive().max(MCP_MAX_VIDEO_BYTES).optional(),
      sha256: hex32.optional(),
      error: McpErrorSchema.optional(),
    })
    .strict(),
]);
export type McpServerMessage = z.infer<typeof McpServerMessageSchema>;

// Frames carry the 36-byte command UUID, a 4-byte big-endian sequence, then video.
// Wait for begin ack -1 and one ack per frame. Decoding never copies the video bytes.
export function encodeMcpChunk(
  commandId: string,
  sequence: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (
    !z.uuid().safeParse(commandId).success ||
    !Number.isInteger(sequence) ||
    sequence < 0 ||
    sequence > 0xffffffff ||
    payload.length < 1 ||
    payload.length > MCP_MAX_CHUNK_BYTES
  )
    throw new Error("The video chunk has an invalid ID, sequence or size.");
  const frame = new Uint8Array(MCP_BINARY_HEADER_BYTES + payload.length);
  frame.set(new TextEncoder().encode(commandId));
  new DataView(frame.buffer).setUint32(36, sequence, false);
  frame.set(payload, MCP_BINARY_HEADER_BYTES);
  return frame;
}

export function decodeMcpChunk(
  frame: Uint8Array,
): { commandId: string; sequence: number; payload: Uint8Array } | null {
  if (
    frame.length <= MCP_BINARY_HEADER_BYTES ||
    frame.length > MCP_BINARY_HEADER_BYTES + MCP_MAX_CHUNK_BYTES
  )
    return null;
  const commandId = new TextDecoder().decode(frame.subarray(0, 36));
  if (!z.uuid().safeParse(commandId).success) return null;
  return {
    commandId,
    sequence: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(36, false),
    payload: frame.subarray(MCP_BINARY_HEADER_BYTES),
  };
}
