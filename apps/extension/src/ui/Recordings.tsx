import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { deleteChat, listChats, type SavedChat } from "../modules/recording/store.ts";
import { CHAT_DISMISSED_KEY } from "../shared/agent.ts";
import type { Recording } from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import type { Workspace } from "./App.tsx";
import { Conversation } from "./Conversation.tsx";
import { Icon } from "./Icon.tsx";
import { RecordingItem } from "./RecordingItem.tsx";
import { agentErrorKey, runLimits } from "./agentError.ts";
import { agentStatusKeys, formatTimestamp } from "./format.ts";
import { planProgress } from "./trail.ts";
import { usePreferences } from "./usePreferences.ts";

type Filter = "all" | "videos" | "plans";

type FeedItem =
  | { kind: "recording"; id: string; startedAt: number; recording: Recording }
  | { kind: "chat"; id: string; startedAt: number; chat: SavedChat };

/** Every recording and saved plan without a video on this device, newest first. */
export function Recordings({
  surface,
  workspace,
  onNewVideo,
}: {
  surface: "panel" | "library";
  workspace: Workspace;
  onNewVideo?: () => void;
}) {
  const { t } = useTranslation();
  const { recordings, run, refresh } = workspace;
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const [chats, setChats] = useState<SavedChat[]>([]);
  const [chatsFailed, setChatsFailed] = useState(false);
  const [retryChats, setRetryChats] = useState(0);
  const [filter, setFilter] = useState<Filter>("all");
  const saved = useMemo(() => recordings.filter((row) => row.status !== "recording"), [recordings]);

  useEffect(() => {
    let current = true;
    function read(): void {
      void listChats().then(
        (rows) => {
          if (!current) return;
          setChatsFailed(false);
          setChats(rows);
        },
        () => {
          if (current) setChatsFailed(true);
        },
      );
    }
    read();
    function changed(message: unknown): void {
      if (message === "history-changed") read();
    }
    chrome.runtime.onMessage.addListener(changed);
    return () => {
      current = false;
      chrome.runtime.onMessage.removeListener(changed);
    };
  }, [run?.id, run?.status, recordings.length, retryChats]);

  // Recordings carry their own conversation and plan; only chats with no saved recording appear
  // beside them so the two lists never duplicate the same video.
  const recordingIds = useMemo(() => new Set(saved.map((row) => row.id)), [saved]);
  const unrecordedChats = useMemo(
    () => chats.filter((chat) => !chat.recordingId || !recordingIds.has(chat.recordingId)),
    [chats, recordingIds],
  );

  const showFilter = saved.length > 0 && unrecordedChats.length > 0;
  const activeFilter: Filter = showFilter ? filter : "all";
  const visible = useMemo<FeedItem[]>(() => {
    const list: FeedItem[] = [];
    if (activeFilter !== "plans") {
      for (const recording of saved) {
        list.push({
          kind: "recording",
          id: `recording:${recording.id}`,
          startedAt: recording.startedAt,
          recording,
        });
      }
    }
    if (activeFilter !== "videos") {
      for (const chat of unrecordedChats) {
        list.push({
          kind: "chat",
          id: `chat:${chat.id}`,
          startedAt: chat.startedAt,
          chat,
        });
      }
    }
    return list.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  }, [activeFilter, saved, unrecordedChats]);

  function openPanel(): void {
    setOpening(true);
    setOpenFailed(false);
    request({ target: "background", type: "open-panel" }, z.null()).then(
      () => setOpening(false),
      () => {
        setOpening(false);
        setOpenFailed(true);
      },
    );
  }

  const start =
    surface === "panel" ? (
      onNewVideo ? (
        <button type="button" onClick={onNewVideo}>
          <Icon name="plus" size={18} />
          {t("newChat")}
        </button>
      ) : (
        <a className="button" href="#chat">
          <Icon name="plus" size={18} />
          {t("newChat")}
        </a>
      )
    ) : (
      <button disabled={opening} onClick={openPanel}>
        <Icon name="panelRight" size={18} />
        {opening ? t("pending") : t("openPanel")}
      </button>
    );

  return (
    <section className="view" aria-labelledby="recordings-heading">
      <div className="view-heading">
        <div>
          <h1 id="recordings-heading" tabIndex={-1}>
            {t("recordings")}
          </h1>
          <p className="hint">{t("recordingsHelp")}</p>
        </div>
        {visible.length > 0 && start}
      </div>
      {openFailed && (
        <p role="alert" className="feedback error">
          {t("panelOpenFailed")}
        </p>
      )}
      {chatsFailed && (
        <div className="feedback error" role="alert">
          <p>{t("historyFailed")}</p>
          <button
            className="secondary small"
            onClick={() => {
              setChatsFailed(false);
              setRetryChats((count) => count + 1);
            }}
          >
            {t("retry")}
          </button>
        </div>
      )}
      {showFilter && (
        <div className="filter-pills" role="group" aria-label={t("recordingsFilterLabel")}>
          {(
            [
              ["all", t("recordingsFilterAll")],
              ["videos", t("recordingsFilterVideos")],
              ["plans", t("recordingsFilterWithoutVideo")],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={activeFilter === key ? "secondary small active" : "quiet small"}
              aria-pressed={activeFilter === key}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {saved.length === 0 && unrecordedChats.length === 0 ? (
        <div className="empty">
          <span className="frame" aria-hidden="true">
            <i />
          </span>
          <h2>{t("emptyHeading")}</h2>
          <p>{t(surface === "panel" ? "emptyHelpPanel" : "emptyHelpLibrary")}</p>
          {start}
        </div>
      ) : visible.length === 0 ? (
        <p className="hint">{t("recordingsWithoutVideoEmpty")}</p>
      ) : (
        <ul
          className="recording-list"
          onClick={(event) => {
            // Back from the recording returns to this scroll position (App restores it).
            if (event.target instanceof Element && event.target.closest(".recording-name a"))
              history.replaceState({ recordingListScroll: window.scrollY }, "");
          }}
        >
          {visible.map((item) => (
            <li key={item.id}>
              {item.kind === "recording" ? (
                <RecordingItem
                  recording={item.recording}
                  onChange={refresh}
                  previewId={previewId}
                  onPreview={setPreviewId}
                />
              ) : (
                <UnrecordedChatRow
                  chat={item.chat}
                  onRemove={async () => {
                    await deleteChat(item.chat.id);
                    if (run?.id === item.chat.id)
                      await chrome.storage.session.set({ [CHAT_DISMISSED_KEY]: item.chat.id });
                    setChats((rows) => rows.filter((entry) => entry.id !== item.chat.id));
                    void chrome.runtime.sendMessage("history-changed").catch(() => undefined);
                  }}
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A finished conversation that produced no saved recording. Read-only. */
function UnrecordedChatRow({ chat, onRemove }: { chat: SavedChat; onRemove: () => Promise<void> }) {
  const { t } = useTranslation();
  const regional = usePreferences();
  const [open, setOpen] = useState(false);
  const [removal, setRemoval] = useState<"ask" | "pending" | "failed" | null>(null);
  const progress = planProgress(chat);
  const failed = chat.setupCause ?? chat.error;
  return (
    <details
      className="card saved-chat"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (!event.currentTarget.open && removal === "ask") setRemoval(null);
      }}
    >
      <summary>
        <Icon name="chevronRight" size={16} />
        <span>
          <strong lang={chat.draft.language}>{chat.title ?? chat.draft.goal}</strong>
          <span className="hint">
            {formatTimestamp(chat.startedAt, regional.formatLocale, regional.timeZone)} ·{" "}
            {t(agentStatusKeys[chat.status])}
          </span>
        </span>
      </summary>
      {open && (
        <div className="stack">
          <p className="hint">{t(chat.recordingId ? "recordingMissing" : "noVideoForChat")}</p>
          <Conversation run={chat} />
          {(chat.status === "failed" || chat.setupCause) && failed && (
            <div className={chat.status === "stopped" ? "feedback" : "feedback error"}>
              {progress && (
                <strong>
                  {t(progress.setup ? "planSetupProgress" : "planProgress", {
                    current: progress.current,
                    total: progress.total,
                  })}
                </strong>
              )}
              <p>{t(agentErrorKey(failed), runLimits(regional.language))}</p>
            </div>
          )}
          {!chat.recordingId &&
            (removal ? (
              <div className="delete-confirm">
                {removal === "failed" ? (
                  <p role="alert">{t("historyDeleteFailed")}</p>
                ) : (
                  <p>{t("historyDeleteConfirm")}</p>
                )}
                <div className="actions">
                  <button
                    className="secondary"
                    disabled={removal === "pending"}
                    onClick={() => setRemoval(null)}
                  >
                    {t("cancel")}
                  </button>
                  <button
                    className="danger"
                    disabled={removal === "pending"}
                    onClick={() => {
                      setRemoval("pending");
                      void onRemove().catch(() => setRemoval("failed"));
                    }}
                  >
                    {t(
                      removal === "pending" ? "pending" : removal === "failed" ? "retry" : "delete",
                    )}
                  </button>
                </div>
              </div>
            ) : (
              <button className="text-action" onClick={() => setRemoval("ask")}>
                <Icon name="trash" size={16} />
                {t("historyDelete")}
              </button>
            ))}
        </div>
      )}
    </details>
  );
}
