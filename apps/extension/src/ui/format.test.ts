import { describe, expect, it } from "vitest";
import {
  captureErrorKey,
  chipText,
  errorKey,
  formatDuration,
  formatSize,
  formatTimestamp,
  modelWithId,
} from "./format.ts";
import { agentErrorKey } from "./agentError.ts";

describe("capture feedback", () => {
  it("names the running video copy and recovery in every capture surface", () => {
    expect(captureErrorKey("recording-export-busy")).toBe("captureExportBusy");
    expect(errorKey("recording-export-busy")).toBe("captureExportBusy");
    expect(agentErrorKey("recording-export-busy")).toBe("captureExportBusy");
  });
  it("distinguishes permission errors from encoder, storage and drawer failures", () => {
    expect(captureErrorKey("capture-permission-denied")).toBe("permissionDenied");
    expect(captureErrorKey("capture-cancelled")).toBe("permissionDenied");
    expect(captureErrorKey("capture-format-unavailable")).toBe("captureFormatFailed");
    expect(captureErrorKey("storage-full")).toBe("storageFailed");
    expect(captureErrorKey("recording-active")).toBe("activeExists");
    expect(captureErrorKey("capture-panel-failed")).toBe("panelOpenFailed");
    expect(captureErrorKey("capture-library-failed")).toBe("libraryOpenFailed");
    expect(captureErrorKey("unexpected-browser-error")).toBe("screenCaptureFailed");
  });

  it("renders the same stored instant on different calendar days in different zones", () => {
    const instant = Date.parse("2026-10-29T00:30:00Z");
    expect(formatTimestamp(instant, "en-GB", "UTC")).toContain("29 Oct 2026");
    expect(formatTimestamp(instant, "en-GB", "America/Sao_Paulo")).toContain("28 Oct 2026");
    expect(formatTimestamp(instant, "pt-BR", "UTC")).toContain("29 de out. de 2026");
    expect(instant).toBe(Date.parse("2026-10-29T00:30:00Z"));
  });

  it("formats elapsed time as a number, not a time-zone-dependent wall clock", () => {
    expect(formatDuration(1_234_600, "en-US")).toContain("1,235");
    expect(formatDuration(1_234_600, "pt-BR")).toContain("1.235");
  });

  it("keeps small saved files visible and formats numbers with the chosen region", () => {
    expect(formatSize(30_278, "en-US")).toMatch(/30\s*kB/);
    expect(formatSize(1_250_000, "en-US")).toMatch(/1\.3\s*MB/);
    expect(formatSize(1_250_000, "pt-BR")).toMatch(/1,3\s*MB/);
  });
});

describe("the AI chip", () => {
  it("shows the provider's name for the model, and the id only where the list gives no name", () => {
    const named = { model: "claude-sonnet-5-5", modelName: "Claude Sonnet 5.5" };
    expect(chipText(named, "High")).toBe("Claude Sonnet 5.5 · High");
    expect(chipText(named)).toBe("Claude Sonnet 5.5");
    expect(chipText({ model: "llama-4-scout" }, "Low")).toBe("llama-4-scout · Low");
    expect(modelWithId(named)).toBe("Claude Sonnet 5.5 (claude-sonnet-5-5)");
    expect(modelWithId({ model: "llama-4-scout" })).toBe("llama-4-scout");
  });
});
