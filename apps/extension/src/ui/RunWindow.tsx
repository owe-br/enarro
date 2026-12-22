import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentRun } from "../shared/agent.ts";
import { displayIntentKey, findSharingTab, focusTab, sharingChoice } from "../lib/sharing-tab.ts";
import { Icon } from "./Icon.tsx";

/** A tab the person may have to go to: Enarro's sharing page, or the page the run works on. */
interface PlaceTab {
  id: number;
  windowId: number;
  url: string;
}

/** Read again whenever a tab opens, changes or closes, so a button never points at nothing. */
function useTabs(
  find: () => Promise<PlaceTab | null | undefined>,
  intentKey?: string,
): PlaceTab | null | undefined {
  const [tab, setTab] = useState<PlaceTab | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    let latest = 0;
    const read = () => {
      const version = ++latest;
      void find().then(
        (next) => live && version === latest && setTab(next),
        () => live && version === latest && setTab(null),
      );
    };
    const intentChanged = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (intentKey && Object.hasOwn(changes, intentKey)) read();
    };
    read();
    chrome.tabs.onCreated.addListener(read);
    chrome.tabs.onUpdated.addListener(read);
    chrome.tabs.onRemoved.addListener(read);
    chrome.tabs.onActivated.addListener(read);
    chrome.windows.onFocusChanged.addListener(read);
    if (intentKey) chrome.storage.session.onChanged.addListener(intentChanged);
    return () => {
      live = false;
      chrome.tabs.onCreated.removeListener(read);
      chrome.tabs.onUpdated.removeListener(read);
      chrome.tabs.onRemoved.removeListener(read);
      chrome.tabs.onActivated.removeListener(read);
      chrome.windows.onFocusChanged.removeListener(read);
      if (intentKey) chrome.storage.session.onChanged.removeListener(intentChanged);
    };
  }, [find, intentKey]);
  return tab;
}

function placeTab(tab: chrome.tabs.Tab): PlaceTab | null {
  return tab.id === undefined ? null : { id: tab.id, windowId: tab.windowId, url: tab.url ?? "" };
}

/**
 * The card while a screen or window recording waits for the person: it says what to pick, names
 * the window by the site it shows, takes them to Enarro's sharing page with one press and says
 * what happens next. The sharing page's own address holds the site and the kind of pick, so the
 * card and that page always name the same window.
 */
export function PickCard({
  run,
  stopping,
  onStop,
}: {
  run: AgentRun;
  stopping: boolean;
  onStop: () => void;
}) {
  const { t, i18n } = useTranslation();
  const mcpT = i18n.getFixedT(null, "mcp");
  const recordingId = run.recordingId;
  const find = useCallback(async () => {
    const tab = recordingId ? await findSharingTab(recordingId) : undefined;
    return tab ? placeTab(tab) : tab;
  }, [recordingId]);
  const tab = useTabs(find, recordingId ? displayIntentKey(recordingId) : undefined);
  const closed = tab === null;
  const [going, setGoing] = useState(false);
  const [failed, setFailed] = useState(false);
  const { screen, site } = tab ? sharingChoice(tab.url) : { screen: run.opens === "popup" };
  let heading = t("pickOpening");
  if (closed) heading = t("pickClosedHeading");
  else if (tab) heading = mcpT(screen ? "pickScreenHeading" : "pickWindowHeading");

  function go(): void {
    if (!tab || going) return;
    setGoing(true);
    setFailed(false);
    void focusTab(tab.id, tab.windowId)
      .catch(() => setFailed(true))
      .finally(() => setGoing(false));
  }

  let line: string;
  if (closed) line = t("pickClosed");
  else if (!tab) line = t("preparingNothingYet");
  else if (site) line = mcpT(screen ? "pickScreen" : "pickWindow", { site });
  else line = mcpT(screen ? "pickScreenAny" : "pickWindowAny");
  return (
    <article className="card calm pick-card" aria-labelledby={`pick-${run.id}`}>
      <div className="card-heading">
        <span className="dot-icon blue">
          <Icon name={screen ? "monitor" : "appWindow"} />
        </span>
        <h2 id={`pick-${run.id}`} tabIndex={-1}>
          {heading}
        </h2>
      </div>
      <p role="status">{line}</p>
      {failed && (
        <p role="alert" className="feedback error">
          {t("pickGoFailed")}
        </p>
      )}
      <div className="actions">
        {tab && (
          <button data-action="go-to-sharing" disabled={going} onClick={go}>
            <Icon name="arrowRight" size={18} />
            {going ? t("pending") : t("goToSharing")}
          </button>
        )}
        {/* There is no live bar before recording. Keep the way out here. */}
        <button
          className={closed ? "stop" : "quiet"}
          data-action="stop-run"
          disabled={stopping}
          onClick={onStop}
        >
          <Icon name="square" size={16} />
          {stopping ? t("pending") : t(closed ? "cancelPendingCapture" : "stop")}
        </button>
      </div>
      {tab && <p className="hint">{t("pickNext")}</p>}
    </article>
  );
}

/**
 * "Go to example.com" when the page the run works on is not beside this panel: in the run's own
 * window, or another tab. The person reads the card here and acts there.
 */
export function GoToRunPage({ tabId }: { tabId: number }) {
  const { t } = useTranslation();
  const find = useCallback(async () => {
    const [tab, here] = await Promise.all([chrome.tabs.get(tabId), chrome.windows.getCurrent()]);
    const place = placeTab(tab);
    // Already in front of the person, next to this panel.
    if (!place || (tab.active && tab.windowId === here.id)) return null;
    return place;
  }, [tabId]);
  const tab = useTabs(find);
  const [going, setGoing] = useState(false);
  if (!tab || !URL.canParse(tab.url)) return null;
  return (
    <button
      className="text-action"
      type="button"
      disabled={going}
      onClick={() => {
        setGoing(true);
        void focusTab(tab.id, tab.windowId)
          .catch(() => undefined)
          .finally(() => setGoing(false));
      }}
    >
      <Icon name="arrowRight" size={16} />
      {t("goToPage", { site: new URL(tab.url).host })}
    </button>
  );
}
