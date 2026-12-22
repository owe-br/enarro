import type { PageSnapshot } from "@enarro/shared";

/*
 * Guards against a runaway run, not caps on a real video. They are sized for a 10 to 12 step
 * walkthrough with about 30 approved actions, two sign-ins the person does and a wait of up to
 * 90 seconds. That takes about 90 model turns: one per action, reads, scrolls and tab switches,
 * and up to 30 page reads while it waits. Each turn sends the newest page whole and older ones as
 * a short note, so it reads 10,000 to 25,000 tokens, under 3 million over the run. Each limit
 * leaves about twice that room.
 */
/** Model turns in one recording, planning not included. */
export const MAX_RUN_TURNS = 200;
/** Input plus output tokens in one run, planning included. */
export const MAX_RUN_TOKENS = 5_000_000;
/** Time the run works. Time it waits for the person to approve or to hand control back stops it. */
export const RUN_ACTIVE_MS = 30 * 60_000;
/** Time from Start recording, waits included, so a run nobody watches still ends and keeps its video. */
export const RUN_WALL_MS = 60 * 60_000;

/** A deadline that stands still while the run waits for the person. */
export interface ActiveClock {
  run(): void;
  pause(): void;
  remaining(): number;
  stop(): void;
}

export function activeClock(limitMs: number, expire: () => void): ActiveClock {
  let left = limitMs;
  let since: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    remaining: () => Math.max(0, left - (since === undefined ? 0 : Date.now() - since)),
    run() {
      if (since !== undefined) return;
      since = Date.now();
      timer = setTimeout(expire, left);
    },
    pause() {
      if (since === undefined) return;
      clearTimeout(timer);
      left -= Date.now() - since;
      since = undefined;
    },
    stop() {
      clearTimeout(timer);
      since = undefined;
    },
  };
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) if (secret) result = result.replaceAll(secret, "[redacted]");
  return result;
}

/** Remove known secrets from everything a page sends to a model. */
export function scrubPage(page: PageSnapshot, secrets: readonly string[]): PageSnapshot {
  const scrub = (text: string) => redactSecrets(text, secrets);
  return {
    kind: page.kind,
    url: scrub(page.url),
    text: scrub(page.text),
    textTruncated: page.textTruncated,
    truncated: page.truncated,
    controls: page.controls.map((control) => ({
      ...control,
      name: scrub(control.name),
      href: control.href === null ? null : scrub(control.href),
    })),
    ...(page.tabs
      ? {
          tabs: page.tabs.map((tab) => ({ ...tab, title: scrub(tab.title), url: scrub(tab.url) })),
        }
      : {}),
  };
}
