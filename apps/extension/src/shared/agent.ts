import { z } from "zod";
import {
  ChoicesSchema,
  ClickActionSchema,
  ConsequentialStepsSchema,
  DECLINE_NOTE_MAX,
  HandoffBlockerSchema,
  OriginSchema,
  PLAN_CAPTION_MAX,
  PLAN_MESSAGE_MAX,
  PLAN_STEP_TEXT_MAX,
  PLAN_STEPS_MAX,
  PlanCursorSchema,
  PlanSchema,
  RunDraftSchema,
  SetupStepsSchema,
} from "@enarro/shared";
import { VideoTemplateIdSchema } from "@enarro/shared/templates";
import {
  EFFORT_LEVELS,
  editableAddress,
  needsKey,
  presetBaseUrl,
  PROVIDER_IDS,
  SIGN_IN_PROVIDER_IDS,
  validEndpoint,
  type ProviderId,
} from "./providers.ts";
import { JournalEntrySchema, PressIssueSchema, VideoClockSchema } from "./protocol.ts";

export const ProviderSchema = z.enum(PROVIDER_IDS);
export const EffortSchema = z.enum(EFFORT_LEVELS);
export type Effort = z.infer<typeof EffortSchema>;
/** The provider's own name for a model, from its live list. Absent when the list gives none. */
const ModelNameSchema = z.string().trim().min(1).max(160);
export const KeyConnectionSchema = z
  .object({
    provider: ProviderSchema.exclude(SIGN_IN_PROVIDER_IDS),
    model: z.string().trim().min(1).max(160),
    modelName: ModelNameSchema.optional(),
    apiKey: z.string().trim().max(4096),
    // Only local servers and custom endpoints carry their own address.
    baseUrl: z.string().trim().max(2000).optional(),
    effort: EffortSchema.optional(),
  })
  .strict()
  .superRefine((connection, context) => {
    if (needsKey(connection.provider) && !connection.apiKey)
      context.addIssue({ code: "custom", path: ["apiKey"], message: "key-required" });
    if (connection.baseUrl !== undefined) {
      if (!editableAddress(connection.provider) || !validEndpoint(connection.baseUrl))
        context.addIssue({ code: "custom", path: ["baseUrl"], message: "invalid-endpoint" });
    } else if (connection.provider === "custom")
      context.addIssue({ code: "custom", path: ["baseUrl"], message: "endpoint-required" });
  });
export type KeyConnection = z.infer<typeof KeyConnectionSchema>;
/** What a key-provider save sends: omitting `apiKey` keeps the saved key for the same provider and address. */
export const KeyConnectionDraftSchema = z
  .object({
    provider: ProviderSchema.exclude(SIGN_IN_PROVIDER_IDS),
    model: z.string().trim().min(1).max(160),
    apiKey: z.string().trim().max(4096).optional(),
    baseUrl: z.string().trim().max(2000).optional(),
    effort: EffortSchema.optional(),
  })
  .strict()
  .superRefine((connection, context) => {
    if (connection.baseUrl !== undefined) {
      if (!editableAddress(connection.provider) || !validEndpoint(connection.baseUrl))
        context.addIssue({ code: "custom", path: ["baseUrl"], message: "invalid-endpoint" });
    } else if (connection.provider === "custom")
      context.addIssue({ code: "custom", path: ["baseUrl"], message: "endpoint-required" });
  });
export type KeyConnectionDraft = z.infer<typeof KeyConnectionDraftSchema>;
/** A plan sign-in, as the background stores it. Only these fields are ever kept. */
export const CredentialSchema = z
  .object({
    accessToken: z.string().min(1).max(20_000),
    refreshToken: z.string().min(1).max(20_000),
    expiresAt: z.number(),
    account: z.string().max(320).optional(),
    // ChatGPT names the account in a header; Antigravity names the person's Google project.
    chatgptAccountId: z.string().max(200).optional(),
    projectId: z.string().max(200).optional(),
    // GitHub Copilot gives each plan its own host; the token is refused anywhere else.
    baseUrl: z
      .url({ protocol: /^https$/ })
      .max(2000)
      .optional(),
  })
  .strict();
