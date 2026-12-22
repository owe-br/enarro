import { Fragment, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { OriginSchema } from "@enarro/shared";
import { MAX_SAVED_PASSWORDS, SavedLoginsSchema } from "../shared/agent.ts";
import { validEndpoint } from "../shared/providers.ts";
import { request } from "../shared/request.ts";
import { Icon } from "./Icon.tsx";
import { siteLabel } from "./passwords.ts";
import { useSavedLogins } from "./useSavedLogins.ts";

/** The site a person typed, with or without https://, as the origin its password belongs to. */
function siteOrigin(typed: string): string | null {
  const text = typed.trim();
  const parsed = OriginSchema.safeParse(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  return text && parsed.success ? parsed.data : null;
}

/** A site with a line break allowed before each dot and its port, so a narrow row wraps it there. */
function SiteName({ origin }: { origin: string }) {
  return (
    <span>
      {siteLabel(origin)
        .split(/(?=\.|:\d)/)
        .map((part, index) => (
          <Fragment key={index}>
            {index > 0 && <wbr />}
            {part}
          </Fragment>
        ))}
    </span>
  );
}

/**
 * Settings, Passwords: the saved logins (site and account), each with Remove, and a form to add
 * one. The page never holds a saved password: it sends a new one once and forgets it.
 */
export function PasswordSettings() {
  const { t } = useTranslation();
  const id = useId();
  const { logins, failed, read } = useSavedLogins();
  const [site, setSite] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The field Save stopped at, and why. Its error sits under it, and focus goes there once it shows.
  const [invalid, setInvalid] = useState<{ field: "site" | "password"; text: string } | null>(null);
  useEffect(() => {
    if (invalid) document.getElementById(`${id}-${invalid.field}`)?.focus();
  }, [id, invalid]);
  const full = (logins?.length ?? 0) >= MAX_SAVED_PASSWORDS;

  async function act(name: string, work: () => Promise<string>): Promise<void> {
    if (busy) return;
    setBusy(name);
    setProblem(null);
    setNotice(null);
    try {
      setNotice(await work());
    } catch (cause) {
      setProblem(
        cause instanceof Error && cause.message === "agent-passwords-full"
          ? t("passwordsFull", { count: MAX_SAVED_PASSWORDS })
          : t("settingsSaveFailed"),
      );
    } finally {
      setBusy(null);
      await read();
    }
  }

  function save(): void {
    const origin = siteOrigin(site);
    if (!origin) setInvalid({ field: "site", text: t("passwordsSiteInvalid") });
    else if (!validEndpoint(origin))
      setInvalid({ field: "site", text: t("passwordsSiteInsecure", { site: origin }) });
    else if (!password) setInvalid({ field: "password", text: t("passwordsPasswordRequired") });
    else setInvalid(null);
    if (!origin || !validEndpoint(origin) || !password) return;
    const account = username.trim();
    void act("save", async () => {
      await request(
        { target: "agent", type: "save-password", origin, username: account, password, remember },
        SavedLoginsSchema,
      );
      setSite("");
      setUsername("");
      setPassword("");
      return account
        ? t("passwordsSavedAccount", { account, site: siteLabel(origin) })
        : t("passwordsSaved", { site: siteLabel(origin) });
    });
  }

  function forget(id: string, origin: string, account: string): void {
    void act(`forget:${id}`, async () => {
      await request({ target: "agent", type: "forget-password", id }, SavedLoginsSchema);
      return account
        ? t("passwordsRemovedAccount", { account, site: siteLabel(origin) })
        : t("passwordsRemoved", { site: siteLabel(origin) });
    });
  }

  return (
    <section
      className="settings-section"
      id="settings/passwords"
      aria-labelledby="passwords-heading"
    >
      <h2 id="passwords-heading" tabIndex={-1}>
        {t("settingsPasswords")}
      </h2>
      <p>{t("passwordsIntro")}</p>
      {failed ? (
        <p role="alert" className="feedback error">
          {t("passwordsReadFailed")}
        </p>
      ) : logins?.length === 0 ? (
        <p className="hint">{t("passwordsEmpty")}</p>
      ) : (
        logins && (
          <ul className="saved-password-list">
            {logins.map(({ id: login, origin, username: account, remembered }) => (
              <li key={login} className="saved-password">
                <div>
                  <p className="saved-password-host" title={origin}>
                    <Icon name="globe" size={16} />
                    <SiteName origin={origin} />
                  </p>
                  <p className="saved-password-account">{account || t("passwordNoAccount")}</p>
                  <p className="hint">{t(remembered ? "passwordsOnDevice" : "passwordsSession")}</p>
                </div>
                <button
                  type="button"
                  className="quiet small"
                  disabled={busy !== null}
                  onClick={() => forget(login, origin, account)}
                >
                  {busy === `forget:${login}` ? t("pending") : t("remove")}
                </button>
              </li>
            ))}
          </ul>
        )
      )}
      <form
        className="stack section-part"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <h3>{t("passwordsAdd")}</h3>
        <div className="field">
          <label htmlFor={`${id}-site`}>{t("passwordSite")}</label>
          <input
            id={`${id}-site`}
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="app.example.com"
            maxLength={2000}
            value={site}
            disabled={busy !== null}
            aria-invalid={invalid?.field === "site" || undefined}
            aria-describedby={invalid?.field === "site" ? `${id}-site-error` : undefined}
            onChange={(event) => setSite(event.target.value)}
          />
          {invalid?.field === "site" && (
            <p id={`${id}-site-error`} className="agent-field-error">
              {invalid.text}
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${id}-account`}>{t("passwordAccount")}</label>
          <input
            id={`${id}-account`}
            type="text"
            autoComplete="off"
            spellCheck={false}
            maxLength={320}
            value={username}
            disabled={busy !== null}
            onChange={(event) => setUsername(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-password`}>{t("password")}</label>
          <input
            id={`${id}-password`}
            type="password"
            autoComplete="off"
            maxLength={2000}
            value={password}
            disabled={busy !== null}
            aria-invalid={invalid?.field === "password" || undefined}
            aria-describedby={invalid?.field === "password" ? `${id}-password-error` : undefined}
            onChange={(event) => setPassword(event.target.value)}
          />
          {invalid?.field === "password" && (
            <p id={`${id}-password-error`} className="agent-field-error">
              {invalid.text}
            </p>
          )}
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={remember}
            disabled={busy !== null}
            onChange={(event) => setRemember(event.target.checked)}
          />
          <span>
            {t("passwordRemember")}
            <span className="hint block">{t("passwordsRememberHint")}</span>
          </span>
        </label>
        {problem && (
          <p role="alert" className="feedback error">
            {problem}
          </p>
        )}
        {notice && (
          <p role="status" className="feedback">
            {notice}
          </p>
        )}
        <div className="actions">
          <button type="submit" disabled={busy !== null}>
            {busy === "save" ? t("pending") : t("aiSave")}
          </button>
        </div>
        {full && <p className="hint">{t("passwordsFull", { count: MAX_SAVED_PASSWORDS })}</p>}
      </form>
    </section>
  );
}
