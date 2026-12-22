import { useEffect, useState } from "react";
import { storage } from "wxt/utils/storage";

/** Installation-local UI choices. Not synced: each browser can start its own way. */
const START_MODE_KEY = "local:enarro:start-mode";

export type StartMode = "ai" | "manual";

function useStoredChoice<T extends string>(
  key: `local:${string}`,
  values: readonly T[],
  fallback: T,
): [T, (value: T) => Promise<void>] {
  const [value, setValue] = useState<T>(fallback);
  useEffect(() => {
    const accept = (raw: unknown) => {
      const found = values.find((item) => item === raw);
      setValue(found ?? fallback);
    };
    void storage.getItem<unknown>(key).then(accept, () => undefined);
    return storage.watch<unknown>(key, accept);
  }, [key, values, fallback]);
  async function save(next: T): Promise<void> {
    setValue(next);
    await storage.setItem(key, next);
  }
  return [value, save];
}

const startModes = ["ai", "manual"] as const;

/** "manual" makes recording without AI the panel's home. */
export function useStartMode() {
  return useStoredChoice<StartMode>(START_MODE_KEY, startModes, "ai");
}
