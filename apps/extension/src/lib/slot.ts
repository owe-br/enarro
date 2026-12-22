import type { z } from "zod";

export type Area = "session" | "local";

/**
 * One saved connection and the rules every connection follows. It lives in the browser session by
 * default and on this device when the person chose to remember it. A session value wins over a
 * saved one. Only Enarro's own pages can read it back (TRUSTED_CONTEXTS), and forgetting clears both areas.
 */
export function slot<T>(key: string, schema: z.ZodType<T>) {
  return {
    /** The value and the area it lives in. A value that no longer fits the schema reads as absent. */
    async read(): Promise<{ value: T; area: Area } | null> {
      for (const area of ["session", "local"] as const) {
        const values: Record<string, unknown> = await chrome.storage[area].get(key);
        const parsed = schema.safeParse(values[key]);
        if (parsed.success) return { value: parsed.data, area };
      }
      return null;
    },

    /** A new value replaces the old one in the area the remember flag picks, and leaves no copy in the other. */
    async save(value: T, remember: boolean): Promise<void> {
      await trustedOnly();
      if (remember) {
        await chrome.storage.local.set({ [key]: value });
        await chrome.storage.session.remove(key);
      } else {
        // Remove a previous durable value before reporting this one as session-only.
        await chrome.storage.local.remove(key);
        await chrome.storage.session.set({ [key]: value });
      }
    },

    /** Change a value in the area it already lives in. */
    async replace(value: T, area: Area): Promise<void> {
      await chrome.storage[area].set({ [key]: value });
    },

    async forget(): Promise<void> {
      await Promise.all([chrome.storage.session.remove(key), chrome.storage.local.remove(key)]);
    },
  };
}

async function trustedOnly(): Promise<void> {
  await Promise.all([
    chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
    chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  ]);
}
