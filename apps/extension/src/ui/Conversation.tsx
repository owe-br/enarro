import { useTranslation } from "react-i18next";
import type { SavedChat } from "../modules/recording/store.ts";
import { Mark } from "./Brand.tsx";
import { Icon } from "./Icon.tsx";
import { FoldedSteps } from "./RunTrail.tsx";

/** The live thread and its read-only copy use the same messages. Only the live chat offers replies. */
export function Conversation({
  run,
  requestShown = false,
  planShown = false,
}: {
  run: SavedChat;
  requestShown?: boolean;
  planShown?: boolean;
}) {
  const { t } = useTranslation();
  const {
    chat,
    draft: { language, goal },
  } = run;
  const latest = chat.findLastIndex((entry) => entry.role === "plan");
  return (
    <>
      {!chat.length && !requestShown && (
        <Message from="user" language={language}>
          {goal}
        </Message>
      )}
      {chat.map((entry, index) => {
        if (requestShown && index === 0 && entry.role === "user") return null;
        if (entry.role === "plan") {
          if (latest === index && (planShown || run.plan.length)) return null;
          return (
            <details key={index} className="earlier-plan">
              <summary>
                <Icon name="chevronRight" size={16} />
                {t("earlierPlan", { title: entry.title })}
              </summary>
              <FoldedSteps setup={entry.setup ?? []} steps={entry.steps} language={language} />
            </details>
          );
        }
        return (
          <Message
            key={index}
            from={entry.role}
            language={language}
            unsent={entry.role === "user" && entry.unsent === true}
          >
            {entry.text}
          </Message>
        );
      })}
      {!planShown && run.plan.length > 0 && (
        <div className="earlier-plan saved-plan">
          <h3>{t("exportPlan")}</h3>
          <FoldedSteps setup={run.setup} steps={run.plan} language={language} />
        </div>
      )}
    </>
  );
}

export function Avatar() {
  return (
    <span className="avatar">
      <Mark />
    </span>
  );
}

export function Message({
  from,
  language,
  unsent = false,
  children,
}: {
  from: "user" | "agent";
  language: string;
  /** A reply the agent never read stays where it was written, marked, until it goes again. */
  unsent?: boolean;
  children: string;
}) {
  const { t } = useTranslation();
  if (unsent)
    return (
      <div className="message user">
        <div className="unsent">
          <p className="bubble">{children}</p>
          <small className="unsent-note">
            <Icon name="circleAlert" size={14} />
            {t("chatUnsent")}
          </small>
        </div>
      </div>
    );
  return (
    <div className={`message ${from}`}>
      {from === "agent" && <Avatar />}
      <p className="bubble" lang={from === "agent" ? language : undefined}>
        {children}
      </p>
    </div>
  );
}
