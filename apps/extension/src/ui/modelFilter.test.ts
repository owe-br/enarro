import { describe, expect, it } from "vitest";
import { narrowModels, quickModels } from "./modelFilter.ts";

const MODELS = [
  { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
  { id: "claude-haiku-5" },
  { id: "gpt-5.5", name: "GPT-5.5" },
];

describe("narrowModels", () => {
  it("keeps every model for an empty query", () => {
    expect(narrowModels(MODELS, "  ")).toEqual({ shown: MODELS, hidden: 0, matched: 3 });
  });

  it("needs every word in the name or the id, in any case", () => {
    expect(narrowModels(MODELS, "SONNET 5").shown.map((model) => model.id)).toEqual([
      "claude-sonnet-5",
    ]);
    expect(narrowModels(MODELS, "claude 5").matched).toBe(2);
    expect(narrowModels(MODELS, "gemini").matched).toBe(0);
  });

  it("caps the rows and counts the rest", () => {
    expect(narrowModels(MODELS, "", 2)).toEqual({
      shown: MODELS.slice(0, 2),
      hidden: 1,
      matched: 3,
    });
  });
});

describe("quick models", () => {
  const extra = { id: "model-4", name: "Model four" };
  const catalog = [...MODELS, extra];

  it("puts the current model first, then two in the provider's order", () => {
    expect(quickModels(catalog, { id: extra.id })).toEqual([extra, ...MODELS.slice(0, 2)]);
    expect(quickModels(catalog)).toEqual(MODELS);
  });

  it("keeps a saved model visible even when the provider no longer lists it", () => {
    const saved = { id: "saved-model", name: "Saved model" };
    expect(quickModels(catalog, saved)).toEqual([saved, ...MODELS.slice(0, 2)]);
  });

  it("does not fill out a short list with invented models", () => {
    expect(quickModels(catalog.slice(0, 2))).toEqual(catalog.slice(0, 2));
    expect(quickModels([])).toEqual([]);
  });
});
