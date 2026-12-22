import { useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { PROOF_ORIGIN, TargetTabSchema } from "../shared/protocol.ts";
import { request } from "../shared/request.ts";
import { useStartMode } from "../lib/choices.ts";
import type { Workspace } from "./App.tsx";
import { AiSetup } from "./AiSetup.tsx";
import { AppearanceSettings } from "./AppearanceSettings.tsx";
import { errorKey } from "./format.ts";
import { Icon } from "./Icon.tsx";
import { McpPanel } from "./McpPanel.tsx";
import { PasswordSettings } from "./PasswordSettings.tsx";
import { useFragment } from "./navigation.ts";
import { RegionalSettings } from "./RegionalSettings.tsx";
import { SavedInstructions } from "./SavedInstructions.tsx";
import { VoiceSetup } from "./VoiceSetup.tsx";
import fontLicense from "@enarro/ui/assets/fonts/OFL.txt?url&no-inline";
import fontSource from "@enarro/ui/assets/fonts/SOURCE.json?url&no-inline";

const SECTIONS = [
  { key: "ai", label: "settingsAi", help: "settingsAiHelp", icon: "messageCircle", tone: "" },
  {
    key: "passwords",
    label: "settingsPasswords",
    help: "settingsPasswordsHelp",
    icon: "keyRound",
    tone: "rose",
  },
  {
    key: "voice",
    label: "settingsVoice",
    help: "settingsVoiceHelp",
    icon: "volume2",
    tone: "gold",
  },
  {
    key: "language",
    label: "settingsLanguage",
    help: "settingsLanguageHelp",
    icon: "languages",
    tone: "gold",
  },
  {
    key: "appearance",
    label: "settingsAppearance",
    help: "settingsAppearanceHelp",
    icon: "sun",
    tone: "",
  },
  {
    key: "mcp",
    label: "settingsMcp",
    help: "settingsMcpHelp",
    icon: "plug",
    tone: "rose",
  },
  {
    key: "developer",
    label: "settingsDeveloper",
    help: "settingsDeveloperHelp",
    icon: "laptop",
    tone: "blue",
  },
] as const;
type SectionKey = (typeof SECTIONS)[number]["key"];

export function Settings({
  surface,
  workspace,
}: {
  surface: "panel" | "library";
  workspace: Workspace;
}) {
  const { t } = useTranslation();
  const fragment = useFragment();
  // "#settings/ai/add" opens the AI section on Add another AI.
  const [requested, detail] = fragment.slice("#settings/".length).split("/");
  const section = SECTIONS.find((item) => item.key === requested)?.key;
  const adding = section === "ai" && detail === "add";

  if (surface === "panel" && !section)
    return (
      <section className="view" aria-labelledby="settings-heading">
        <h1 id="settings-heading" tabIndex={-1}>
          {t("settings")}
        </h1>
        <ul className="settings-list">
          {SECTIONS.map((item) => (
            <li key={item.key}>
              <a href={`#settings/${item.key}`}>
                <span className={`dot-icon ${item.tone}`}>
                  <Icon name={item.icon} />
                </span>
                <span>
                  {t(item.label)}
                  <small>{t(item.help)}</small>
                </span>
                <Icon name="chevronRight" />
              </a>
            </li>
          ))}
        </ul>
      </section>
    );

  const current: SectionKey = section ?? "ai";
  const content = (
    <SectionBody section={current} surface={surface} workspace={workspace} adding={adding} />
  );
  if (surface === "panel")
    return (
      <section className="view">
        <a className="back-link" href="#settings">
          <Icon name="arrowLeft" size={18} />
          {t("settings")}
        </a>
        {content}
      </section>
    );
  return (
    <section className="view" aria-labelledby="settings-heading">
      <h1 id="settings-heading" tabIndex={-1}>
        {t("settings")}
      </h1>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t("settings")}>
          {SECTIONS.map((item) => (
            <a
              key={item.key}
              href={`#settings/${item.key}`}
              aria-current={current === item.key ? "page" : undefined}
            >
              <Icon name={item.icon} size={18} />
              {t(item.label)}
            </a>
          ))}
        </nav>
        <div className="stack">{content}</div>
      </div>
    </section>
  );
}

