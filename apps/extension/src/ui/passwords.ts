import { MAX_RUN_PASSWORDS, type RunPassword } from "../shared/agent.ts";

/** How a password's site reads: its host, with http:// in front when the site does not use https. */
export function siteLabel(origin: string): string {
  const url = new URL(origin);
  return url.protocol === "https:" ? url.host : url.origin;
}

/** One password the person is typing on the start panel, for one site of the plan. */
export interface PasswordRow {
  origin: string;
  /** The email or username the password is for. */
  username?: string;
  password: string;
  /** Saved for the site on this device when Start is pressed, for the runs after this one. */
  remember?: boolean;
}

/** Up to four sites get one field each. With more, the person picks the site of each password. */
export function passwordPerSite(origins: readonly string[]): boolean {
  return origins.length <= MAX_RUN_PASSWORDS;
}

/**
 * The rows the start panel shows: one per site, in the plan's order, or the rows the person added
 * (at least one) when the plan has more sites. A site the plan no longer has drops out.
 */
export function passwordRows(
  origins: readonly string[],
  typed: readonly PasswordRow[],
): PasswordRow[] {
  if (passwordPerSite(origins))
    return origins.map(
      (origin) => typed.find((row) => row.origin === origin) ?? { origin, password: "" },
    );
  const kept = typed.filter((row) => origins.includes(row.origin));
  return kept.length ? kept : origins.slice(0, 1).map((origin) => ({ origin, password: "" }));
}

/** The site "Add another password" starts on: the first without a row. Null at the limit. */
export function nextPasswordSite(
  origins: readonly string[],
  rows: readonly PasswordRow[],
): string | null {
  if (rows.length >= MAX_RUN_PASSWORDS) return null;
  return origins.find((origin) => !rows.some((row) => row.origin === origin)) ?? null;
}

/** What Start sends: the filled passwords with their accounts, one per site, at most four. */
export function filledPasswords(rows: readonly PasswordRow[]): RunPassword[] {
  const sites = new Set<string>();
  const filled: RunPassword[] = [];
  for (const { origin, username, password } of rows) {
    if (!password || sites.has(origin) || filled.length === MAX_RUN_PASSWORDS) continue;
    sites.add(origin);
    const account = username?.trim();
    filled.push({ origin, ...(account ? { username: account } : {}), password });
  }
  return filled;
}

/** The passwords Start saves for their sites first: the filled ones whose row says to remember it. */
export function rememberedPasswords(rows: readonly PasswordRow[]): RunPassword[] {
  return filledPasswords(rows).filter(({ origin }) =>
    rows.some((row) => row.origin === origin && row.remember),
  );
}
