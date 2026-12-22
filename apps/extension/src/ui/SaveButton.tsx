import { useState } from "react";
import { useTranslation } from "react-i18next";
import { McpUiStateSchema, type McpUiState } from "../shared/mcp.ts";
import { request } from "../shared/request.ts";
import { Icon } from "./Icon.tsx";
import { formatSize } from "./format.ts";
import { tooLargeToSave, type RequestEntry } from "./requestStage.ts";
import { useAct } from "./useAct.ts";
import { usePreferences } from "./usePreferences.ts";

/** Lets the AI app save this one video to its folder. */
export function SaveButton({
  entry,
  mcp,
  onChange,
}: {
  entry: RequestEntry;
  mcp: McpUiState;
  onChange: () => Promise<void>;
}) {
  const { t } = useTranslation("mcp");
  const { formatLocale } = usePreferences();
  const [failed, setFailed] = useState(false);
  const { busy, act } = useAct(onChange, (key) => setFailed(key !== null));
  const { requestId } = entry.request;
  const { recordingId } = entry.status;
  const { outputDirectory, maxRecordingBytes } = mcp;
  if (tooLargeToSave(entry, mcp))
    return (
      <p role="alert" className="feedback error">
        {t("videoTooLarge", { limit: formatSize(maxRecordingBytes ?? 0, formatLocale) })}
      </p>
    );
  return (
    <>
      <button
        type="button"
        data-action="allow-save"
        disabled={busy !== null || !recordingId || !outputDirectory}
        onClick={() =>
          void act("save", async () => {
            if (!recordingId || !outputDirectory) return;
            await request(
              {
                target: "mcp",
                type: "allow-export",
                requestId,
                recordingId,
                allowed: true,
                outputDirectory,
              },
              McpUiStateSchema,
            );
          })
        }
      >
        <Icon name="check" size={18} />
        {t(busy ? "savingPermission" : "allowSave")}
      </button>
      {failed && (
        <p role="alert" className="feedback error">
          {t("actionFailed")}
        </p>
      )}
    </>
  );
}
