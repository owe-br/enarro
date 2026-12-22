import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { StatusSchema, type Recording } from "../shared/protocol.ts";
import { RunSchema, isRunActive, type AgentRun } from "../shared/agent.ts";
import { McpUiStateSchema, type McpUiState } from "../shared/mcp.ts";
import { request } from "../shared/request.ts";
import { listRecordings } from "../modules/recording/store.ts";
import { useStartMode } from "../lib/choices.ts";
import { Brand } from "./Brand.tsx";
import { Chat } from "./Chat.tsx";
import { Icon } from "./Icon.tsx";
import { LiveBar } from "./LiveBar.tsx";
import { ManualRecord } from "./ManualRecord.tsx";
import { RecordingItem } from "./RecordingItem.tsx";
import { Recordings } from "./Recordings.tsx";
import { Settings } from "./Settings.tsx";
import { recordingFragment, recordingId, useFragment } from "./navigation.ts";
import { usePreferences } from "./usePreferences.ts";

const initialStatus: z.infer<typeof StatusSchema> = {
  target: null,
  activeRecordingId: null,
  proofRunning: false,
};

export interface Workspace {
  recordings: Recording[];
  status: z.infer<typeof StatusSchema>;
  run: AgentRun | null;
  mcp: McpUiState | null;
  loading: boolean;
  refresh: () => Promise<void>;
}