export type Credential = z.infer<typeof CredentialSchema>;
const SignInConnectionSchema = z
  .object({
    provider: z.enum(SIGN_IN_PROVIDER_IDS),
    model: z.string().trim().min(1).max(160),
    modelName: ModelNameSchema.optional(),
    effort: EffortSchema.optional(),
    // Null once the sign-in ended and can't be renewed: the person signs in again.
    credential: CredentialSchema.nullable(),
  })
  .strict();
export type SignInConnection = z.infer<typeof SignInConnectionSchema>;
export const ConnectionSchema = z.union([KeyConnectionSchema, SignInConnectionSchema]);
export type Connection = z.infer<typeof ConnectionSchema>;
export const ProviderSettingsSchema = z
  .object({
    provider: ProviderSchema,
    model: z.string().max(160),
    modelName: z.string().max(160).optional(),
    effort: EffortSchema.optional(),
    baseUrl: z.string().max(2000).optional(),
    hasKey: z.boolean(),
    remembered: z.boolean(),
    // Sign-ins only. The tokens themselves never leave the background.
    signedIn: z.boolean().optional(),
    account: z.string().max(320).optional(),
  })
  .strict();
export type ProviderSettings = z.infer<typeof ProviderSettingsSchema>;
/** Every saved AI, one per provider, and the one new recordings use. */
export const AiSettingsSchema = z
  .object({
    active: ProviderSchema.nullable(),
    ownRunId: z.uuid().optional(),
    saved: z.array(ProviderSettingsSchema).max(PROVIDER_IDS.length),
  })
  .strict();
export type AiSettings = z.infer<typeof AiSettingsSchema>;

interface Endpoint {
  provider: ProviderId;
  baseUrl?: string;
}

function connectionBaseUrl(connection: Endpoint): string {
  const url = connection.baseUrl ?? presetBaseUrl(connection.provider);
  if (!url) throw new Error("agent-provider-required");
  return url;
}

/** The one origin that receives the key or token and the model requests. */
export function connectionOrigin(connection: Endpoint): string {
  return new URL(connectionBaseUrl(connection)).origin;
}

/** The values a connection holds that must never reach a model, a chat entry or a log. */
export function connectionSecrets(connection: Connection): string[] {
  if (!("credential" in connection)) return [connection.apiKey].filter(Boolean);
  return connection.credential
    ? [connection.credential.accessToken, connection.credential.refreshToken]
    : [];
}

/** The most passwords Start sends: one per site of the plan. Saved ones fill the other sites. */
export const MAX_RUN_PASSWORDS = 4;
/** The newest setup actions a run keeps for the chat. A sign-in takes a handful. */
export const MAX_SETUP_LOG = 40;
/**
 * A password the person typed for one site of the plan. Only the local fill on a page of that
 * site reads it; no model, chat entry, log or AI app ever sees it.
 */
export const PasswordSchema = z.string().min(1).max(2000);
/** The account a password signs in to: a username or an email. Empty when nobody said. */
const UsernameSchema = z.string().trim().max(320);
/** A saved login. Logins saved before accounts existed are named by their site. */
const LoginIdSchema = z.string().min(1).max(2000);
const RunPasswordSchema = z
  .object({ origin: OriginSchema, username: UsernameSchema.optional(), password: PasswordSchema })
  .strict();
export const RunPasswordsSchema = z
  .array(RunPasswordSchema)
  .max(MAX_RUN_PASSWORDS)
  .refine((list) => new Set(list.map(({ origin }) => origin)).size === list.length, {
    message: "One password per site.",
  });
export type RunPassword = z.infer<typeof RunPasswordSchema>;

/** The most saved logins, across every site. */
export const MAX_SAVED_PASSWORDS = 50;
/**
 * A saved login as a page sees it: the site and the account, never the password. remembered: kept
 * on this device, not only for the browser session.
 */
const SavedLoginSchema = z
  .object({
    id: LoginIdSchema,
    origin: z.string(),
    username: z.string(),
    remembered: z.boolean(),
  })
  .strict();
