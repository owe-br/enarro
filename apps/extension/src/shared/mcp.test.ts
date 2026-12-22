import { describe, expect, it } from "vitest";
import { appLabel } from "./mcp.ts";

describe("appLabel", () => {
  it("names the AI apps people use by their real names", () => {
    expect(appLabel("claude-code")).toBe("Claude Code");
    expect(appLabel("cursor-vscode")).toBe("Cursor");
    expect(appLabel("codex-mcp-client")).toBe("Codex");
  });

  it("keeps a name written for people", () => {
    expect(appLabel("Visual Studio Code")).toBe("Visual Studio Code");
    expect(appLabel("Claude Code")).toBe("Claude Code");
  });

  it("turns another machine name into words", () => {
    expect(appLabel("gemini-cli-mcp-client")).toBe("Gemini CLI");
    expect(appLabel("windsurf-client")).toBe("Windsurf");
    expect(appLabel("zed")).toBe("Zed");
  });

  it("leaves no name to the caller", () => {
    expect(appLabel(undefined)).toBeUndefined();
    expect(appLabel("  ")).toBeUndefined();
  });
});
