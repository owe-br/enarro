import { useState } from "react";
import type en from "../i18n/locales/en.json";
import { agentErrorKey } from "./agentError.ts";

/** One press at a time per card; the error goes to the chat, then the run is read again. */
export function useAct(
  onChange: () => Promise<void>,
  onError: (key: keyof typeof en | null) => void,
) {
  const [busy, setBusy] = useState<string | null>(null);
  async function act(name: string, work: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(name);
    onError(null);
    try {
      await work();
    } catch (cause) {
      onError(agentErrorKey(cause));
    } finally {
      setBusy(null);
      await onChange();
    }
  }
  return { busy, act };
}