export const SavedLoginsSchema = z.array(SavedLoginSchema);
export type SavedLogin = z.infer<typeof SavedLoginSchema>;

/** What the plan says, where it would name the account to sign in to. */
export function planWords(run: Pick<AgentRun, "draft" | "setup" | "plan">): string {
  return [run.draft.goal, ...run.setup, ...run.plan].join("\n");
}

/**
 * The login a run uses on one site, out of the ones saved for it in the order they were saved:
 * the one whose account the plan names, else the newest. The plan card shows which, before Start.
 */
export function chooseLogin<T extends Pick<SavedLogin, "username">>(
  logins: readonly T[],
  said: string,
): T | undefined {
  const text = said.toLowerCase();
  const name = (login: T) => login.username.trim().toLowerCase().replace(/^@/, "");
  const named = logins.filter((login) => name(login).length >= 3 && text.includes(name(login)));
  // "ana.silva" also contains "ana": the longer name is the one the plan wrote.
  const longest = named.filter(
    (login) => !named.some((other) => other !== login && name(other).includes(name(login))),
  );
  return longest.length === 1 ? longest[0] : logins.at(-1);
}

const PendingActionSchema = z
  .object({
    id: z.uuid(),
    action: ClickActionSchema,
    control: z.string().max(240),
    url: z.string().max(2000),
  })
  .strict();

/** What the planning conversation shows. Model history itself stays in the runtime. */
const ChatEntrySchema = z.discriminatedUnion("role", [
  z
    .object({
      role: z.literal("user"),
      text: z.string().max(PLAN_MESSAGE_MAX),
      // A reply whose planning turn failed before the agent read it. The next reply replaces it.
      unsent: z.literal(true).optional(),
      replaceGoal: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      role: z.literal("agent"),
      text: z.string().max(2000),
      // Answers the person can tap instead of typing, offered with a question.
      choices: ChoicesSchema.optional(),
    })
    .strict(),
  z
    .object({
      role: z.literal("plan"),
      title: PlanSchema.shape.title,
      // What the agent does before the recording starts. Absent when the plan has none.
      setup: SetupStepsSchema.min(1).optional(),
      steps: PlanSchema.shape.steps,
    })
    .strict(),
]);
export type ChatEntry = z.infer<typeof ChatEntrySchema>;

/** What a recording agent is doing right now. Finished steps are in the recording's journal. */
const ActivitySchema = z
  .object({
    // model: reading the page and choosing the next step.
    kind: z.enum(["model", "click", "fill", "credential", "navigate", "scroll", "switch"]),
    label: z.string().max(160),
    url: z.string().max(2000),
    since: z.number().nonnegative(),
  })
  .strict();
export type RunActivity = z.infer<typeof ActivitySchema>;

/**
 * Why the executor gave the person control, when the agent did not ask: a tab the run opened
 * that the agent cannot use, or a sign-in that needs a password the run was never given. site:
 * that tab's or that sign-in's host, when it has one. A field only an older build wrote is left
 * out, so its saved runs still open.
 */
const RunNoticeSchema = z.object({
  kind: z.enum([
    "other-tab",
    "tab-read",
    "tab-recording",
    "password",
    "browser-dialog",
    "browser-input-blocked",
    "manual-step",
    "action-cycle",
    "agent-help",
  ]),
  blocker: HandoffBlockerSchema.optional(),
  pressIssue: PressIssueSchema.optional(),
  confirmOnly: z.literal(true).optional(),
  controlAttempts: z.number().int().min(1).max(4).optional(),
  controlIssue: z
    .enum(["stale", "covered", "target-blocked", "target-moved", "tab-unavailable"])
    .optional(),
  site: z.string().max(253).optional(),
  reason: z.enum(["loading", "snapshot", "attach", "permission", "off-plan"]).optional(),
  tabId: z.number().int().nonnegative().optional(),
  terminal: z.literal(true).optional(),
});
export type RunNotice = z.infer<typeof RunNoticeSchema>;

/** The longest technical detail a failed run keeps: the bound of an MCP status message. */
export const ERROR_DETAIL_MAX = 1000;

