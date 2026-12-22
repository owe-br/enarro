import { storage } from "wxt/utils/storage";
import {
  PreferencesSchema,
  readPreferences,
  resolvePreferences,
  type Preferences,
} from "@enarro/shared";

/** What the person wants the agent to follow in every new plan. */
export const INSTRUCTIONS_MAX = 12_000;
const INSTRUCTIONS_KEY = "local:enarro-account-instructions";

const keys = {
  language: "local:enarro:language",
  formatLocale: "local:enarro:format-locale",
  timeZone: "local:enarro:time-zone",
} as const;
const fields = ["language", "formatLocale", "timeZone"] as const;
const raw: Record<string, unknown> = {};
const revisions = { language: 0, formatLocale: 0, timeZone: 0 };
const failures = new Set<keyof Preferences>();
const listeners = new Set<() => void>();
let initialized: Promise<void> | undefined;

function devicePreferences() {
  return {
    languages: navigator.languages.length ? navigator.languages : [navigator.language],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function snapshot() {
  const preferences = readPreferences(raw);
  return {
    preferences,
    ...resolvePreferences(preferences, devicePreferences()),
    unavailable: failures.size > 0,
  };
}

let current = snapshot();
export function getPreferences() {
  return current;
}

export function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function publish(): void {
  current = snapshot();
  for (const listener of listeners) listener();
}

const watched = new Set<keyof Preferences>();
let listeningForDevice = false;

/** Subscribe before reading. Retry failed reads without registering another watcher. */
export function initializePreferences(): Promise<void> {
  initialized ??= (async () => {
    await Promise.all(
      fields.map(async (field) => {
        if (!watched.has(field)) {
          storage.watch<unknown>(keys[field], (value) => {
            revisions[field] += 1;
            raw[field] = value;
            failures.delete(field);
            publish();
          });
          watched.add(field);
        }
        const revision = revisions[field];
        try {
          const value = await storage.getItem<unknown>(keys[field]);
          if (revision === revisions[field]) {
            raw[field] = value;
            failures.delete(field);
          }
        } catch {
          if (revision === revisions[field]) failures.add(field);
        }
      }),
    );
    publish();
    if (!listeningForDevice && typeof window !== "undefined") {
      window.addEventListener("focus", publish);
      window.addEventListener("languagechange", publish);
      listeningForDevice = true;
    }
  })().then(
    () => {
      if (failures.size) initialized = undefined;
    },
    (error: unknown) => {
      initialized = undefined;
      throw error;
    },
  );
  return initialized;
}

export async function readSavedInstructions(): Promise<string> {
  const saved = await storage.getItem<unknown>(INSTRUCTIONS_KEY);
  return typeof saved === "string" ? saved.slice(0, INSTRUCTIONS_MAX) : "";
}

export async function saveInstructions(instructions: string): Promise<void> {
  await storage.setItem(INSTRUCTIONS_KEY, instructions.trim().slice(0, INSTRUCTIONS_MAX));
}

export async function savePreferences(patch: Partial<Preferences>): Promise<void> {
  const parsed = PreferencesSchema.partial().parse(patch);
  const changed = fields.filter((field) => parsed[field] !== undefined);
  const before = { ...revisions };
  await storage.setItems(changed.map((field) => ({ key: keys[field], value: parsed[field] })));
  for (const field of changed) {
    // A storage event may already have delivered this write or a newer one.
    if (revisions[field] === before[field]) {
      revisions[field] += 1;
      raw[field] = parsed[field];
    }
    failures.delete(field);
  }
  publish();
}
