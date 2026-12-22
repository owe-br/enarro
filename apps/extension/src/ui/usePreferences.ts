import { useSyncExternalStore } from "react";
import { getPreferences, subscribePreferences } from "../lib/preferences.ts";

export function usePreferences() {
  return useSyncExternalStore(subscribePreferences, getPreferences);
}