export const CHAT_DISMISSED_KEY = "enarro-chat-dismissed";

/** The model's limit, separate from where the run stopped and the provider's raw words. */
export const ModelLimitSchema = z
  .object({
    code: z.enum(["model-rate-limited", "model-quota"]),
    provider: ProviderSchema.optional(),
    resetAtMs: z.number().int().positive().max(8_640_000_000_000_000).optional(),
  })
  .strict();
export type ModelLimit = z.infer<typeof ModelLimitSchema>;

// The two parts each number their steps from 1. A number alone is ambiguous.
const StepSetSchema = z
  .object({
    setup: z.array(PlanCursorSchema).max(PLAN_STEPS_MAX),
    plan: z.array(PlanCursorSchema).max(PLAN_STEPS_MAX),
  })
  .strict();
export type StepSet = z.infer<typeof StepSetSchema>;

/** A saved run may hold fields an older Enarro wrote. They are left out, so its video still opens. */
export const RunSchema = z.object({
  id: z.uuid(),
  conversationId: z.uuid().optional(),
  recordingId: z.uuid().nullable(),
  tabId: z.number().int().nonnegative(),
  // The tab a question or handoff concerns. tabId stays the recording's original tab.
  controlTabId: z.number().int().nonnegative().optional(),
  draft: RunDraftSchema,
  savedInstructions: z.string().max(12_000).optional(),
  includeSavedInstructions: z.boolean().optional(),
  mcpRequestId: z.uuid().optional(),
  // What an AI app asked to record. The start panel begins on it; the person can still switch.
  capture: z.enum(["tab", "display"]).optional(),
  // The kind of video the person picked. Its rules guide the plan. One this build no longer has is
  // left out, so the saved run still opens.
  template: VideoTemplateIdSchema.optional().catch(undefined),
  // The site an AI app asked the run to start on. Enarro opens it again if the plan's tab left.
  site: OriginSchema.optional(),
  title: PlanSchema.shape.title.optional(),
  // Empty until a plan arrives, then as long as the plan schema allows.
  plan: z.array(z.string().max(PLAN_STEP_TEXT_MAX)).max(PLAN_STEPS_MAX),
  // The plan's setup steps: what the agent does before the recording starts, off camera.
  setup: z.array(z.string().max(PLAN_STEP_TEXT_MAX)).max(PLAN_STEPS_MAX).default([]),
  // The video's captions, one per plan step, or none. An empty one leaves its step uncaptioned.
  captions: z.array(z.string().max(PLAN_CAPTION_MAX)).max(PLAN_STEPS_MAX).default([]),
  // Only while the setup steps run, before anything records. planStep then counts setup steps.
  preparing: z.literal(true).optional(),
  // What the agent did in the setup steps, for the person's view of the run only. It stays out
  // of the recording's journal, whose times are video times for captions and the guide.
  setupLog: z.array(JournalEntrySchema).max(MAX_SETUP_LOG).optional(),
  // The plan steps that act as the person with consequences, shown on the plan before Start.
  consequentialSteps: ConsequentialStepsSchema.default([]),
  // What else the plan opens: another tab or a popup window. Decides what to record.
  opens: PlanSchema.shape.opens,
  // The approved plan step the agent says it works on now (a setup step while preparing). It
  // can move back.
  planStep: PlanCursorSchema.optional(),
  manualSteps: StepSetSchema.optional(),
  // An edit changed or removed a step the person had reserved.
  checkAssignments: z.literal(true).optional(),
  // Explicit reports only. The cursor can go backwards or skip a step entirely.
  completedSteps: StepSetSchema.optional(),
  // Only while recording, and only read while the status is running.
  activity: ActivitySchema.optional(),
  chat: z.array(ChatEntrySchema).max(60).default([]),
  status: z.enum([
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
  ]),
  source: z.enum(["tab", "display"]).nullable(),
  startedAt: z.number().nonnegative(),
  // The wall clock starts at Start, not at the first planning message.
  deadlineAt: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  expiredBudget: z.enum(["total", "work"]).optional(),
  updatedAt: z.number().nonnegative(),
  turns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  usageUnknown: z.boolean(),
  pending: PendingActionSchema.nullable(),
  message: z.string().max(2000),
  // Why the agent or the executor needed help. Absent on a voluntary takeover.
  notice: RunNoticeSchema.optional(),
  videoClock: VideoClockSchema.optional(),
  handoffId: z.uuid().optional(),
  // Enarro typed a password into a page while the video recorded, so the video may show it. An
  // AI app that asked for it gets it only with the person's yes. Setup steps record nothing.
  passwordRecorded: z.literal(true).optional(),
  error: z.string().nullable(),
  modelLimit: ModelLimitSchema.optional(),
  failedProvider: ProviderSchema.optional(),
  setupCause: z
    .enum([
      "agent-setup-missing",
      "agent-setup-unreadable",
      "model-unavailable",
      "model-timeout",
      "model-auth",
      "model-invalid-response",
      "model-unknown-tab",
      "model-bad-arguments",
      "model-empty",
      "model-blocked",
      "model-output-limit",
      "model-context-limit",
      "agent-no-progress",
      "agent-turn-limit",
      "agent-token-limit",
      "agent-usage-unknown",
      "agent-secret-blocked",
      "browser-control",
      "browser-stale",
      "browser-covered",
      "browser-target-blocked",
      "browser-target-moved",
      "browser-click-unknown",
      "browser-field-unknown",
      "browser-tab-unavailable",
      "browser-tab-limit",
      "browser-read-changed",
      "browser-scroll",
      "browser-origin",
      "browser-permission",
      "browser-credential",
      "browser-used",
      "browser-timeout",
      "browser-page",
      "browser-input",
      "browser-attach",
      "browser-busy",
      "browser-owner",
      "browser-journal",
      "browser-browser",
    ])
    .optional()
    .catch(undefined),
  // What exactly went wrong, for a bug report: the rule a plan broke, or the provider's status
  // and words. Scrubbed of secrets. Shown behind Details, never sent to a model.
  errorDetail: z.string().max(ERROR_DETAIL_MAX).nullable().default(null),
});
export type AgentRun = z.infer<typeof RunSchema>;

