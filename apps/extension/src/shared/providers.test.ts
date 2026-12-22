import { expect, it } from "vitest";
import { googleStartModel } from "./providers.ts";

it("starts a Google key on the newest numbered Flash model", () => {
  expect(
    googleStartModel([
      "gemini-3.1-pro-preview",
      "gemini-3.9-flash",
      "gemini-3.10-flash-lite",
      "gemini-10-flash",
      "gemini-flash-latest",
      "gemini-10-flash-image",
    ]),
  ).toBe("gemini-10-flash");
  expect(googleStartModel(["gemini-pro-latest", "gemini-flash-latest"])).toBe(
    "gemini-flash-latest",
  );
  expect(googleStartModel(["gemma-4-31b"])).toBe("gemma-4-31b");
  expect(googleStartModel([])).toBeUndefined();
});
