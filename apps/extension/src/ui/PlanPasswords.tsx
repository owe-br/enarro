import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { siteOrigin } from "@enarro/shared";
import { chooseLogin, MAX_RUN_PASSWORDS, SavedLoginsSchema } from "../shared/agent.ts";
import { request } from "../shared/request.ts";
import { Icon } from "./Icon.tsx";
import { validEndpoint } from "../shared/providers.ts";
import {
  nextPasswordSite,
  passwordPerSite,
  passwordRows,
  siteLabel,
  type PasswordRow,
} from "./passwords.ts";
import { useSavedLogins } from "./useSavedLogins.ts";

/**
 * The quiet sign-in row of the start panel. A site the AI app sent a sign-in for, or one with a
 * saved login, shows the account it signs in as: the one the plan names, else the newest, with a
 * list to pick another when there are several. Start uses it unless the person types another. A
 * typed one is for this run, or saved for the site when the person ticks Remember on this device.
 */
export function PlanPasswords({
  runId,
  origins,
  said,
  typed,
  onType,
  picked,
  onPick,
  appLogins = [],
  busy,
  act,
}: {
  runId: string;
  origins: readonly string[];
  /** What the plan says, where it would name the account. */
  said: string;
  typed: readonly PasswordRow[];
  onType: (rows: PasswordRow[]) => void;
  /** The saved logins the person picked, for sites with more than one. */
  picked: readonly string[];
  onPick: (ids: string[]) => void;
  /** The sign-ins the AI app sent with its request, without their passwords. */
  appLogins?: readonly { site: string; username: string }[];
  busy: string | null;
  act: (name: string, work: () => Promise<void>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { logins: saved, failed, read } = useSavedLogins();
  // The sites whose saved or sent sign-in the person chose to replace, for this run or for good.
  const [changing, setChanging] = useState<string[]>([]);
  const loginsFor = (origin: string) => saved?.filter((login) => login.origin === origin) ?? [];
  const chosen = (origin: string) => {
    const list = loginsFor(origin);
    return list.find(({ id }) => picked.includes(id)) ?? chooseLogin(list, said);
  };
  const fromApp = (origin: string) => appLogins.find(({ site }) => siteOrigin(site) === origin);
  const kept = (origin: string) =>
    !changing.includes(origin) && !typed.some((row) => row.origin === origin && row.password);
  // A typed password wins, then the AI app's sign-in, then a saved login.
  const usesApp = (origin: string) => fromApp(origin) !== undefined && kept(origin);
  const usesSaved = (origin: string) => loginsFor(origin).length > 0 && kept(origin);
  const covered = (origin: string) => usesApp(origin) || usesSaved(origin);
  const perSite = passwordPerSite(origins);
  const coveredSites = origins.filter(covered);
  // With more sites than fields, each typed password picks one of the sites not covered yet.
  const open = perSite ? origins : origins.filter((origin) => !covered(origin));
  const rows = passwordRows(open, typed);
  const nextSite = perSite ? null : nextPasswordSite(open, rows);
  const helpId = `password-help-${runId}`;

  function type(index: number, change: Partial<PasswordRow>): void {
    onType(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));
  }

  function change(origin: string): void {
    setChanging([...changing, origin]);
    // A new password for a saved account most likely replaces it, so it is remembered unless
    // unticked. One for the AI app's account is for this run.
    const login = usesApp(origin) ? undefined : chosen(origin);
    const row: PasswordRow = {
      origin,
      username: fromApp(origin)?.username ?? login?.username ?? "",
      password: "",
      remember: login !== undefined,
    };
    // One field per site takes it in its place. With more sites it is a new row, in place of the
    // empty one the list starts with.
    onType(
      perSite
        ? rows.map((item) => (item.origin === origin ? row : item))
        : [...rows.filter((item) => item.password), row],
    );
  }

  function keep(origin: string): void {
    setChanging(changing.filter((item) => item !== origin));
    onType(typed.filter((row) => row.origin !== origin));
  }

  function forget(id: string): void {
    void act(`forget:${id}`, async () => {
      await request({ target: "agent", type: "forget-password", id }, SavedLoginsSchema);
      await read();
    });
  }

  function changeButton(origin: string): ReactNode {
    return (
      <button
        type="button"
        className="secondary small"
        disabled={busy !== null || (!perSite && rows.length >= MAX_RUN_PASSWORDS)}
        onClick={() => change(origin)}
      >
        <Icon name="pencil" size={16} />
        {t("change")}
      </button>
    );
  }

  function appRow(origin: string): ReactNode {
    const account = fromApp(origin)?.username;
    return (
      <div key={origin} className="saved-password">
        <div>
          <p className="start-label">{siteLabel(origin)}</p>
          <p className="saved-password-state">
            <Icon name="keyRound" size={16} />
            {t("passwordFromApp", { account: account || t("passwordNoAccount") })}
          </p>
        </div>
        <div className="saved-password-actions">{changeButton(origin)}</div>
      </div>
    );
  }

  function savedRow(origin: string): ReactNode {
    const list = loginsFor(origin);
    const login = chosen(origin);
    const pickId = `login-${runId}-${origin}`;
    return (
      <div key={origin} className="saved-password">
        {list.length > 1 ? (
          <div className="field">
            <label className="start-label" htmlFor={pickId}>
              {siteLabel(origin)}
            </label>
            <select
              id={pickId}
              value={login?.id}
              disabled={busy !== null}
              onChange={(event) =>
                onPick([
                  ...picked.filter((id) => !list.some((item) => item.id === id)),
                  event.target.value,
                ])
              }
            >
              {list.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.username || t("passwordNoAccount")}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <div>
            <p className="start-label">{siteLabel(origin)}</p>
            <p className="saved-password-state">
              <Icon name="keyRound" size={16} />
              {login?.username
                ? t("passwordSignsInAs", { account: login.username })
                : t("passwordSaved")}
            </p>
          </div>
        )}
        <div className="saved-password-actions">
          {changeButton(origin)}
          {login && (
            <button
              type="button"
              className="quiet small"
              disabled={busy !== null}
              onClick={() => forget(login.id)}
            >
              {busy === `forget:${login.id}` ? t("pending") : t("remove")}
            </button>
          )}
        </div>
      </div>
    );
  }

  /** A covered site's row: the AI app's sign-in, else its saved login. */
  function coveredRow(origin: string): ReactNode {
    return usesApp(origin) ? appRow(origin) : savedRow(origin);
  }

  /** What follows a filled field: remember it for the site, or go back to the one it replaced. */
  function rowExtras(row: PasswordRow, index: number, id: string): ReactNode {
    return (
      <>
        {/* Enarro saves a password only for an https site or this computer. */}
        {row.password && validEndpoint(row.origin) && (
          <label className="check">
            <input
              type="checkbox"
              checked={row.remember ?? false}
              disabled={busy !== null}
              aria-describedby={`${id}-remember`}
              onChange={(event) => type(index, { remember: event.target.checked })}
            />
            <span>
              {t("passwordRemember")}
              <span className="hint block" id={`${id}-remember`}>
                {t("passwordRememberHint", { site: siteLabel(row.origin) })}
              </span>
            </span>
          </label>
        )}
        {(fromApp(row.origin) !== undefined || loginsFor(row.origin).length > 0) && (
          <button
            className="text-action"
            type="button"
            disabled={busy !== null}
            onClick={() => keep(row.origin)}
          >
            {t(fromApp(row.origin) ? "passwordKeepApp" : "passwordKeepSaved")}
          </button>
        )}
      </>
    );
  }

  /** The account a lone covered site signs in as, else how many sites are covered or need one. */
  function heading(): string {
    const only = coveredSites.length === 1 ? coveredSites[0] : undefined;
    const account = only && (usesApp(only) ? fromApp(only)?.username : chosen(only)?.username);
    if (only && account) return t("passwordSignsInAsOn", { account, site: siteLabel(only) });
    if (coveredSites.length) return t("passwordSavedHeading", { count: coveredSites.length });
    return t("passwordHeading", { count: origins.length });
  }

  return (
    <details className="password-row">
      <summary>
        <Icon name="keyRound" size={16} />
        {heading()}
        <Icon name="chevronDown" size={16} />
      </summary>
      <div className="stack">
        <p className="hint" id={helpId}>
          {t("passwordHelp", { count: origins.length })}
        </p>
        {failed && <p className="hint">{t("passwordsReadFailed")}</p>}
        {!perSite && coveredSites.map(coveredRow)}
        {rows.map((row, index) => {
          if (perSite && covered(row.origin)) return coveredRow(row.origin);
          const id = `password-${runId}-${index}`;
          const account = (
            <div className="field">
              <label htmlFor={`${id}-account`}>{t("passwordAccount")}</label>
              <input
                id={`${id}-account`}
                type="text"
                autoComplete="off"
                spellCheck={false}
                maxLength={320}
                value={row.username ?? ""}
                disabled={busy !== null}
                onChange={(event) => type(index, { username: event.target.value })}
              />
            </div>
          );
          const password = (
            <div className="field">
              <label htmlFor={id}>{t("password")}</label>
              <input
                id={id}
                // One name for every field: the first is the first site's, as before.
                name="enarro-website-password"
                type="password"
                autoComplete="off"
                maxLength={2000}
                value={row.password}
                disabled={busy !== null}
                aria-describedby={helpId}
                onChange={(event) => type(index, { password: event.target.value })}
              />
            </div>
          );
          // A row per site, named by it. With more sites, each password picks its site.
          return perSite ? (
            <div key={row.origin} className="password-entry">
              <p className="start-label">{siteLabel(row.origin)}</p>
              <div className="password-pick">
                {account}
                {password}
              </div>
              {rowExtras(row, index, id)}
            </div>
          ) : (
            <div key={index} className="password-entry">
              <div className="password-pick">
                <div className="field">
                  <label htmlFor={`${id}-site`}>{t("passwordSite")}</label>
                  <select
                    id={`${id}-site`}
                    value={row.origin}
                    disabled={busy !== null}
                    onChange={(event) => type(index, { origin: event.target.value })}
                  >
                    {/* A site has one password, so the other rows' sites are not offered. */}
                    {open
                      .filter(
                        (origin) =>
                          origin === row.origin || !rows.some((other) => other.origin === origin),
                      )
                      .map((origin) => (
                        <option key={origin} value={origin}>
                          {siteLabel(origin)}
                        </option>
                      ))}
                  </select>
                </div>
                {account}
                {password}
              </div>
              {rowExtras(row, index, id)}
            </div>
          );
        })}
        {nextSite && (
          <button
            className="text-action"
            type="button"
            disabled={busy !== null}
            onClick={() => onType([...rows, { origin: nextSite, password: "" }])}
          >
            <Icon name="plus" size={16} />
            {t("passwordAdd")}
          </button>
        )}
      </div>
    </details>
  );
}
