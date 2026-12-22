import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { MCP_DEFAULT_PORT, validMcpPort, type McpHold, type McpRequestView } from "@enarro/shared";
import type { IconName } from "@enarro/ui/icons";
import {
  appLabel,
  McpUiStateSchema,
  type RequestHold,
  type McpUiRequest,
  type McpUiState,
} from "../shared/mcp.ts";
import { request } from "../shared/request.ts";
import { openRequestWindow } from "../lib/request-window.ts";
import { originPermission } from "../modules/browser/safety.ts";
import { agentErrorKey } from "./agentError.ts";
import { formatSize } from "./format.ts";
import { Icon } from "./Icon.tsx";
import { CommandBlock, McpSetup } from "./McpSetup.tsx";
import { tooLargeToSave, type RequestEntry } from "./requestStage.ts";
import { usePermission } from "./usePermission.ts";
import { usePreferences } from "./usePreferences.ts";
import { libraryUrl, recordingFragment } from "./navigation.ts";

/** Every website, the widest access the manifest lets Enarro ask for. */
const ALL_SITES = { origins: ["https://*/*", "http://*/*"] };

/** The sites a request waits for, as people read them: "example.com, accounts.example.com". */
export function holdSites(hold: McpHold): string {
  return hold.reason === "site-access"
    ? hold.origins.map((origin) => new URL(origin).host).join(", ")
    : "";
}

/** Who sent a request: "Requested by Claude Code". */
export function requestFrom(task: McpRequestView | undefined, t: TFunction<"mcp">): string {
  const app = appLabel(task?.clientName);
  return app ? t("requestFromApp", { app }) : t("requestAnyApp");
}

/** The button that gives a request its sites: the site itself, or how many there are. */
export function allowSitesLabel(hold: McpHold, t: TFunction<"mcp">): string {
  const count = hold.reason === "site-access" ? hold.origins.length : 0;
  return t("allowSites", { count, sites: holdSites(hold) });
}

/** Why a request an AI app sent waits for the person, for its row and its chat card. */
export function holdLine(hold: RequestHold, t: TFunction<"mcp">): string {
  if (hold.reason === "site-access") return t("hold_site-access", { sites: holdSites(hold) });
  return t(`hold_${"cause" in hold ? hold.cause : hold.reason}`);
}

/** Why the export box reads as it does: Enarro typed a password on camera, the switch, or neither. */
function exportHelp(entry: RequestEntry): "exportHelpReview" | "exportHelpAuto" | "exportHelp" {
  if (entry.passwordRecorded) return "exportHelpReview";
  return entry.autonomous ? "exportHelpAuto" : "exportHelp";
}

/** Not finished yet, so it stays at the top, where the person can act on it. */
function isOpen({ status }: RequestEntry): boolean {
  return !["complete", "stopped", "failed", "unknown"].includes(status.state);
}

type RequestState = RequestEntry["status"]["state"];
const STATE_ICONS: Record<Exclude<RequestState, "running">, IconName> = {
  awaiting_user: "messageCircle",
  planning: "listChecks",
  question: "circleHelp",
  approval: "listChecks",
  starting: "clock",
  action: "hand",
  takeover: "mousePointerClick",
  complete: "film",
  stopped: "circleStop",
  failed: "circleAlert",
  unknown: "circleHelp",
};

export interface McpPanelProps {
  onUseRequest: (request: McpRequestView) => void | Promise<void>;
  /** The run doing its steps before recording, if any: its request is not recording yet. */
  preparingRunId?: string | null;
}

