/** Each extension API call resets the worker's idle timer (Chrome 110 and later). */
const KEEPALIVE_MS = 20_000;

/**
 * Chrome ends an idle service worker after 30 seconds. One extension call every 20 seconds keeps it
 * for a long wait (a sign-in tab, a slow voice reply). Returns the function that stops the pings.
 */
export function keepAwake(): () => void {
  const timer = setInterval(
    () => void chrome.runtime.getPlatformInfo().catch(() => undefined),
    KEEPALIVE_MS,
  );
  return () => clearInterval(timer);
}
