import {
  McpGetStatusInputSchema,
  McpRecordingInputSchema,
  McpRequestIdInputSchema,
} from "@enarro/shared";
import {
  VIDEO_TEMPLATE_IDS,
  VIDEO_TEMPLATES,
  VideoTemplateIdSchema,
  videoTemplateText,
} from "@enarro/shared/templates";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { BridgeError, type ClientRecordingBridge, type HealthReport } from "./bridge.ts";

export const ENARRO_MCP_INSTRUCTIONS =
  "Enarro records real browser videos in the user's Chrome. Call health first to check the connection and AI setup. For a video a platform reviews (Google OAuth verification, Meta App Review, TikTok, Slack Marketplace), or for a tour, how-to, release demo or bug report, call video_template first and follow its rules in your plan. Call request_recording with the goal and starting site. Send title and steps to run your own plan. Include only the scenes the user asked for. For message delivery, show the same existing message on both ends. If asked to reply, plan one reply and show it arriving. Don't require an automatic reply, a specific author or an extra test message unless asked. List in consequentialSteps the steps that act for the user (send, pay, post, delete, sign in, accept a consent screen): Enarro asks the user to approve the marked steps together before recording, and stops for the user at a click like that anywhere else. Use setupSteps only for work the video needs but shouldn't show. Once approved, Enarro does it off camera, signing in and accepting only the planned consent screens, then records the steps. setupSteps need Enarro 0.1.9 or newer; health shows the version. Put each step's caption in captions, not in the step text, and write them in the language the viewers read: Enarro shows them on the plan. From 0.3.15, save_recording includes visible captions for recorded steps. Wait for complete while Enarro adds them. captions need Enarro 0.2.0 or newer. The run starts with one tab on site. Say 'Open a tab on ...' for a step that needs a separate tab. The agent can open a separate tab with open_tab. From Enarro 0.3.11, reviewed multi-site plans follow verified site tabs by default with browser access. Verify the result in the return tab, not on a stale page. If the video needs a connection, check its current status for the intended app and account. Never reconnect an account that is already connected. Include the sign-in and return sites. A separate window or unverified tab needs the user. The default tab recording follows the run's tabs without a picker. Send capture 'screen' only when the video needs the address bar or the popup window itself; the user picks what to share. Versions 0.2.0 and older still need screen for multi-tab recordings. When the user lets AI apps record without asking (on by default in Enarro), Enarro can start ordinary plans and lets you save the video. On Enarro 0.3.4 and newer, plans with setup, marked actions or a pop-up window wait for the user to review the plan first; the user can watch, take over or stop. A video in which Enarro typed a password waits for the user to watch it and allow the save. Otherwise, or when Enarro needs something only the user can give (a site Chrome has not allowed, a screen to pick, an answer), the request waits for them in Enarro and get_status says why. For a test or demo account that the user gave you or the project already holds, send its sign-in in logins (Enarro 0.3.21 or newer): Enarro uses it for this video only, and its AI never sees the password. Never ask the user for a personal password or provider key, and never copy one to the clipboard. For the user's own accounts, Enarro uses the password the browser already filled or one the user saved in Enarro (Settings, Passwords) with its account, unattended runs included. When a sign-in needs a password Enarro doesn't have, the run hands control to the user and get_status names the site: tell the user to save its password in the browser or in Enarro. Use get_status with waitSeconds (e.g. 30) to follow the run without tight polling. Save only this session's completed video with save_recording. Never repeat uncertain commands.";

function describeProvider(provider: NonNullable<HealthReport["provider"]>): string {
  if (!provider.provider) return "none configured";
  const suffix = provider.ready
    ? ""
    : provider.auth === "subscription"
      ? " · NOT SIGNED IN"
      : " · NO API KEY";
  return `${provider.provider}${provider.model ? ` · model ${provider.model}` : ""}${suffix}`;
}

function formatHealth(report: HealthReport): string {
  const lines = [
    `connected: ${report.connected}`,
    `port: ${report.port}`,
    `extension: ${report.extension ? `${report.extension.id} (v${report.extension.version})` : "none"}`,
    `expected extension: ${report.expectedExtensionId}`,
    `recordings folder: ${report.outputDirectory}`,
  ];
  if (report.provider) {
    lines.push(`provider: ${describeProvider(report.provider)}`);
    lines.push(`active recording: ${report.provider.activeRecording}`);
  }
  lines.push("", report.next);
  return lines.join("\n");
}

