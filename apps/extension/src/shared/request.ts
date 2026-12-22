import { z } from "zod";
import type { AgentRequest } from "./agent.ts";
import type { McpUiRequest } from "./mcp.ts";
import type { ProviderRequest } from "./sign-in.ts";
import type {
  NarrationExportRequest,
  OffscreenNarrationRequestSchema,
  NarrationOwnerRequestSchema,
} from "./narration.ts";
import type { OffscreenVoiceRequest, VoiceOwnerRequest, VoiceRequest } from "./voice.ts";
import type {
  BackgroundRequest,
  DisplayRequestSchema,
  OffscreenRequestSchema,
} from "./protocol.ts";

const EnvelopeSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

type Message =
  | NarrationExportRequest
  | z.infer<typeof OffscreenNarrationRequestSchema>
  | z.infer<typeof NarrationOwnerRequestSchema>
  | VoiceRequest
  | OffscreenVoiceRequest
  | VoiceOwnerRequest
  | AgentRequest
  | McpUiRequest
  | ProviderRequest
  | BackgroundRequest
  | z.infer<typeof OffscreenRequestSchema>
  | z.infer<typeof DisplayRequestSchema>;

/** Sends one extension message and parses the answer. Failures carry a fixed error code only. */
export async function request<T extends z.ZodType>(
  message: Message,
  schema: T,
): Promise<z.output<T>> {
  const raw: unknown = await chrome.runtime.sendMessage(message);
  const envelope = EnvelopeSchema.parse(raw);
  if (!envelope.ok) throw new Error(envelope.error);
  return schema.parse(envelope.data);
}
