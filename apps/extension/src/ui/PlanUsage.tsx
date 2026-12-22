import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { request } from "../shared/request.ts";
import {
  SIGN_IN_HOSTS,
  PlanUsageSchema,
  type PlanUsage as Usage,
  type UsageProvider,
} from "../shared/sign-in.ts";
import { formatTimestamp } from "./format.ts";
import { Icon } from "./Icon.tsx";
import { usePreferences } from "./usePreferences.ts";

const PERIOD_LABELS = {
  fiveHour: "usageFiveHour",
  weekly: "usageWeekly",
  primary: "usagePrimary",
  secondary: "usageSecondary",
} as const;

interface Result {
  attempt: number;
  windows?: Usage;
  problem?: string;
}

/** Mounted only while the picker is open. A failed refresh leaves the last read on screen. */
export function PlanUsage({ provider, name }: { provider: UsageProvider; name: string }) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const { formatLocale, timeZone } = usePreferences();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result>();
  const loading = result?.attempt !== attempt;
  const problem = loading ? undefined : result.problem;
  const windows = result?.windows;

  useEffect(() => {
    let closed = false;
    void request(
      { target: "provider", type: "usage", provider, refresh: attempt > 0 },
      PlanUsageSchema,
    ).then(
      (windows) => {
        if (!closed) setResult({ attempt, windows });
      },
      (cause: unknown) => {
        if (!closed)
          setResult((previous) => ({
            ...previous,
            attempt,
            problem: cause instanceof Error ? cause.message : "",
          }));
      },
    );
    return () => {
      closed = true;
    };
  }, [provider, attempt]);

  async function refresh(): Promise<void> {
    if (loading) return;
    if (problem === "provider-permission") {
      const allowed = await chrome.permissions
        .request({ origins: [...SIGN_IN_HOSTS[provider].models] })
        .catch(() => false);
      if (!allowed) return;
    }
    setAttempt((value) => value + 1);
  }

  function problemText(code: string): string {
    switch (code) {
      case "provider-permission":
        return p("modelsPermission", { name });
      case "provider-signed-out":
        return p("signedOut", { name });
      case "provider-usage-limited":
        return p("usageLimited", { name });
      default:
        return p("usageUnavailable", { name });
    }
  }

  let refreshLabel = p("usageRefresh");
  if (loading) refreshLabel = p("usageLoading");
  else if (problem !== undefined) refreshLabel = t("retry");
  const percent = new Intl.NumberFormat(formatLocale, {
    style: "percent",
    maximumFractionDigits: 2,
  });

  return (
    <section className="engine-section" aria-label={p("usageTitle")}>
      <div className="engine-label">
        <span>{p("usageTitle")}</span>
        {problem === "provider-signed-out" ? (
          <a className="button secondary small" href="#settings/ai">
            {p("signInAgain")}
          </a>
        ) : (
          <button
            type="button"
            className={problem === undefined ? "icon-button" : "secondary small"}
            aria-disabled={loading || undefined}
            aria-label={refreshLabel}
            title={refreshLabel}
            onClick={() => void refresh()}
          >
            <Icon name="refreshCw" size={16} />
            {problem !== undefined && refreshLabel}
          </button>
        )}
      </div>
      <div className="engine-usage" role="status">
        {windows && (
          <dl>
            {windows.map(({ period, usedPercent, resetsAt }, index) => (
              <div className="engine-usage-window" key={`${period}-${index}`}>
                <dt>{p(PERIOD_LABELS[period])}</dt>
                <dd>{p("usageUsed", { percent: percent.format(usedPercent / 100) })}</dd>
                {resetsAt !== undefined && (
                  <dd className="hint">
                    {p("usageResets", { at: formatTimestamp(resetsAt, formatLocale, timeZone) })}
                  </dd>
                )}
              </div>
            ))}
          </dl>
        )}
        {loading && <p className="hint">{p("usageLoading")}</p>}
        {problem !== undefined && (
          <p className="hint">
            {problemText(problem)}
            {windows && <> {p("usageStale")}</>}
          </p>
        )}
      </div>
    </section>
  );
}
