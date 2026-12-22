import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  NARRATION_EXPORT_KEY,
  NarrationExportStatusSchema,
  type NarrationExportStatus,
} from "../shared/narration.ts";
import { request } from "../shared/request.ts";
import { Icon } from "./Icon.tsx";
import { narrationErrorKey } from "./narrationError.ts";

export function useNarrationExport(): NarrationExportStatus | null {
  const [status, setStatus] = useState<NarrationExportStatus | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => {
      void chrome.storage.local
        .get(NARRATION_EXPORT_KEY)
        .then((values: Record<string, unknown>) => {
          const parsed = NarrationExportStatusSchema.safeParse(values[NARRATION_EXPORT_KEY]);
          if (alive) setStatus(parsed.success ? parsed.data : null);
        })
        .catch(() => undefined);
    };
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && NARRATION_EXPORT_KEY in changes) read();
    };
    read();
    chrome.storage.onChanged.addListener(listener);
    return () => {
      alive = false;
      chrome.storage.onChanged.removeListener(listener);
    };
  }, []);
  return status;
}

const stateIcons = {
  running: "film",
  complete: "circleCheck",
  cancelled: "circleStop",
  interrupted: "circleAlert",
  failed: "circleAlert",
} as const;

/** Background video-copy progress. It shows on the recording's row and page while the copy runs. */
export function NarrationExportNotice({ status }: { status: NarrationExportStatus }) {
  const { t } = useTranslation("narration");
  const [stopping, setStopping] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const running = status.state === "running";
  function message(): string {
    if (running) {
      if (status.progress >= 0.98) return t("validating");
      return t(status.plan ? "addingCaptions" : "exporting", {
        percent: Math.floor(status.progress * 100),
      });
    }
    if (status.state === "complete")
      return status.plan ? t("captionedReady") : t("exportComplete", { revision: status.revision });
    if (status.state === "cancelled") return t("exportCancelled");
    if (status.plan)
      return t(
        status.error === "narration-burn-unavailable" ? "captionedUnsupported" : "captionedFailed",
      );
    return t(narrationErrorKey(new Error(status.error ?? "narration-export-failed")));
  }
  return (
    <div className="narration-export-notice" data-export-state={status.state}>
      <Icon name={stateIcons[status.state]} />
      <div className="narration-export-text">
        <p role="status">{message()}</p>
        {running && (
          <progress
            value={status.progress}
            max={1}
            aria-label={t(status.plan ? "captions" : "exportHeading")}
          />
        )}
      </div>
      {running && (
        <button
          className="secondary"
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            setCancelFailed(false);
            void request(
              { target: "narration-export", type: "stop", id: status.id },
              NarrationExportStatusSchema.nullable(),
            )
              .catch(() => setCancelFailed(true))
              .finally(() => setStopping(false));
          }}
        >
          {stopping ? t("working") : t("cancelExport")}
        </button>
      )}
      {cancelFailed && (
        <p className="feedback error" role="alert">
          {t("cancelFailed")}
        </p>
      )}
    </div>
  );
}
