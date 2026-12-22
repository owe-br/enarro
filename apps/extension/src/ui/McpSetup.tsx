import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "./CopyButton.tsx";
import { Icon } from "./Icon.tsx";

const SERVER = "bunx enarro-mcp@latest";
/** The shape Cursor and most other AI apps read. */
const CONFIG = `{
  "mcpServers": {
    "enarro": {
      "command": "bunx",
      "args": ["enarro-mcp@latest"]
    }
  }
}`;

/**
 * One line connects each app. The other lines are the less common ways, kept under Advanced.
 *
 * - Claude Code: the plugin from the public owe-br marketplace adds the bridge and the skill that
 *   tells Claude when to ask for a video. `--scope user` works in every project.
 * - Antigravity: the app, the IDE and the command line share the file `agy mcp add` writes.
 */
const APPS = [
  {
    key: "claude",
    name: "Claude Code",
    help: "setupClaude",
    command: "claude plugin install enarro --marketplace owe-br/plugins",
    more: [
      { label: "serverOnly", command: `claude mcp add --scope user enarro -- ${SERVER}` },
      { label: "removePlugin", command: "claude plugin uninstall enarro" },
      { label: "removeServer", command: "claude mcp remove --scope user enarro" },
    ],
  },
  {
    key: "codex",
    name: "Codex",
    help: "setupCodex",
    command: `codex mcp add enarro -- ${SERVER}`,
    more: [{ label: "removeServer", command: "codex mcp remove enarro" }],
  },
  {
    key: "antigravity",
    name: "Antigravity",
    help: "setupAntigravity",
    command: `agy mcp add enarro ${SERVER}`,
    more: [
      { label: "geminiCli", command: `gemini mcp add --scope user enarro ${SERVER}` },
      { label: "removeServer", command: "agy mcp remove enarro" },
    ],
  },
  {
    key: "other",
    name: null,
    help: "setupOther",
    command: CONFIG,
    more: [{ label: "commandOnly", command: SERVER }],
  },
] as const;

export function CommandBlock({ text, label }: { text: string; label: string }) {
  return (
    <div className="command-block">
      <code>{text}</code>
      <CopyButton text={text} label={label} />
    </div>
  );
}

/** How to connect an AI app: pick it, copy one command. `children` are the bridge's own options. */
export function McpSetup({
  advancedOpen,
  onAdvanced,
  children,
}: {
  advancedOpen: boolean;
  onAdvanced: (open: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("mcp");
  const [chosen, setChosen] = useState<(typeof APPS)[number]["key"]>("claude");
  const app = APPS.find((item) => item.key === chosen) ?? APPS[0];
  return (
    <div className="section-part stack mcp-setup">
      <fieldset>
        <legend>
          <h3>{t("setupHeading")}</h3>
        </legend>
        <div className="segmented">
          {APPS.map(({ key, name }) => (
            <label key={key}>
              <input
                type="radio"
                name="mcp-app"
                value={key}
                checked={chosen === key}
                onChange={() => setChosen(key)}
              />
              {name ?? t("otherApp")}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="stack-tight">
        <p className="hint" aria-live="polite">
          {t(app.help)}
        </p>
        <CommandBlock text={app.command} label={app.name ?? t("otherApp")} />
        <p className="hint mcp-command-note">
          {t("needsBun")}{" "}
          <a className="text-action" href="https://bun.sh" target="_blank" rel="noreferrer">
            {t("getBun")}
          </a>
        </p>
      </div>
      <details
        className="disclosure mcp-advanced"
        open={advancedOpen}
        onToggle={(event) => onAdvanced(event.currentTarget.open)}
      >
        <summary>
          <Icon name="chevronRight" size={18} />
          {t("advancedHeading")}
        </summary>
        <div className="stack">
          {app.more.map(({ label, command }) => (
            <div className="field" key={command}>
              <span className="field-label">{t(label)}</span>
              <CommandBlock text={command} label={t(label)} />
            </div>
          ))}
          {children}
        </div>
      </details>
    </div>
  );
}