/** Toggle the shared local MCP bridge, copy client setup commands, and manage recording requests. */
export function McpPanel({ onUseRequest, preparingRunId = null }: McpPanelProps) {
  const { t } = useTranslation("mcp");
  const { t: appText } = useTranslation();
  const regional = usePreferences();
  const [state, setState] = useState<McpUiState | null>(null);
  const [portDraft, setPortDraft] = useState<string | null>(null);
  const [portError, setPortError] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<"loadFailed" | "actionFailed" | null>(null);
  const [allSites, readAllSites] = usePermission(ALL_SITES);
  const [asking, setAsking] = useState<string | null>(null);
  const [allSitesDenied, setAllSitesDenied] = useState(false);
  const mounted = useRef(false);
  const initialAdvancedSynced = useRef(false);
  const busyRef = useRef<string | null>(null);
  const version = useRef(0);
  const actionVersion = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++version.current;
    try {
      const next = await request({ target: "mcp", type: "status" }, McpUiStateSchema);
      if (!mounted.current || current !== version.current) return;
      setState(next);
      if (!initialAdvancedSynced.current) {
        initialAdvancedSynced.current = true;
        if (next.port !== MCP_DEFAULT_PORT) setAdvancedOpen(true);
      }
      setError((previous) => (previous === "loadFailed" ? null : previous));
    } catch {
      if (mounted.current && current === version.current) setError("loadFailed");
    }
  }, []);

  const invalidate = useCallback(() => {
    version.current++;
    actionVersion.current++;
  }, []);

  useEffect(() => {
    mounted.current = true;
    invalidate();
    const initial = setTimeout(() => {
      void refresh();
    }, 0);
    const changed = (message: unknown) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "target" in message &&
        message.target === "ui"
      )
        void refresh();
      return false;
    };
    chrome.runtime.onMessage.addListener(changed);
    return () => {
      mounted.current = false;
      invalidate();
      clearTimeout(initial);
      chrome.runtime.onMessage.removeListener(changed);
    };
  }, [invalidate, refresh]);

  async function act(
    name: string,
    message: McpUiRequest,
    after?: () => void | Promise<void>,
  ): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = name;
    setBusy(name);
    setError(null);
    const current = ++actionVersion.current;
    version.current++;
    try {
      const next = await request(message, McpUiStateSchema);
      if (!mounted.current || current !== actionVersion.current) return;
      setState(next);
      await after?.();
    } catch {
      if (mounted.current && current === actionVersion.current) {
        setError("actionFailed");
        // A lost answer is not permission to repeat a command.
        await refresh();
      }
    } finally {
      if (mounted.current && busyRef.current === name) {
        busyRef.current = null;
        setBusy(null);
      }
    }
  }

  const connected = state?.connection === "connected";
  const portValue = portDraft ?? String(state?.port ?? MCP_DEFAULT_PORT);
  const portChanged =
    state !== null && portDraft !== null && portDraft.trim() !== String(state.port);
  const requests = [...(state?.requests ?? [])].reverse();
  const open = requests.filter(isOpen);
  const finished = requests.filter((entry) => !isOpen(entry));
  const extensionId = chrome.runtime.id;

  function commitPort(focusOnError = false): void {
    if (!state) return;
    const raw = portValue.trim();
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !validMcpPort(parsed)) {
      setPortError(true);
      setAdvancedOpen(true);
      if (focusOnError) document.getElementById("mcp-port")?.focus();
      return;
    }
    setPortError(false);
    setPortDraft(null);
    if (parsed === state.port) return;
    void act("port", {
      target: "mcp",
      type: "set-config",
      enabled: state.enabled,
      port: parsed,
      autonomous: state.autonomous,
    });
  }

  /** Asks Chrome in the click itself. A request that waited for these sites then goes on alone. */
  function askChrome(name: string, origins: string[]): void {
    if (asking) return;
    setAsking(name);
    setAllSitesDenied(false);
    void chrome.permissions
      .request({ origins })
      .then(
        (granted) => {
          if (!granted && name === "all") setAllSitesDenied(true);
        },
        () => {
          if (name === "all") setAllSitesDenied(true);
        },
      )
      .finally(() => {
        readAllSites();
        if (mounted.current) setAsking(null);
      });
  }

  function requestRow(entry: RequestEntry, state: McpUiState): ReactNode {
    const { request: item, status } = entry;
    const active = isOpen(entry);
    const tooLarge = tooLargeToSave(entry, state);
    const canExport =
      connected &&
      entry.owned &&
      status.state === "complete" &&
      !!status.media &&
      !!status.recordingId &&
      !!state.outputDirectory &&
      !tooLarge;
    const awaiting = status.state === "awaiting_user";
    // The person can record a ready plan even after its AI app went away.
    const planned = status.state === "approval";
    const { hold } = entry;
    // The switch is pressing it: a second press from here would race it.
    const onItsOwn = awaiting && entry.autonomous && !hold;
    // A request the switch handles waits on something other than the chat.
    let waitIcon: IconName | null = null;
    let waitLabel = "";
    if (onItsOwn) {
      waitIcon = "clock";
      waitLabel = t("state_getting_ready");
    } else if (awaiting && hold?.reason === "site-access") {
      waitIcon = "globe";
      waitLabel = t("state_needs_site");
    }
    const from = requestFrom(item, t);
    return (
      <li
        key={item.requestId}
        id={`request-${item.requestId}`}
        tabIndex={-1}
        className="request-row"
      >
        <div className="stack-tight">
          {item.title && <p className="request-goal">{item.title}</p>}
          <p className={item.title ? "hint" : "request-goal"}>{from}</p>
        </div>
        <div className="request-meta">
          {status.state === "running" && status.runId !== preparingRunId ? (
            <span className="state recording">
              <span className="state-mark" />
              {t("state_running")}
            </span>
          ) : (
            <span className={`status-line ${status.state === "failed" ? "problem" : ""}`}>
              <Icon
                name={
                  waitIcon ?? (status.state === "running" ? "clock" : STATE_ICONS[status.state])
                }
                size={18}
              />
              {waitIcon
                ? waitLabel
                : status.state === "running"
                  ? t("state_preparing")
                  : t(`state_${status.state}`)}
            </span>
          )}
          {status.state === "stopped" &&
            (status.error?.code === "agent-setup-missing" ||
              status.error?.code === "agent-setup-unreadable") && (
              <p className="hint">{appText(agentErrorKey(status.error.code))}</p>
            )}
          {item.site && (
            <span className="site-chip" title={item.site}>
              <Icon name="globe" size={16} />
              <span>{new URL(item.site).host}</span>
            </span>
          )}
          {status.media && (
            <span className="muted">
              {t("videoSize", {
                size: formatSize(status.media.bytes, regional.formatLocale),
              })}
            </span>
          )}
        </div>
        <details className="disclosure request-details">
          <summary>
            <Icon name="chevronRight" size={18} />
            {t("requestDetails")}
          </summary>
          <p className="quote request-brief">{item.goal}</p>
          {item.instructions && <p className="quote">{item.instructions}</p>}
        </details>
        {!entry.owned && <p className="hint">{t(planned ? "appLeft" : "notOwned")}</p>}
        {entry.owned && awaiting && hold && (
          <p className="hint" role="status">
            {holdLine(hold, t)}
          </p>
        )}
        {((entry.owned && (awaiting || status.runId || active)) ||
          planned ||
          status.recordingId) && (
          <div className="actions">
            {entry.owned && awaiting && hold?.reason === "site-access" && (
              <button
                type="button"
                className="small"
                disabled={asking !== null}
                onClick={() => askChrome(item.requestId, hold.origins.map(originPermission))}
              >
                <Icon name="globe" size={16} />
                {asking === item.requestId ? t("allowingSites") : allowSitesLabel(hold, t)}
              </button>
            )}
            {planned && (
              <button
                type="button"
                className="small"
                onClick={() =>
                  void openRequestWindow(item.requestId).catch(() => setError("actionFailed"))
                }
              >
                <Icon name="listChecks" size={16} />
                {t("reviewRequest")}
              </button>
            )}
            {entry.owned && ((awaiting && !onItsOwn) || status.runId) && (
              <button
                className={awaiting && hold?.reason !== "site-access" ? "small" : "secondary small"}
                disabled={busy !== null || (awaiting && !connected)}
                onClick={() => {
                  void act(
                    `open-${item.requestId}`,
                    awaiting
                      ? {
                          target: "mcp",
                          type: "use-request",
                          requestId: item.requestId,
                        }
                      : { target: "mcp", type: "status" },
                    () => onUseRequest(item),
                  );
                }}
              >
                <Icon name="messageCircle" size={16} />
                {busy === `open-${item.requestId}` ? t("openingChat") : t("openChat")}
              </button>
            )}
            {entry.owned && active && (
              <button
                className="quiet small"
                disabled={busy !== null || !connected}
                onClick={() => {
                  void act(`cancel-${item.requestId}`, {
                    target: "mcp",
                    type: "cancel-request",
                    requestId: item.requestId,
                  });
                }}
              >
                {busy === `cancel-${item.requestId}`
                  ? t("stopping")
                  : t(status.runId ? "stopRequest" : "cancelRequest")}
              </button>
            )}
            {status.recordingId && (
              <a
                className="button quiet small"
                href={libraryUrl(recordingFragment({ id: status.recordingId, title: item.goal }))}
              >
                <Icon name="play" size={16} />
                {t("openRecording")}
              </a>
            )}
          </div>
        )}
        {tooLarge && (
          <p role="alert" className="feedback error">
            {t("videoTooLarge", {
              limit: formatSize(state.maxRecordingBytes ?? 0, regional.formatLocale),
            })}
          </p>
        )}
        {canExport && (
          <div className="export-consent">
            <label className="check">
              <input
                type="checkbox"
                checked={status.exportAllowed}
                disabled={busy !== null || entry.exportState === "saved"}
                aria-describedby={`export-help-${item.requestId}`}
                onChange={(event) => {
                  if (!status.recordingId || !state.outputDirectory) return;
                  void act(`export-${item.requestId}`, {
                    target: "mcp",
                    type: "allow-export",
                    requestId: item.requestId,
                    recordingId: status.recordingId,
                    allowed: event.target.checked,
                    outputDirectory: state.outputDirectory,
                  });
                }}
              />
              <span>
                {t("allowExport")}
                <span className="hint block" id={`export-help-${item.requestId}`}>
                  {busy === `export-${item.requestId}`
                    ? t("savingPermission")
                    : t(exportHelp(entry))}
                </span>
              </span>
            </label>
            <p className="hint">{t("exportDestination")}</p>
            <code>{state.outputDirectory}</code>
          </div>
        )}
        {entry.exportState === "sending" && (
          <div className="stack-tight" role="status">
            <p className="hint">
              {t("exportProgress", {
                sent: formatSize(entry.sentBytes, regional.formatLocale),
                total: formatSize(status.media?.bytes ?? 0, regional.formatLocale),
              })}
            </p>
            <progress
              value={entry.sentBytes}
              max={status.media?.bytes ?? 1}
              aria-label={t("exportProgressLabel")}
            />
          </div>
        )}
        {entry.exportState === "saved" && (
          <p className="status-line ok" role="status">
            <Icon name="folderOpen" size={18} />
            {t("exportSaved")}
          </p>
        )}
        {entry.exportState === "failed" && (
          <p role="alert" className="feedback error">
            {t("exportFailed")}
          </p>
        )}
      </li>
    );
  }

  return (
    <section className="settings-section mcp-panel" id="settings/mcp" aria-labelledby="mcp-heading">
      <h2 id="mcp-heading" tabIndex={-1}>
        {t("heading")}
      </h2>
      <p className="hint">{t("intro")}</p>
      {!state && !error && (
        <p role="status" className="hint">
          {t("loading")}
        </p>
      )}

      {state && (
        <div className="mcp-toggle-row">
          <div className="stack-tight">
            <label className="mcp-toggle-label" htmlFor="mcp-enabled">
              {t("enable")}
            </label>
            <p className="hint" id="mcp-enabled-help">
              {t("enableHint")}
            </p>
          </div>
          <label className="switch">
            <input
              id="mcp-enabled"
              type="checkbox"
              role="switch"
              checked={state.enabled}
              disabled={busy !== null}
              aria-describedby="mcp-enabled-help"
              onChange={(event) => {
                void act("toggle", {
                  target: "mcp",
                  type: "set-config",
                  enabled: event.target.checked,
                  port: state.port,
                  autonomous: state.autonomous,
                });
              }}
            />
            <span className="switch-track" aria-hidden="true" />
          </label>
        </div>
      )}

      {state?.enabled && (
        <div className="stack-tight">
          <div className="mcp-toggle-row">
            <div className="stack-tight">
              <label className="mcp-toggle-label" htmlFor="mcp-autonomous">
                {t("autonomous")}
              </label>
              <p className="hint" id="mcp-autonomous-help">
                {t("autonomousHint")}
              </p>
            </div>
            <label className="switch">
              <input
                id="mcp-autonomous"
                type="checkbox"
                role="switch"
                checked={state.autonomous}
                disabled={busy !== null}
                aria-describedby="mcp-autonomous-help"
                onChange={(event) => {
                  void act("autonomous", {
                    target: "mcp",
                    type: "set-config",
                    enabled: state.enabled,
                    port: state.port,
                    autonomous: event.target.checked,
                  });
                }}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>
          </div>
          {state.autonomous && allSites === false && (
            <div className="stack-tight">
              <p className="hint">{t("allSitesWhy")}</p>
              <div className="actions">
                <button
                  type="button"
                  className="secondary small"
                  disabled={asking !== null}
                  onClick={() => askChrome("all", ALL_SITES.origins)}
                >
                  <Icon name="globe" size={16} />
                  {asking === "all" ? t("allSitesAsking") : t("allSites")}
                </button>
              </div>
              {allSitesDenied && (
                <p role="status" className="hint">
                  {t("allSitesDenied")}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {state?.enabled && (
        <div className="stack mcp-enabled-body">
          <p
            role="status"
            data-connection={state.connection}
            className={`status-line mcp-status ${connected ? "ok" : state.connection === "error" ? "problem" : "waiting"}`}
          >
            <Icon
              name={
                state.connection === "connecting"
                  ? "refreshCw"
                  : state.connection === "error"
                    ? "circleAlert"
                    : connected
                      ? "circleCheck"
                      : "plug"
              }
              size={18}
            />
            {state.connection === "connected"
              ? t("statusConnected")
              : state.connection === "connecting"
                ? t("statusConnecting")
                : t("statusWaiting")}
          </p>

          {requests.some((entry) => entry.exportState === "sending") && (
            <p className="hint">{t("disableHelp")}</p>
          )}

          {state.error && (
            <p role="alert" className="feedback error">
              {t(`error_${state.error}`)}
            </p>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="feedback error">
          <p>{t(error)}</p>
          {error === "loadFailed" && (
            <div className="actions">
              <button
                className="secondary small"
                disabled={busy !== null}
                onClick={() => {
                  void refresh();
                }}
              >
                {t("retry")}
              </button>
            </div>
          )}
        </div>
      )}

      {state && open.length > 0 && (
        <div className="section-part stack">
          <h3>{t("requestsHeading")}</h3>
          <ol className="request-list">{open.map((entry) => requestRow(entry, state))}</ol>
        </div>
      )}

      {state?.enabled && (
        <McpSetup advancedOpen={advancedOpen} onAdvanced={setAdvancedOpen}>
          <form
            className="field"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              commitPort(true);
            }}
          >
            <label htmlFor="mcp-port">{t("port")}</label>
            <div className="mcp-port-row">
              <input
                id="mcp-port"
                name="enarro-mcp-port"
                type="text"
                inputMode="numeric"
                maxLength={5}
                value={portValue}
                placeholder={String(MCP_DEFAULT_PORT)}
                autoComplete="off"
                spellCheck={false}
                disabled={busy !== null}
                aria-invalid={portError}
                aria-describedby="mcp-port-help"
                onChange={(event) => {
                  setPortDraft(event.target.value);
                  if (portError) setPortError(false);
                }}
                onBlur={() => commitPort(false)}
              />
              {portChanged && (
                <button type="submit" className="secondary small" disabled={busy !== null}>
                  {busy === "port" ? t("savingPort") : t("savePort")}
                </button>
              )}
            </div>
            {portError ? (
              <p id="mcp-port-help" className="field-error" role="alert">
                <Icon name="circleAlert" size={16} />
                {t("portInvalid")}
              </p>
            ) : (
              <p id="mcp-port-help" className="hint">
                {t("portHelp")}
              </p>
            )}
          </form>

          <div className="field">
            <span className="field-label">{t("extensionId")}</span>
            <p className="hint">{t("extensionIdHelp")}</p>
            <CommandBlock text={extensionId} label={t("extensionId")} />
          </div>
        </McpSetup>
      )}

      {connected && requests.length === 0 && <p className="hint">{t("emptyConnected")}</p>}
      {state && finished.length > 0 && (
        <div className="section-part stack">
          <h3>{t("finishedHeading")}</h3>
          <ol className="request-list">{finished.map((entry) => requestRow(entry, state))}</ol>
        </div>
      )}
    </section>
  );
}
