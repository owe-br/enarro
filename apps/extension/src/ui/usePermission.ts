import { useCallback, useEffect, useState } from "react";

export function usePermission(
  permission: chrome.permissions.Permissions,
): [boolean | null, () => void] {
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const read = useCallback(() => {
    void chrome.permissions.contains(permission).then(setAllowed, () => setAllowed(false));
  }, [permission]);
  useEffect(() => {
    read();
    chrome.permissions.onAdded.addListener(read);
    chrome.permissions.onRemoved.addListener(read);
    return () => {
      chrome.permissions.onAdded.removeListener(read);
      chrome.permissions.onRemoved.removeListener(read);
    };
  }, [read]);
  return [allowed, read];
}
