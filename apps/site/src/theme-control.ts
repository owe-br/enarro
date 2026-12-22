// The Light, Dark and System choice. assets/theme.js (the kit's pre-paint file) has already painted
// the saved theme and started the page's one theme controller. This file only reveals the controls,
// sets the choice through that controller and keeps every copy of the control in step with it.
// Without this script the controls stay hidden: only a script can set a theme. It also closes the
// nav menus (native <details>) on a click outside, on Escape and when focus leaves them, which a
// <details> never does by itself.
import type { ThemeMode } from "@gusnips/react/theme";

const modes = ["light", "dark", "system"] as const satisfies readonly ThemeMode[];
const isMode = (value: string): value is ThemeMode => modes.some((mode) => mode === value);

const theme = window.__frontkitTheme;
const choices = document.querySelectorAll<HTMLElement>("[data-theme-choice]");

if (theme) {
  const show = (): void => {
    const { mode } = theme.getSnapshot();
    for (const choice of choices) {
      choice.dataset.mode = mode;
      for (const radio of choice.querySelectorAll<HTMLInputElement>("input[type=radio]"))
        radio.checked = radio.value === mode;
      // The nav button's accessible name carries the current choice, as the language button does.
      const name = choice.querySelector(".theme-name");
      if (name)
        name.textContent =
          choice.querySelector<HTMLInputElement>("input:checked")?.labels?.[0]?.textContent ?? "";
    }
  };

  for (const choice of choices) {
    choice.addEventListener("change", ({ target }) => {
      if (target instanceof HTMLInputElement && isMode(target.value)) theme.setMode(target.value);
    });
    choice.hidden = false;
  }
  theme.subscribe(show);
  show();
}

for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.menu")) {
  menu.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget instanceof Node && !menu.contains(relatedTarget)) menu.open = false;
  });
}
document.addEventListener("click", ({ target }) => {
  for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.menu[open]"))
    if (!(target instanceof Node && menu.contains(target))) menu.open = false;
});
document.addEventListener("keydown", ({ key }) => {
  if (key !== "Escape") return;
  const menu = document.querySelector<HTMLDetailsElement>("details.menu[open]");
  if (!menu) return;
  menu.open = false;
  menu.querySelector("summary")?.focus();
});