function SectionBody({
  section,
  surface,
  workspace,
  adding,
}: {
  section: SectionKey;
  surface: "panel" | "library";
  workspace: Workspace;
  adding: boolean;
}) {
  const { t } = useTranslation();
  const [startMode, setStartMode] = useStartMode();
  switch (section) {
    case "ai":
      return (
        <section className="settings-section" id="settings/ai" aria-labelledby="ai-heading">
          <h2 id="ai-heading" tabIndex={-1}>
            {t("settingsAi")}
          </h2>
          {/* A new key per link, so the popover's Add another AI opens on it every time. */}
          <AiSetup key={String(adding)} adding={adding} />
          <SavedInstructions />
          <label className="check">
            <input
              type="checkbox"
              checked={startMode === "manual"}
              onChange={(event) => void setStartMode(event.target.checked ? "manual" : "ai")}
            />
            <span>
              {t("startWithoutAi")}
              <span className="hint block">{t("startWithoutAiHint")}</span>
            </span>
          </label>
        </section>
      );
    case "passwords":
      return <PasswordSettings />;
    case "voice":
      return (
        <section className="settings-section" id="settings/voice" aria-labelledby="voice-heading">
          <h2 id="voice-heading" tabIndex={-1}>
            {t("settingsVoice")}
          </h2>
          <VoiceSetup />
        </section>
      );
    case "language":
      return <RegionalSettings />;
    case "appearance":
      return <AppearanceSettings />;
    case "mcp":
      return (
        <McpPanel
          preparingRunId={workspace.run?.preparing ? workspace.run.id : null}
          onUseRequest={async () => {
            // The chat lives in the panel. The full page opens it instead of a list with no chat.
            if (surface === "library")
              await request({ target: "background", type: "open-panel" }, z.null());
            else location.hash = "#chat";
          }}
        />
      );
    case "developer":
      return <DeveloperChecks workspace={workspace} />;
  }
}

/** Fixed steps on the local test site, for checking the browser driver. No AI. */
function DeveloperChecks({ workspace }: { workspace: Workspace }) {
  const { t } = useTranslation();
  const { status, recordings, refresh } = workspace;
  const active = recordings.find((row) => row.status === "recording");
  const canTest =
    active?.source === "tab" &&
    active.tabId !== null &&
    status.target?.url === `${PROOF_ORIGIN}/start`;
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function act(name: string, work: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(name);
    setMessage(null);
    try {
      await work();
    } catch (cause) {
      setMessage(t(errorKey(cause instanceof Error ? cause.message : "")));
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  return (
    <section
      className="settings-section"
      id="settings/developer"
      aria-labelledby="developer-heading"
    >
      <h2 id="developer-heading" tabIndex={-1}>
        {t("settingsDeveloper")}
      </h2>
      <p>{t("testHelp")}</p>
      <code>bun run proof:serve</code>
      <div className="actions">
        <button
          className="secondary"
          disabled={busy !== null || !!active}
          onClick={() =>
            void act("site", async () => {
              await request({ target: "background", type: "open-proof" }, TargetTabSchema);
            })
          }
        >
          {busy === "site" ? t("pending") : t("openTest")}
        </button>
        <button
          disabled={busy !== null || !canTest || status.proofRunning}
          onClick={() =>
            void act("proof", async () => {
              if (!active) return;
              await request(
                { target: "background", type: "run-proof", recordingId: active.id },
                z.null(),
              );
              setMessage(t("testDone"));
            })
          }
        >
          {busy === "proof" || status.proofRunning ? t("testRunning") : t("runTest")}
        </button>
      </div>
      {active && !canTest && <p className="hint">{t("proofStartRequired")}</p>}
      {message && <p role="status">{message}</p>}
      <p className="hint">
        <a className="text-action" href={fontLicense} target="_blank" rel="noreferrer">
          {t("fontLicense")}
        </a>{" "}
        <a className="text-action" href={fontSource} target="_blank" rel="noreferrer">
          {t("fontSource")}
        </a>
      </p>
    </section>
  );
}