export function createMcpServer(client: ClientRecordingBridge): McpServer {
  const server = new McpServer(
    { name: "enarro", version: pkg.version },
    { instructions: ENARRO_MCP_INSTRUCTIONS },
  );

  // Set title at both top-level and inside annotations so every MCP client and directory reads it.
  const labels = (title: string, hints: ToolAnnotations) => ({
    title,
    annotations: { title, ...hints },
  });

  const output = (
    body: Record<string, unknown>,
    isError = false,
    text = JSON.stringify(body),
  ): CallToolResult => ({
    content: [{ type: "text", text }],
    structuredContent: body,
    ...(isError ? { isError: true } : {}),
  });

  const invoke = async (
    work: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  ): Promise<CallToolResult> => {
    try {
      return output(await work());
    } catch (error) {
      if (error instanceof BridgeError)
        return output(
          {
            state: error.code === "unknown-request" ? "unknown" : "error",
            error: { code: error.code, message: error.message },
          },
          true,
        );
      console.error("[enarro-mcp] A local bridge operation failed. No command was retried.");
      return output(
        {
          state: "error",
          error: {
            code: "local-error",
            message:
              "The local bridge could not finish this operation. Call health and get_status before trying again. Nothing was retried.",
          },
        },
        true,
      );
    }
  };

  server.registerTool(
    "health",
    {
      ...labels("Enarro health", {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      description:
        "Check that the Enarro Chrome extension is reachable before requesting a video. Reports whether Enarro is connected, the port, extension ID and version, saved AI readiness, whether a recording is active and what to fix when something is missing. Call this first and after any connection error.",
    },
    async () => {
      const report = await client.health();
      return output({ ...report }, false, formatHealth(report));
    },
  );

  server.registerTool(
    "video_template",
    {
      ...labels("Video templates", {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      description:
        "Read how to plan a common kind of video: what a platform's review team must see (Google OAuth verification, Meta App Review, TikTok app review, Slack Marketplace), or what makes a good tour, how-to, release demo or bug report. Returns the rules for your steps and captions, what the user should have ready, what to check in the finished video and the capture to send. Without id, lists every template. Call it before request_recording.",
      inputSchema: z.object({ id: VideoTemplateIdSchema.optional() }).strict(),
    },
    ({ id }) => {
      if (!id)
        return output({
          templates: VIDEO_TEMPLATE_IDS.map((item) => {
            const { name, summary } = videoTemplateText(item, "en");
            return { id: item, name, summary };
          }),
        });
      const { name, before, after } = videoTemplateText(id, "en");
      const { rules, source, capture } = VIDEO_TEMPLATES[id];
      return output({
        id,
        name,
        rules,
        haveReady: before,
        checkAfter: after,
        capture: capture === "display" ? "screen" : "tab",
        ...(source ? { source } : {}),
      });
    },
  );

  server.registerTool(
    "request_recording",
    {
      ...labels("Request a video recording", {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      }),
      description:
        "Ask Enarro for a new browser video. Send site (the starting page). To supply your own plan, send title and steps with only the requested scenes. Mark the steps that act for the user in consequentialSteps, or Enarro stops for the user at each of those clicks. Use setupSteps only for essential work off camera, such as signing in if needed. Enarro does it before recording. setupSteps need Enarro 0.1.9 or newer. Put each step's caption in captions, one per step, not in the step text, in the language the viewers read; captions need Enarro 0.2.0 or newer. The run starts with one tab on site. It can open another with open_tab. Include all sign-in and return sites. From Enarro 0.3.11, reviewed multi-site plans follow verified site tabs by default with browser access. Other popups need the user. The default capture follows the run's tabs. Send capture \"screen\" only to show the address bar or the popup window itself, or for a multi-tab recording on 0.2.0 or older. When the user lets AI apps record without asking, Enarro can record ordinary plans on its own. On Enarro 0.3.4 and newer, plans with setup, marked actions or a pop-up wait for approval. Follow the request with get_status. Otherwise the request waits in Enarro's chat for the user. A site Chrome has not allowed waits for the user too. One active recording request at a time. For a test or demo account the user gave you or the project holds, send its sign-in in logins (Enarro 0.3.21 or newer). Never put a password anywhere else, and never ask the user for a personal one: Enarro uses the password the browser already filled or one the user saved in Enarro.",
      inputSchema: McpRecordingInputSchema,
    },
    (input) => invoke(() => client.requestRecording(input)),
  );

  server.registerTool(
    "get_status",
    {
      ...labels("Check recording status", {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      description:
        "Read the status of a recording request created by this MCP session: its state, a message saying what happens next or what it waits for, and the plan step being recorded. From Enarro 0.3.12, a takeover message identifies the blocker and whether the video is paused. Relay the reason instead of asking for another plan approval. If an account is unverified, do not assume it is missing. While a request that records without asking waits for the user, hold says why: site-access (with the origins Chrome must allow), no-ai, no-site, busy or failed (Enarro 0.2.0 or newer). Pass waitSeconds (e.g. 30, up to 55) to block until the status changes without tight polling. Includes the saved local file path and SHA-256 checksum once export finishes. After a disconnect, check status before doing anything again.",
      inputSchema: McpGetStatusInputSchema,
    },
    ({ requestId, waitSeconds }) => invoke(() => client.getStatus(requestId, waitSeconds)),
  );

  server.registerTool(
    "stop",
    {
      ...labels("Stop recording request", {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      description:
        "Ask Enarro to stop only this session's own recording request. Does not stop other recordings or delete video. Repeated calls do not send another stop command. Check get_status for the final state.",
      inputSchema: McpRequestIdInputSchema,
    },
    ({ requestId }) => invoke(() => client.stop(requestId)),
  );

  server.registerTool(
    "save_recording",
    {
      ...labels("Save exported video", {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      }),
      description:
        "Save this request's completed video to the bridge's private local recordings folder. When the user lets AI apps record without asking, this works as soon as the video is complete. Otherwise the user must first allow local export for this video in Enarro under Settings -> MCP; until then it returns needs_user and saves nothing. Returns saving during transfer; call get_status for the final path and SHA-256 checksum.",
      inputSchema: McpRequestIdInputSchema,
    },
    ({ requestId }) => invoke(() => client.saveRecording(requestId)),
  );

  return server;
}
