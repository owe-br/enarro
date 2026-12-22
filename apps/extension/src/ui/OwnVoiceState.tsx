import { useTranslation } from "react-i18next";
import type { VoiceLocalJob } from "../shared/voice.ts";
import { Icon } from "./Icon.tsx";
import { libraryUrl } from "./navigation.ts";
import { useVoiceProblem } from "./useVoice.ts";

/**
 * Where a line's voice from the person's own provider stands: waiting, ready to add or
 * ended badly. The words come from the intent the background kept, so they are the same after a
 * reload. Nothing here can send a request. Stop is the only button that reaches the background.
 */
export function OwnVoiceState({
  job,
  receiving,
  mustSave,
  busy,
  onStop,
  onAdd,
}: {
  job: VoiceLocalJob;
  /** The page is reading and measuring the reply right now. */
  receiving: boolean;
  /** The line has unsaved changes, which hold the reply back. */
  mustSave: boolean;
  busy: boolean;
  onStop: () => void;
  onAdd: () => void;
}) {
  const { t } = useTranslation("narration");
  const problem = useVoiceProblem();
  const context = { provider: job.providerName, model: job.model, lengthMs: job.lengthMs };

  if (job.status === "failed" && job.error) {
    const failure = problem(job.error, context);
    return (
      <div className="feedback error narration-own" role="status" data-job-state="failed">
        <p>{failure.text}</p>
        {failure.fix && (
          <div className="actions">
            <a className="button secondary" href={libraryUrl("#settings/voice")}>
              <Icon name="settings" size={18} />
              {t("openVoiceSettings")}
            </a>
          </div>
        )}
      </div>
    );
  }

  // A voice that is on the line shows on the line itself; one replaced or removed since says nothing.
  if (job.status === "ready" && job.clipId) return null;

  const sending = job.status === "sending";
  const waiting = job.status === "ready" && !job.clipId;
  const text = sending
    ? job.stopRequested
      ? t("ownStopping")
      : t("ownGenerating", { provider: job.providerName })
    : job.status === "stopped"
      ? problem("voice-stopped", context).text
      : receiving
        ? t("ownMeasuring")
        : mustSave
          ? t("ownWaiting")
          : t("ownWaitingToAdd");
  return (
    <div className="narration-job narration-own" data-job-state={job.status}>
      <p role="status" className="narration-job-state">
        {(sending || receiving) && (
          <span className="thinking" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        )}
        {text}
      </p>
      {sending && !job.stopRequested && (
        <div className="actions">
          <button className="secondary" data-action="narration-stop" onClick={onStop}>
            <Icon name="circleStop" size={18} />
            {t("stopGeneration")}
          </button>
        </div>
      )}
      {waiting && !receiving && !mustSave && (
        <div className="actions">
          <button
            className="secondary"
            data-action="narration-receive"
            disabled={busy}
            onClick={onAdd}
          >
            <Icon name="download" size={18} />
            {t("ownAdd")}
          </button>
        </div>
      )}
    </div>
  );
}
