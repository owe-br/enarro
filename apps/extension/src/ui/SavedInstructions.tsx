import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { INSTRUCTIONS_MAX, readSavedInstructions, saveInstructions } from "../lib/preferences.ts";
import { Icon } from "./Icon.tsx";

/**
 * What the agent follows in every new plan. Each edit is saved as it is typed.
 * ponytail: two open Enarro windows don't merge; the last one typed in wins.
 */
export function SavedInstructions() {
  const { t } = useTranslation();
  const id = useId();
  // Null until the saved text is read, so an empty field never overwrites it.
  const [text, setText] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "saved" | "failed" | "unread">("idle");
  useEffect(() => {
    let live = true;
    readSavedInstructions().then(
      (saved) => {
        if (live) setText(saved);
      },
      () => {
        if (live) setState("unread");
      },
    );
    return () => {
      live = false;
    };
  }, []);

  function save(next: string): void {
    saveInstructions(next).then(
      () => setState("saved"),
      () => setState("failed"),
    );
  }

  return (
    <div className="field section-part">
      <label htmlFor={id}>{t("instructions")}</label>
      <p className="hint" id={`${id}-help`}>
        {t("instructionsHelp")}
      </p>
      <textarea
        id={id}
        rows={4}
        maxLength={INSTRUCTIONS_MAX}
        disabled={text === null}
        value={text ?? ""}
        aria-describedby={`${id}-help`}
        onChange={(event) => {
          setText(event.target.value);
          save(event.target.value);
        }}
      />
      {state === "saved" && (
        <p className="hint" role="status">
          {t("instructionsSaved")}
        </p>
      )}
      {state === "unread" && (
        <p className="feedback error" role="alert">
          {t("instructionsUnread")}
        </p>
      )}
      {state === "failed" && (
        <div className="feedback error" role="alert">
          <p>{t("instructionsFailed")}</p>
          <div className="actions">
            <button type="button" className="secondary small" onClick={() => save(text ?? "")}>
              <Icon name="refreshCw" size={16} />
              {t("retry")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
