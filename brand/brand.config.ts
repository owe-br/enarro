/**
 * Generator-facing brand config for enarro.owe.com.br.
 *
 * The masters live beside this file:
 *   - icon.svg: the mark (four viewfinder corner brackets around the red tally dot).
 *   - logo.svg: the lockup (the mark and "Enarro" in Schibsted Grotesk Bold).
 *   - fonts/:   static Schibsted Grotesk instances for the share cards and the lockup. resvg
 *               cannot read the woff2 the apps ship.
 *
 * Shared colors live in packages/ui/src/tokens.css. Installed icon masters retain
 * their original tile; transparent in-product marks are derived from mark.svg.
 * Edit the masters or copy here, then run `bun run icons`.
 */
export const BRAND = {
  name: "Enarro",
  tagline:
    "You describe the video. Enarro plans the steps, drives your browser and records it while you approve each click.",
  domain: "enarro.owe.com.br",
  /**
   * One site share card per language. `title` must be the site's own home heading in that
   * language (home.heading in apps/site/src/locales) and `subtitle` one sentence of its home.intro:
   * the generator stops when either differs. `example` labels the drawn panel.
   */
  cards: {
    en: {
      title: "You describe the video. Enarro records it.",
      subtitle:
        "It plans the steps, drives your browser and records the tab. You approve the plan once.",
      example: "Example",
    },
    "pt-BR": {
      title: "Você descreve o vídeo. O Enarro grava.",
      subtitle:
        "Ele planeja os passos, usa o seu navegador e grava a aba. Você aprova o plano uma vez.",
      example: "Exemplo",
    },
    es: {
      title: "Tú describes el vídeo. Enarro lo graba.",
      subtitle:
        "Planea los pasos, usa tu navegador y graba la pestaña. Apruebas el plan una sola vez.",
      example: "Ejemplo",
    },
  },
} as const;
