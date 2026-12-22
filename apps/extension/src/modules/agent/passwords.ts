import { z } from "zod";
import {
  chooseLogin,
  MAX_SAVED_PASSWORDS,
  PasswordSchema,
  type RunPassword,
  type SavedLogin,
} from "../../shared/agent.ts";
import { slot, type Area } from "../../lib/slot.ts";
import { validEndpoint } from "../../shared/providers.ts";

/**
 * A saved login's password, with the slot's rules: for the browser session unless the person
 * remembers it on this device. Only the background reads it; pages learn the site and account.
 */
function slotOf(id: string) {
  return slot(`enarro-password:${id}`, PasswordSchema);
}

/**
 * The saved logins, in the order they were saved, each listed in the area its password lives in,
 * so a session login leaves with the session and never stays on this device. A login saved before
 * accounts existed is its site's name alone, and keeps that name as its id.
 */
const SITES_KEY = "enarro-password-sites";
const EntrySchema = z.union([
  z.string().transform((origin) => ({ id: origin, origin, username: "" })),
  z.object({ id: z.string(), origin: z.string(), username: z.string() }).strict(),
]);
const EntriesSchema = z.array(EntrySchema).max(MAX_SAVED_PASSWORDS);
type Entry = z.infer<typeof EntrySchema>;

interface Saved extends SavedLogin {
  password: string;
}

async function listed(area: Area): Promise<Entry[]> {
  const values: Record<string, unknown> = await chrome.storage[area].get(SITES_KEY);
  return EntriesSchema.safeParse(values[SITES_KEY]).data ?? [];
}

/** Lists a login in one area, last, or takes it out of that area's list. */
async function list(area: Area, entry: Entry, shown: boolean): Promise<void> {
  const others = (await listed(area)).filter((item) => item.id !== entry.id);
  await chrome.storage[area].set({ [SITES_KEY]: shown ? [...others, entry] : others });
}

async function savedAll(): Promise<Saved[]> {
  const [device, session] = await Promise.all([listed("local"), listed("session")]);
  const entries = new Map([...device, ...session].map((entry) => [entry.id, entry]));
  const found = await Promise.all(
    [...entries.values()].map(async (entry) => {
      const saved = await slotOf(entry.id).read();
      return saved && { ...entry, password: saved.value, remembered: saved.area === "local" };
    }),
  );
  return found.filter((item) => item !== null);
}

// A save and a removal both rewrite the list, so they wait for each other.
let writes: Promise<unknown> = Promise.resolve();
function queued<T>(work: () => Promise<T>): Promise<T> {
  const next = writes.then(work, work);
  writes = next.catch(() => undefined);
  return next;
}

const sameAccount = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Every saved login: its site, account and whether it stays on this device. Never the password. */
export async function savedLogins(): Promise<SavedLogin[]> {
  return (await savedAll()).map(({ id, origin, username, remembered }) => ({
    id,
    origin,
    username,
    remembered,
  }));
}

/**
 * A run's saved passwords, one per site that has one: the login the person picked, else the one
 * `chooseLogin` finds from the plan's words.
 */
export async function savedPasswords(
  origins: readonly string[],
  picked: readonly string[] = [],
  said = "",
): Promise<(RunPassword & { id: string })[]> {
  const all = await savedAll();
  return origins.flatMap((origin) => {
    const logins = all.filter((login) => login.origin === origin);
    const login = logins.find(({ id }) => picked.includes(id)) ?? chooseLogin(logins, said);
    if (!login) return [];
    const { id, username, password } = login;
    return [{ id, origin, ...(username ? { username } : {}), password }];
  });
}

/** Every saved password, for what a run must never show a model or write down. */
export async function savedPasswordSecrets(): Promise<string[]> {
  return (await savedAll()).map(({ password }) => password);
}

/**
 * Saves a login, in place of the one saved for the same site and account. Refused past the limit,
 * and for a site on plain http that is not this computer: a later run would type it into a page
 * anyone on the network can change.
 */
export function savePassword(
  origin: string,
  username: string,
  password: string,
  remember: boolean,
): Promise<void> {
  if (!validEndpoint(origin)) return Promise.reject(new Error("agent-password-insecure"));
  return queued(async () => {
    const all = await savedAll();
    const same = all.find(
      (login) => login.origin === origin && sameAccount(login.username, username),
    );
    if (!same && all.length >= MAX_SAVED_PASSWORDS) throw new Error("agent-passwords-full");
    const entry = { id: same?.id ?? crypto.randomUUID(), origin, username: username.trim() };
    const area = remember ? "local" : "session";
    // The list first: a password the list does not name could never be removed.
    await list(area, entry, true);
    await slotOf(entry.id).save(password, remember);
    await list(area === "local" ? "session" : "local", entry, false);
  });
}

/** Removes a login. The site it was for, or null when nothing had that id. */
export function forgetPassword(id: string): Promise<string | null> {
  return queued(async () => {
    const [device, session] = await Promise.all([listed("local"), listed("session")]);
    const entry = [...device, ...session].find((item) => item.id === id);
    await slotOf(id).forget();
    if (!entry) return null;
    await Promise.all([list("local", entry, false), list("session", entry, false)]);
    return entry.origin;
  });
}
