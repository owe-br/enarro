import i18next from "i18next";
import type { McpHold } from "@enarro/shared";
import type { PlanningIssue } from "../../shared/mcp.ts";
import type { RunNotice } from "../../shared/agent.ts";
import { getPreferences, initializePreferences } from "../../lib/preferences.ts";
import en from "../../i18n/mcp/en.json";
import ptBR from "../../i18n/mcp/pt-BR.json";
import es from "../../i18n/mcp/es.json";

/** What the person decides in the request's own window. */
export type McpDecision =
  | { kind: "site"; sites: readonly string[] }
  | { kind: "decide"; reason: "approval" | "start" | "review" };

// The OS may show this on a locked screen. Keep the plan, messages and page text in Enarro.
type McpNotice =
  | McpDecision
  | { kind: "started" }
  | { kind: "hidden" }
  | { kind: "screen"; screen: boolean; site?: string }
  | {
      kind: "needs";
      reason: "question" | PlanningIssue | Exclude<McpHold["reason"], "site-access">;
    }
  | {
      kind: "step" | "prompt";
      reason: "action" | "handoff" | RunNotice["kind"];
      preparing: boolean;
      paused?: boolean;
      current?: number;
      total: number;
      site?: string;
    };
const kinds = ["started", "site", "decide", "screen", "needs", "step", "prompt", "hidden"] as const;
const i18n = i18next.createInstance();
let setup: Promise<unknown> | undefined;

async function translator() {
  await initializePreferences().catch(() => undefined);
  const language = getPreferences().language;
  setup ??= i18n.init({
    lng: language,
    fallbackLng: "en",
    ns: ["mcp"],
    defaultNS: "mcp",
    resources: { en: { mcp: en }, "pt-BR": { mcp: ptBR }, es: { mcp: es } },
    interpolation: { escapeValue: false },
  });
  await setup;
  if (i18n.language !== language) await i18n.changeLanguage(language);
  return i18n.t;
}

function text(t: typeof i18n.t, notice: McpNotice): [string, string] {
  switch (notice.kind) {
    case "started":
      return [t("mcp:noticeStartedTitle"), t("mcp:noticeStartedBody")];
    case "hidden":
      return [t("mcp:noticeHiddenTitle"), t("mcp:noticeHiddenBody")];
    case "site": {
      const site = notice.sites.map((origin) => new URL(origin).host).join(", ");
      return [t("mcp:noticeSiteTitle", { site }), t("mcp:noticeSiteBody")];
    }
    case "screen": {
      const { screen, site } = notice;
      return [
        t(screen ? "mcp:pickScreenHeading" : "mcp:pickWindowHeading"),
        site
          ? t(screen ? "mcp:pickScreen" : "mcp:pickWindow", { site })
          : t(screen ? "mcp:pickScreenAny" : "mcp:pickWindowAny"),
      ];
    }
    case "decide":
      switch (notice.reason) {
        case "approval":
          return [t("mcp:noticeApprovalTitle"), t("mcp:noticeApprovalBody")];
        case "review":
          return [t("mcp:reviewVideo"), t("mcp:noticeReviewBody")];
        case "start":
          return [t("mcp:noticeStartTitle"), t("mcp:noticeStartBody")];
      }
      break;
    case "needs":
      return notice.reason === "question"
        ? [t("mcp:state_question"), t("mcp:noticeQuestionBody")]
        : [t("mcp:noticeStartTitle"), t(`mcp:hold_${notice.reason}`)];
    case "prompt":
    case "step": {
      const { preparing, current, total, paused } = notice;
      const title =
        current && current <= total
          ? t(
              preparing
                ? "mcp:noticeSetupStep"
                : paused
                  ? "mcp:noticePausedStep"
                  : "mcp:noticeRecordingStep",
              { current, total },
            )
          : t(preparing ? "mcp:noticeSetup" : paused ? "mcp:noticePaused" : "mcp:noticeRecording");
      switch (notice.reason) {
        case "action":
          return [title, t("mcp:noticeActionBody")];
        case "manual-step":
          return [title, t("mcp:noticeManualBody")];
        case "action-cycle":
          return [title, t("mcp:noticeCycleBody")];
        case "tab-read":
          return [title, t("mcp:noticeTabReadBody")];
        case "other-tab":
        case "tab-recording":
          return [title, t("mcp:noticeTabBody")];
        case "password": {
          const { site } = notice;
          return [
            title,
            site && URL.parse(`https://${site}`)?.host === site
              ? t("mcp:noticePasswordBody", { site })
              : t("mcp:noticeHandoffBody"),
          ];
        }
        case "browser-dialog":
          return [title, t("mcp:noticeBrowserDialogBody")];
        case "browser-input-blocked":
          return [title, t("mcp:noticeBrowserInputBlockedBody")];
        case "agent-help":
        case "handoff":
          return [title, t("mcp:noticeHandoffBody")];
      }
    }
  }
}

// Chrome can finish a create after a later clear. Serialize the writes and skip requests that
// changed while preferences or the previous write were pending. Dismissing one isn't a new reason.
const wanted = new Map<string, McpNotice>();
let writes = Promise.resolve();
function update(requestId: string, notice?: McpNotice): Promise<void> {
  if (notice) {
    if (JSON.stringify(wanted.get(requestId)) === JSON.stringify(notice)) return writes;
    wanted.set(requestId, notice);
  } else wanted.delete(requestId);
  writes = writes
    .then(async () => {
      if (wanted.get(requestId) !== notice) return;
      await Promise.all(
        kinds.map((kind) =>
          chrome.notifications.clear(`enarro-mcp:${kind}:${requestId}`).catch(() => false),
        ),
      );
      if (!notice) return;
      const [title, message] = text(await translator(), notice);
      if (wanted.get(requestId) !== notice) return;
      await chrome.notifications.create(`enarro-mcp:${notice.kind}:${requestId}`, {
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/128.png"),
        title,
        message,
      });
    })
    .catch(() => undefined);
  return writes;
}

export function showMcpNotice(requestId: string, notice: McpNotice): Promise<void> {
  return update(requestId, notice);
}

export function clearMcpNotices(requestId: string, keep?: "screen"): Promise<void> {
  if (keep && wanted.get(requestId)?.kind === keep) return writes;
  return update(requestId);
}

/** Any run, not only an AI app's: its tab is hidden, so the video waits for it (keyed by run). */
export function showHiddenNotice(runId: string, hidden: boolean): Promise<void> {
  return update(runId, hidden ? { kind: "hidden" } : undefined);
}

/** The notice the person clicked, if it is one of these. */
export function parseMcpNotice(id: string): { kind: McpNotice["kind"]; requestId: string } | null {
  const match = /^enarro-mcp:([^:]+):([0-9a-f-]{36})$/.exec(id);
  const kind = kinds.find((kind) => kind === match?.[1]);
  const requestId = match?.[2];
  return kind && requestId ? { kind, requestId } : null;
}