export const AgentRequestSchema = z.discriminatedUnion("type", [
  z.object({ target: z.literal("agent"), type: z.literal("status") }).strict(),
  z.object({ target: z.literal("agent"), type: z.literal("settings") }).strict(),
  // Live models for a key provider. Without a key, the one saved for that provider and address.
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("models"),
      provider: ProviderSchema.exclude(SIGN_IN_PROVIDER_IDS),
      apiKey: z.string().trim().max(4096).optional(),
      baseUrl: z.string().trim().max(2000).optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("save-connection"),
      connection: KeyConnectionDraftSchema,
      remember: z.boolean(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("forget-connection"),
      provider: ProviderSchema,
    })
    .strict(),
  // A provider change during a run must name the run whose context will go to it.
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("switch-connection"),
      runId: z.uuid().optional(),
      provider: ProviderSchema,
    })
    .strict(),
  // A key provider's model. A plan sign-in's model goes through `provider`, which checks the list.
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("choose-model"),
      provider: ProviderSchema.exclude(SIGN_IN_PROVIDER_IDS),
      model: z.string().trim().min(1).max(160),
      // The list's name for it. A model typed by hand has none.
      modelName: ModelNameSchema.optional(),
    })
    .strict(),
  // Null puts the provider's own default back.
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("choose-effort"),
      provider: ProviderSchema,
      effort: EffortSchema.nullable(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("plan"),
      draft: RunDraftSchema,
      template: VideoTemplateIdSchema.optional(),
      mcpRequestId: z.uuid().optional(),
      includeSavedInstructions: z.boolean().optional(),
      /** The run whose approved plan comes back unchanged, with no model call on your own AI. */
      retry: z.uuid().optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("assign-step"),
      id: z.uuid(),
      reviewedAt: z.number().nonnegative(),
      part: z.enum(["setup", "plan"]),
      step: PlanCursorSchema,
      manual: z.boolean(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("reply"),
      reviewedAt: z.number().nonnegative().optional(),
      replaceGoal: z.literal(true).optional(),
      id: z.uuid(),
      message: z.string().trim().min(1).max(PLAN_MESSAGE_MAX),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("start"),
      id: z.uuid(),
      source: z.enum(["tab", "display"]),
      // The passwords the person added, one per site of the plan.
      passwords: RunPasswordsSchema.optional(),
      // The saved login the person picked for a site with several.
      logins: z.array(LoginIdSchema).max(MAX_RUN_PASSWORDS).optional(),
      followSiteTabs: z.literal(true).optional(),
      unattended: z.literal(true).optional(),
      reviewedAt: z.number().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("approve-action"),
      id: z.uuid(),
      actionId: z.uuid(),
    })
    .strict(),
  // The person skips the action; the agent reads the note, if any, and picks again.
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("decline-action"),
      id: z.uuid(),
      actionId: z.uuid(),
      note: z.string().trim().max(DECLINE_NOTE_MAX).optional(),
    })
    .strict(),
  // The saved logins. Never a password itself.
  z.object({ target: z.literal("agent"), type: z.literal("passwords") }).strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("save-password"),
      origin: OriginSchema,
      // The same site and account replace the login saved for them.
      username: UsernameSchema.default(""),
      password: PasswordSchema,
      remember: z.boolean(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("forget-password"),
      id: LoginIdSchema,
    })
    .strict(),
  z.object({ target: z.literal("agent"), type: z.literal("takeover"), id: z.uuid() }).strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("resume"),
      manualDone: z.literal(true).optional(),
      id: z.uuid(),
      handoffId: z.uuid().optional(),
      note: z.string().trim().min(1).max(DECLINE_NOTE_MAX).optional(),
    })
    .strict(),
  z
    .object({
      target: z.literal("agent"),
      type: z.literal("stop"),
      id: z.uuid(),
      handoffId: z.uuid().optional(),
    })
    .strict(),
]);
export type AgentRequest = z.infer<typeof AgentRequestSchema>;

