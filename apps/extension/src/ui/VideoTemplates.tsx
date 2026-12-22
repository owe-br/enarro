import { useTranslation } from "react-i18next";
import {
  VIDEO_TEMPLATE_IDS,
  VIDEO_TEMPLATES,
  videoTemplateText,
  type VideoTemplateId,
} from "@enarro/shared/templates";
import { Icon } from "./Icon.tsx";
import { usePreferences } from "./usePreferences.ts";

const GROUPS = [
  { kind: "review", heading: "templatesReview" },
  { kind: "general", heading: "templatesGeneral" },
] as const;
const TONES = ["", "blue", "gold", "rose"];

/** The kinds of video Enarro knows how to record. Picking one starts the request with its words. */
export function TemplateCards({ onPick }: { onPick: (id: VideoTemplateId) => void }) {
  const { t } = useTranslation();
  const { language } = usePreferences();
  return GROUPS.map(({ kind, heading }) => (
    <section key={kind} className="template-group" aria-labelledby={`templates-${kind}`}>
      <h2 id={`templates-${kind}`}>{t(heading)}</h2>
      <ul className="suggestions">
        {VIDEO_TEMPLATE_IDS.filter((id) => VIDEO_TEMPLATES[id].kind === kind).map((id, index) => {
          const { name, summary } = videoTemplateText(id, language);
          return (
            <li key={id}>
              <button
                className="suggestion"
                type="button"
                data-template={id}
                onClick={() => onPick(id)}
              >
                <span className={`dot-icon ${TONES[index % TONES.length]}`}>
                  <Icon name={VIDEO_TEMPLATES[id].icon} />
                </span>
                <span className="suggestion-text">
                  <strong>{name}</strong>
                  <span>{summary}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  ));
}

/** The picked kind of video and what to have ready, while the person finishes the request. */
export function TemplateBrief({ id, onClear }: { id: VideoTemplateId; onClear: () => void }) {
  const { t } = useTranslation();
  const { language } = usePreferences();
  const { name, before } = videoTemplateText(id, language);
  return (
    <section className="card template-brief" aria-labelledby="template-heading">
      <h2 id="template-heading">{name}</h2>
      <div className="stack">
        <h3>{t("templateBefore")}</h3>
        <CheckList items={before} />
        <TemplateSource id={id} />
      </div>
      <div className="actions">
        <button className="secondary small" type="button" onClick={onClear}>
          <Icon name="arrowLeft" size={16} />
          {t("templateChange")}
        </button>
      </div>
    </section>
  );
}

/** What to look for in the finished video, and where it goes next. */
export function TemplateCheck({ id }: { id: VideoTemplateId }) {
  const { t } = useTranslation();
  const { language } = usePreferences();
  const { after } = videoTemplateText(id, language);
  return (
    <section className="card template-brief" aria-labelledby="template-check-heading">
      <h2 id="template-check-heading">{t("templateAfter")}</h2>
      <CheckList items={after} />
      <TemplateSource id={id} />
    </section>
  );
}

function CheckList({ items }: { items: string[] }) {
  return (
    <ul className="check-list">
      {items.map((item) => (
        <li key={item}>
          <Icon name="check" size={16} />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

function TemplateSource({ id }: { id: VideoTemplateId }) {
  const { t } = useTranslation();
  const { source } = VIDEO_TEMPLATES[id];
  if (!source) return null;
  return (
    <a className="text-action hint" href={source} target="_blank" rel="noreferrer">
      {t("templateSource", { site: new URL(source).host })}
    </a>
  );
}
