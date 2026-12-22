// TabRunner's key map (MIT): a named key or any single character, plus modifier bits.

/** A key name resolved to its CDP event fields. */
export interface KeySpec {
  key: string;
  code: string;
  vkc: number;
  text?: string;
}

const KEY_MAP: Record<string, KeySpec> = {
  enter: { key: "Enter", code: "Enter", vkc: 13, text: "\r" },
  escape: { key: "Escape", code: "Escape", vkc: 27 },
  tab: { key: "Tab", code: "Tab", vkc: 9, text: "\t" },
  backspace: { key: "Backspace", code: "Backspace", vkc: 8 },
  delete: { key: "Delete", code: "Delete", vkc: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vkc: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vkc: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vkc: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vkc: 39 },
  pageup: { key: "PageUp", code: "PageUp", vkc: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vkc: 34 },
  home: { key: "Home", code: "Home", vkc: 36 },
  end: { key: "End", code: "End", vkc: 35 },
  space: { key: " ", code: "Space", vkc: 32, text: " " },
};

/** The named keys, for the tool description. */
export const KEY_NAMES = Object.values(KEY_MAP).map(({ key }) => (key === " " ? "Space" : key));
/** Mod is Command on a Mac and Control elsewhere. */
export const MODIFIERS = ["Mod", "Control", "Alt", "Shift", "Meta"] as const;
export type Modifier = (typeof MODIFIERS)[number];

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;
/**
 * On a Mac the app menu, not the page, turns Command+A and the rest into edits, so a key event
 * alone does nothing. Chrome runs these when the key event names them.
 */
const MAC_EDITS: Record<string, string> = { a: "selectAll", c: "copy", x: "cut", z: "undo" };
const BITS: Record<Exclude<Modifier, "Mod">, number> = {
  Alt: ALT,
  Control: CTRL,
  Meta: META,
  Shift: SHIFT,
};

/** A named key or one character, or undefined for anything else. */
export function resolveKey(key: string): KeySpec | undefined {
  const named = KEY_MAP[key.toLowerCase()];
  if (named) return named;
  // One character: one code point, so an emoji counts as one and "ab" does not.
  const point = key.codePointAt(0);
  if (point === undefined || String.fromCodePoint(point) !== key) return undefined;
  const upper = key.toUpperCase();
  const code = /[a-z]/i.test(key) ? `Key${upper}` : /[0-9]/.test(key) ? `Digit${key}` : "";
  return { key, code, vkc: upper.charCodeAt(0), text: key };
}

/**
 * The CDP keyDown and keyUp for one press. A chord with Control, Alt or Meta is a shortcut, so it
 * carries no text: Chrome would type the character instead of firing the shortcut.
 */
export function keyEvents(
  spec: KeySpec,
  modifiers: readonly Modifier[],
  mac: boolean,
): [Record<string, unknown>, Record<string, unknown>] {
  let bits = 0;
  for (const name of modifiers) bits |= name === "Mod" ? (mac ? META : CTRL) : BITS[name];
  const shifted = (bits & SHIFT) !== 0;
  const accelerated = (bits & ~SHIFT) !== 0;
  const text = accelerated ? undefined : shifted && spec.text ? spec.text.toUpperCase() : spec.text;
  let edit: string | undefined;
  if (mac && (bits & ~SHIFT) === META) {
    const letter = spec.key.toLowerCase();
    edit = letter === "z" && shifted ? "redo" : MAC_EDITS[letter];
  }
  const event = {
    key: shifted && spec.key.length === 1 ? spec.key.toUpperCase() : spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vkc,
    modifiers: bits,
  };
  return [
    { type: "keyDown", ...event, ...(text ? { text } : {}), ...(edit ? { commands: [edit] } : {}) },
    { type: "keyUp", ...event },
  ];
}
