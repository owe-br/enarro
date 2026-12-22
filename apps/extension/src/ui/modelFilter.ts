import type { SignInModel } from "../shared/sign-in.ts";

const QUICK_MODEL_COUNT = 3;

/** Keep the chosen model visible, then use the provider's order for the other quick choices. */
export function quickModels(models: readonly SignInModel[], chosen?: SignInModel): SignInModel[] {
  if (!chosen) return models.slice(0, QUICK_MODEL_COUNT);
  return [
    models.find(({ id }) => id === chosen.id) ?? chosen,
    ...models.filter(({ id }) => id !== chosen.id).slice(0, QUICK_MODEL_COUNT - 1),
  ];
}

/**
 * The most rows the picker draws. OpenRouter lists hundreds and a local server lists whatever is
 * installed. ponytail: a flat cap, not a windowed list. The 51st match is reachable by typing,
 * never by scrolling; window the list if a provider ever ships thousands.
 */
const MODEL_ROW_CAP = 50;

export interface NarrowedModels {
  shown: SignInModel[];
  /** Matches the cap left out, said in a line, never dropped silently. */
  hidden: number;
  /** Matches before the cap, so "nothing matched" differs from "capped". */
  matched: number;
}

/**
 * Every typed word must appear in the model's name or id, so "sonnet 5", "claude-sonnet" and
 * "Sonnet" all find claude-sonnet-5.
 */
export function narrowModels(
  models: readonly SignInModel[],
  query: string,
  cap = MODEL_ROW_CAP,
): NarrowedModels {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched = words.length
    ? models.filter((model) => {
        const id = model.id.toLowerCase();
        const name = (model.name ?? "").toLowerCase();
        return words.every((word) => id.includes(word) || name.includes(word));
      })
    : [...models];
  return {
    shown: matched.slice(0, cap),
    hidden: Math.max(0, matched.length - cap),
    matched: matched.length,
  };
}
