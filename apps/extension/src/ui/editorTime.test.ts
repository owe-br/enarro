import { describe, expect, it } from "vitest";
import { clockText, parseClock } from "./editorTime.ts";

describe("editor clock", () => {
  it("shows minutes, seconds and tenths in the person's format", () => {
    expect(clockText(4_248, "pt-BR")).toBe("0:04,2");
    expect(clockText(4_248, "en")).toBe("0:04.2");
    expect(clockText(62_500, "en")).toBe("1:02.5");
    expect(clockText(59_960, "en")).toBe("1:00.0");
  });

  it("reads seconds and timecodes, with either decimal mark", () => {
    expect(parseClock("4")).toBe(4_000);
    expect(parseClock("4,2")).toBe(4_200);
    expect(parseClock(" 4.25 s ")).toBe(4_250);
    expect(parseClock("0:04,2")).toBe(4_200);
    expect(parseClock("1:02.5")).toBe(62_500);
  });

  it("refuses what it can't read", () => {
    expect(parseClock("")).toBeNull();
    expect(parseClock("abc")).toBeNull();
    expect(parseClock("1:75")).toBeNull();
    expect(parseClock("-3")).toBeNull();
  });

  it("reads back what it shows", () => {
    for (const ms of [0, 4_200, 61_300, 599_900])
      expect(parseClock(clockText(ms, "pt-BR"))).toBe(ms);
  });
});