export function canConfirmStep(run: AgentRun): boolean {
  return (
    run.status === "takeover" &&
    !!run.planStep &&
    run.notice?.kind === "agent-help" &&
    !run.notice.terminal &&
    run.notice.blocker !== "approval" &&
    run.notice.blocker !== "verification" &&
    run.notice.blocker !== "login-required" &&
    (run.preparing === true || run.videoClock?.paused === true)
  );
}

export function isRunActive(run: Pick<AgentRun, "status"> | null): boolean {
  return run !== null && !["complete", "stopped", "failed"].includes(run.status);
}

/** The run waits for the person's answer or Start; nothing runs in the browser or at the model. */
export function waitsForPerson(run: Pick<AgentRun, "status"> | null): boolean {
  return run?.status === "question" || run?.status === "approval";
}

/** These plans wait for a person even if the AI app can normally start on its own. */
export function planNeedsReview(
  run: Pick<
    AgentRun,
    "setup" | "consequentialSteps" | "opens" | "manualSteps" | "checkAssignments"
  >,
): boolean {
  return (
    run.setup.length > 0 ||
    run.consequentialSteps.length > 0 ||
    run.opens === "popup" ||
    Boolean(run.manualSteps?.plan.length) ||
    run.checkAssignments === true
  );
}

/** What a waiting plan records unless the person picks otherwise. */
export function startSource(run: Pick<AgentRun, "capture">): "tab" | "display" {
  return run.capture ?? "tab";
}

/** A tab capture that needs to follow the run when it opens another tab. */
export function followsRunTabs(run: Pick<AgentRun, "opens" | "mcpRequestId">): boolean {
  return Boolean(run.opens || run.mcpRequestId);
}

/** Only a reviewed, multi-site plan can ask to follow a site's sign-in tab. */
export function offersSiteTabs(run: AgentRun): boolean {
  return planNeedsReview(run) && followsRunTabs(run) && run.draft.allowedOrigins.length > 1;
}
