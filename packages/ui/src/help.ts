/**
 * The Help link in the site's top bar. The pages live on featury, our sister product, and exist
 * only in Portuguese, so the link shows only to people reading in Portuguese.
 */
export const HELP = { url: "https://help.featury.app/olhary/enarro", locale: "pt-BR" } as const;

/** A public widget key. It works only on this origin, and has visit counting, browser errors,
 * check-ins and the floating button off. */
const ORIGIN = "https://enarro.owe.com.br";
const KEY = "fpk_f--eiDJ9o7mlwKIhipI1l8eAzWAwej6s";

let loaded = false;

/**
 * Loads featury's script once, on the production origin only. It opens the help in a panel beside
 * the `data-featury-open` link. Until it loads, or if it is blocked, the link goes to the help
 * center. Pinned to one version with its integrity hash, so the site runs the file we reviewed.
 */
export function loadHelp(): void {
  if (window.location.origin !== ORIGIN || loaded) return;
  loaded = true;
  const script = document.createElement("script");
  script.async = true;
  script.src = "https://widget.featury.app/v1/loader/0.3.17.js";
  script.integrity = "sha384-+jLst5n4zwy/0LAA4E5CpuWFP1CUfeHK1y9a7aya+khL3oXmjN7f0HCDb6LkzHZz";
  script.crossOrigin = "anonymous";
  script.dataset.key = KEY;
  script.dataset.api = "https://widget.featury.app";
  document.head.append(script);
}