/** The panel is the chat; the full page holds recordings and settings. */
export function App({ surface = "panel" }: { surface?: "panel" | "library" }) {
  const { t } = useTranslation();
  const regional = usePreferences();
  const fragment = useFragment();
  const [startMode] = useStartMode();
  const [recordings, setRecordings] = useState<Recording[]>([]);
  const [status, setStatus] = useState(initialStatus);
  const [run, setRun] = useState<AgentRun | null>(null);
  const [mcp, setMcp] = useState<McpUiState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [newVideoPending, setNewVideoPending] = useState(false);
  const readVersion = useRef(0);
  // The newest read each part shows. Reads overlap when changes come fast, and an older one never
  // replaces a newer one. It still counts until then: waiting for the last read alone would keep a
  // slow computer on "Loading..." for as long as the changes keep coming.
  const shownVersion = useRef({ workspace: 0, mcp: 0 });
  const mounted = useRef(false);
  const activeId = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    const version = ++readVersion.current;
    // Tool requests are optional: a slow or failed read must never hold back Stop or the chat.
    void request({ target: "mcp", type: "status" }, McpUiStateSchema).then(
      (next) => {
        if (!mounted.current || version < shownVersion.current.mcp) return;
        shownVersion.current.mcp = version;
        setMcp(next);
      },
      () => undefined,
    );
    const [rows, current, nextRun] = await Promise.allSettled([
      listRecordings(),
      request({ target: "background", type: "status" }, StatusSchema),
      request({ target: "agent", type: "status" }, RunSchema.nullable()),
    ]);
    if (!mounted.current || version < shownVersion.current.workspace) return;
    shownVersion.current.workspace = version;
    if (rows.status === "fulfilled") setRecordings(rows.value);
    if (current.status === "fulfilled") setStatus(current.value);
    if (nextRun.status === "fulfilled") setRun(nextRun.value);
    setLoadFailed([rows, current, nextRun].some((result) => result.status === "rejected"));
    setLoading(false);
    setRetrying(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const initial = setTimeout(() => void refresh(), 0);
    const changed = (message: unknown) => {
      if (z.object({ target: z.literal("ui") }).safeParse(message).success) void refresh();
      return false;
    };
    chrome.runtime.onMessage.addListener(changed);
    // An open panel keeps the extension's worker awake while someone types a reply. A worker
    // restart closes the port, so the next ping opens a new one instead of using the dead one.
    let port: chrome.runtime.Port | null = null;
    const ping = () => {
      if (port) {
        port.postMessage("ping");
        return;
      }
      const opened = chrome.runtime.connect({ name: "panel" });
      opened.onDisconnect.addListener(() => {
        if (port === opened) port = null;
      });
      port = opened;
    };
    if (surface === "panel") ping();
    const pinger = surface === "panel" ? setInterval(ping, 20_000) : undefined;
    return () => {
      mounted.current = false;
      clearTimeout(initial);
      clearInterval(pinger);
      port?.disconnect();
      chrome.runtime.onMessage.removeListener(changed);
    };
  }, [refresh, surface]);

  const active = recordings.find((row) => row.status === "recording");
  const runRecording = recordings.find((row) => row.id === run?.recordingId);
  const runActive = isRunActive(run);
  const toolWaiting = !!mcp?.requests.some(
    (entry) => entry.owned && entry.selected && entry.status.state === "awaiting_user",
  );
  // A run owns the capture from Start on. While it plans or waits, a running video is manual.
  const runRecords =
    run !== null && ["starting", "running", "action", "takeover"].includes(run.status);
  const runOwnsCapture =
    runRecords || (runRecording?.status === "recording" && run?.recordingId === active?.id);

  // When a manual recording finishes, open its result in the panel. One a run took over ends
  // in that run's chat instead.
  useEffect(() => {
    if (surface !== "panel" || loading) return;
    if (active) activeId.current = runOwnsCapture ? null : active.id;
    else if (activeId.current) {
      const row = recordings.find((item) => item.id === activeId.current);
      activeId.current = null;
      if (row) location.hash = recordingFragment(row);
    }
  }, [active, loading, recordings, runOwnsCapture, surface]);

  // A run that is recording always shows its chat. A run in progress also keeps its chat at
  // home, so a manual home never replaces the thread when that run ends.
  useEffect(() => {
    if (surface !== "panel" || fragment === "#chat") return;
    if (runOwnsCapture || (runActive && fragment === "")) location.hash = "#chat";
  }, [fragment, runActive, runOwnsCapture, surface]);

  const previousFragment = useRef(fragment);
  useEffect(() => {
    const previous = previousFragment.current;
    previousFragment.current = fragment;
    const frame = requestAnimationFrame(() => {
      if (loading) return;
      // Back from a recording lands on its row, where the list was scrolled.
      const from = fragment === "#recordings" ? recordingId(previous) : null;
      const row = from
        ? document.querySelector<HTMLElement>(`[data-recording-id="${from}"] .recording-name a`)
        : null;
      if (row) {
        row.focus({ preventScroll: true });
        const saved = z
          .object({ recordingListScroll: z.number().nonnegative() })
          .safeParse(history.state);
        if (saved.success) window.scrollTo(0, saved.data.recordingListScroll);
        return;
      }
      document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [fragment, loading]);

  const workspace: Workspace = { recordings, status, run, mcp, loading, refresh };
  const selectedId = recordingId(fragment);
  const selected = recordings.find((row) => row.id === selectedId);
  const editingScript = surface === "library" && fragment.endsWith("/voice");
  const view = fragment.startsWith("#settings")
    ? "settings"
    : fragment.startsWith("#recording/")
      ? "recording"
      : fragment === "#recordings" || fragment === "#history"
        ? "recordings"
        : fragment === "#record"
          ? "record"
          : "chat";

  const clearNewVideo = useCallback(() => setNewVideoPending(false), []);

  function startNewVideo(): void {
    setNewVideoPending(true);
    if (location.hash !== "#chat") location.hash = "#chat";
  }

  function body() {
    if (loading)
      return (
        <p className="view hint" role="status">
          {t("loading")}
        </p>
      );
    if (view === "settings") return <Settings surface={surface} workspace={workspace} />;
    if (view === "recording")
      return (
        // The script editor is a workspace of its own: wider, with its own way back.
        <section className={editingScript ? "view editor-view" : "view"}>
          {!editingScript && (
            <a className="back-link" href="#recordings">
              <Icon name="arrowLeft" size={18} />
              {t("allRecordings")}
            </a>
          )}
          {selected ? (
            <RecordingItem
              key={selected.id}
              recording={selected}
              showConversation
              mode={surface === "library" ? "detail" : "result"}
              onChange={refresh}
            />
          ) : (
            <div className="empty">
              <h1 tabIndex={-1}>{t("recordingMissing")}</h1>
              <p>{t("recordingMissingHelp")}</p>
              <a className="button secondary" href="#recordings">
                {t("allRecordings")}
              </a>
            </div>
          )}
        </section>
      );
    if (view === "recordings" || surface === "library")
      return (
        <Recordings
          surface={surface}
          workspace={workspace}
          onNewVideo={surface === "panel" ? startNewVideo : undefined}
        />
      );
    // "Record without AI" as the default opens here unless a run is in progress or the person
    // picked an MCP client's request, which waits in the chat. #chat still reaches the chat.
    if (
      view === "record" ||
      (startMode === "manual" && !runActive && !toolWaiting && fragment === "")
    )
      return <ManualRecord workspace={workspace} />;
    return (
      <Chat
        workspace={workspace}
        newVideoPending={newVideoPending}
        onNewVideoHandled={clearNewVideo}
      />
    );
  }

  function showHandoff(): void {
    const field =
      document.getElementById("plan-goal") ?? document.getElementById("handoff-heading");
    if (!field) location.hash = "#chat";
    else {
      field.focus({ preventScroll: true });
      field.scrollIntoView({ block: "start" });
    }
  }
  const handoff = surface === "panel" ? showHandoff : undefined;

  return (
    <div className={`app ${surface === "library" ? "library-app" : "panel-app"}`}>
      <header className="app-header">
        <a className="wordmark" href={surface === "panel" ? "#chat" : "#recordings"}>
          <Brand />
        </a>
        {surface === "panel" ? (
          <nav className="header-actions" aria-label={t("navigation")}>
            <button
              className="quiet icon-link"
              type="button"
              aria-label={t("newChat")}
              title={t("newChat")}
              disabled={runOwnsCapture || Boolean(run?.preparing) || run?.status === "planning"}
              onClick={startNewVideo}
            >
              <Icon name="plus" />
            </button>
            <HeaderLink
              href="#chat"
              icon="video"
              label={t("chat")}
              current={view === "chat" || view === "record"}
            />
            <HeaderLink
              href="#recordings"
              icon="film"
              label={t("recordings")}
              current={view === "recordings" || view === "recording"}
            />
            <HeaderLink
              href="#settings"
              icon="settings"
              label={t("settings")}
              current={view === "settings"}
            />
          </nav>
        ) : (
          <nav className="library-nav" aria-label={t("navigation")}>
            <a
              href="#recordings"
              aria-current={view === "recordings" || view === "recording" ? "page" : undefined}
            >
              {t("recordings")}
            </a>
            <a href="#settings" aria-current={view === "settings" ? "page" : undefined}>
              {t("settings")}
            </a>
          </nav>
        )}
      </header>
      {active ? (
        <LiveBar
          recording={active}
          run={runOwnsCapture ? run : null}
          onChange={refresh}
          showHandoff={handoff}
        />
      ) : (
        // The run's steps before recording: the same controls, and nothing records yet.
        run?.preparing && (
          <LiveBar recording={null} run={run} onChange={refresh} showHandoff={handoff} />
        )
      )}
      {(loadFailed || regional.unavailable) && (
        <div className="app-alerts">
          {regional.unavailable && (
            <p role="alert" className="feedback error">
              {t("settingsUnavailable")}
            </p>
          )}
          {loadFailed && (
            <div role="alert" className="feedback error">
              <p>{t("loadFailed")}</p>
              <div className="actions">
                <button
                  className="secondary small"
                  disabled={retrying}
                  onClick={() => {
                    setRetrying(true);
                    void refresh();
                  }}
                >
                  {retrying ? t("pending") : t("retry")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      <main>{body()}</main>
    </div>
  );
}

function HeaderLink({
  href,
  icon,
  label,
  current,
}: {
  href: string;
  icon: "video" | "film" | "settings";
  label: string;
  current: boolean;
}) {
  return (
    <a
      className="button quiet icon-link"
      href={href}
      aria-label={label}
      title={label}
      aria-current={current ? "page" : undefined}
    >
      <Icon name={icon} />
    </a>
  );
}
