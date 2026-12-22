import { useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { OriginSchema } from "@enarro/shared";
import { RecordingSchema } from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import { useStartMode } from "../lib/choices.ts";
import type { Workspace } from "./App.tsx";
import { errorKey } from "./format.ts";
import { Icon } from "./Icon.tsx";

/** Recording without AI: the person drives, Enarro records. */
export function ManualRecord({ workspace }: { workspace: Workspace }) {
  const { t } = useTranslation();
  const [startMode] = useStartMode();
  const { status, recordings, refresh } = workspace;
  const target = status.target;
  const host =
    OriginSchema.safeParse(target?.url).success && target ? new URL(target.url).host : null;
  const active = recordings.some((row) => row.status === "recording");
  const [busy, setBusy] = useState<"tab" | "display" | null>(null);
  const [error, setError] = useState<ReturnType<typeof errorKey> | null>(null);
  const [notice, setNotice] = useState(false);

  async function act(name: "tab" | "display", work: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(name);
    setError(null);
    setNotice(false);
    try {
      await work();
    } catch (cause) {
      setError(errorKey(cause instanceof Error ? cause.message : ""));
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  return (
    <section className="view" aria-labelledby="record-heading">
      <div className="stack">
        <h1 id="record-heading" tabIndex={-1}>
          {t("manualHeading")}
        </h1>
        <p className="muted">{t("manualHelp")}</p>
      </div>
      {host ? (
        <p className="site-chip">
          <Icon name="globe" size={16} />
          <span>{host}</span>
        </p>
      ) : (
        <p className="feedback">{t("chatTabRequired")}</p>
      )}
      <div className="source-options">
        <button
          className="source-option"
          disabled={busy !== null || active || !target || !host}
          onClick={() =>
            void act("tab", async () => {
              if (!target) return;
              await request(
                {
                  target: "background",
                  type: "capture-tab",
                  tabId: target.id,
                  title: target.title.slice(0, 160) || t("untitled"),
                },
                RecordingSchema,
              );
            })
          }
        >
          <span className="dot-icon">
            <Icon name="appWindow" />
          </span>
          <strong>{busy === "tab" ? t("starting") : t("recordTab")}</strong>
          <span>{t("tabHint")}</span>
        </button>
        <button
          className="source-option"
          disabled={busy !== null || active}
          onClick={() =>
            void act("display", async () => {
              await request({ target: "background", type: "open-display" }, z.null());
              setNotice(true);
            })
          }
        >
          <span className="dot-icon blue">
            <Icon name="monitor" />
          </span>
          <strong>{busy === "display" ? t("starting") : t("recordScreen")}</strong>
          <span>{t("screenHint")}</span>
        </button>
      </div>
      <p className="hint">{t("videoOnly")}</p>
      {notice && (
        <p className="feedback" role="status">
          {t("sharingPageOpened")}
        </p>
      )}
      {error && (
        <p role="alert" className="feedback error">
          {t(error)}
        </p>
      )}
      <a className="button quiet" href="#chat">
        <Icon name="messageCircle" size={18} />
        {startMode === "manual" ? t("planWithAi") : t("backToChat")}
      </a>
    </section>
  );
}
