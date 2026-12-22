import { afterEach, describe, expect, it, vi } from "vitest";
import { activeClock, redactSecrets } from "./budget.ts";

describe("local run limits", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it("counts only the time the run works, not the time it waits for the person", () => {
    vi.useFakeTimers();
    const expire = vi.fn();
    const clock = activeClock(10_000, expire);
    clock.run();
    vi.advanceTimersByTime(6_000);
    clock.pause();
    // An hour at an approval card or in the person's hands costs nothing.
    vi.advanceTimersByTime(60 * 60_000);
    expect(expire).not.toHaveBeenCalled();
    clock.run();
    // Running twice does not restart the time that was left.
    clock.run();
    vi.advanceTimersByTime(3_999);
    expect(expire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expire).toHaveBeenCalledOnce();
  });
  it("never expires once stopped", () => {
    vi.useFakeTimers();
    const expire = vi.fn();
    const clock = activeClock(1_000, expire);
    clock.run();
    clock.stop();
    vi.advanceTimersByTime(5_000);
    expect(expire).not.toHaveBeenCalled();
  });
  it("removes every known secret without changing unrelated page text", () => {
    expect(redactSecrets("key-123 and password-456 and key-123", ["key-123", "password-456"])).toBe(
      "[redacted] and [redacted] and [redacted]",
    );
  });
});
