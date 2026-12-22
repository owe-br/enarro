import { useCallback, useState } from "react";
import { SavedLoginsSchema, type SavedLogin } from "../shared/agent.ts";
import { request } from "../shared/request.ts";
import { useRefreshOnChange } from "./useVoice.ts";

/**
 * The saved logins, read again whenever the background says something changed. Null until the
 * first answer. Never a password itself.
 */
export function useSavedLogins(): {
  logins: SavedLogin[] | null;
  /** The list could not be read. That is not the same as no saved logins. */
  failed: boolean;
  read: () => Promise<void>;
} {
  const [logins, setLogins] = useState<SavedLogin[] | null>(null);
  const [failed, setFailed] = useState(false);
  const read = useCallback(async () => {
    try {
      setLogins(await request({ target: "agent", type: "passwords" }, SavedLoginsSchema));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useRefreshOnChange(read);
  return { logins, failed, read };
}
