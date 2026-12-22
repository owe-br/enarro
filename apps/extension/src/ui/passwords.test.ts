import { describe, expect, it } from "vitest";
import { RunPasswordsSchema } from "../shared/agent.ts";
import {
  filledPasswords,
  nextPasswordSite,
  passwordRows,
  rememberedPasswords,
  siteLabel,
} from "./passwords.ts";

const app = "https://app.example";
const instagram = "https://www.instagram.com";
const many = Array.from({ length: 6 }, (_, index) => `https://site${index + 1}.example`);

describe("passwords on the start panel", () => {
  it("gives each site of a small plan its own field, keeping what was typed", () => {
    const rows = passwordRows([app, instagram], [{ origin: instagram, password: "secret" }]);
    expect(rows).toEqual([
      { origin: app, password: "" },
      { origin: instagram, password: "secret" },
    ]);
    // A site that left the plan drops out with its password.
    expect(passwordRows([app], rows)).toEqual([{ origin: app, password: "" }]);
  });

  it("starts a plan with many sites on one row, and adds rows up to four", () => {
    let rows = passwordRows(many, []);
    expect(rows).toEqual([{ origin: many[0], password: "" }]);
    for (const expected of many.slice(1, 4)) {
      const next = nextPasswordSite(many, rows);
      expect(next).toBe(expected);
      rows = [...rows, { origin: next ?? "", password: "" }];
    }
    expect(nextPasswordSite(many, rows)).toBeNull();
  });

  it("sends only the filled passwords, one per site, as the start message expects", () => {
    const sent = filledPasswords([
      { origin: app, password: "one" },
      { origin: instagram, password: "" },
      { origin: app, password: "again" },
      { origin: many[0] ?? "", password: " spaced " },
    ]);
    expect(sent).toEqual([
      { origin: app, password: "one" },
      { origin: many[0], password: " spaced " },
    ]);
    expect(RunPasswordsSchema.safeParse(sent).success).toBe(true);
    expect(filledPasswords(passwordRows([app, instagram], []))).toEqual([]);
  });

  it("names an https site by its host, and shows http:// in front of any other", () => {
    expect(siteLabel("https://app.example.com")).toBe("app.example.com");
    expect(siteLabel("http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("saves only the filled passwords whose row says to remember them, and sends none of the flag", () => {
    const rows = [
      { origin: app, password: "kept", remember: true },
      { origin: instagram, password: "this-run-only" },
      { origin: "https://empty.example", password: "", remember: true },
    ];
    expect(rememberedPasswords(rows)).toEqual([{ origin: app, password: "kept" }]);
    // Start's own message is strict: the flag never reaches it.
    expect(RunPasswordsSchema.safeParse(filledPasswords(rows)).success).toBe(true);
  });
});
