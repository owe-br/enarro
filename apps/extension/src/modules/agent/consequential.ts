// ponytail: a short word list, not a classifier. It only has to catch the common button names for
// paying, buying, deleting, sending, publishing and granting access in English, Portuguese and
// Spanish; a missed name is still covered by the prompt rule, and a wrong hit costs one Allow.
// Accept, confirm, submit and continue stay out: cookie banners and plain forms use them all day.

/** Words that commit something wherever they appear in a control's name. */
const VERBS = [
  // English
  "pay",
  "buy",
  "purchase",
  "place order",
  "place your order",
  "checkout",
  "delete",
  "remove",
  "erase",
  "send",
  "publish",
  "transfer",
  "authorize",
  "authorise",
  "grant",
  // Portuguese
  "pagar",
  "comprar",
  "finalizar compra",
  "finalizar pedido",
  "fazer pedido",
  "excluir",
  "apagar",
  "deletar",
  "remover",
  "enviar",
  "postar",
  "publicar",
  "transferir",
  "autorizar",
  "conceder",
  // Spanish (pagar, comprar, enviar, publicar, transferir, autorizar and conceder are above)
  "realizar pedido",
  "tramitar pedido",
  "eliminar",
  "borrar",
  "quitar",
];
/** "Post" is also a noun ("New post"), so it counts only as the first word: "Post", "Post reply". */
const LEADING = ["post"];
/** "Allow" alone grants an app access; "Allow all" and "Allow selection" are cookie banners. */
const WHOLE = ["allow", "allow access", "permitir", "permitir acesso", "permitir acceso"];

function words(list: readonly string[]): string {
  return list.map((phrase) => phrase.replace(/ /g, "\\s+")).join("|");
}
const ANYWHERE = new RegExp(`\\b(?:${words(VERBS)})\\b`);
const FIRST = new RegExp(`^(?:${words(LEADING)})\\b`);
const ONLY = new RegExp(`^(?:${words(WHOLE)})$`);

/** Lower case, without accents or punctuation at the ends: "Excluir conta!" reads "excluir conta". */
function plain(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/**
 * Whether clicking a control with this accessible name may pay, buy, delete, send, publish or grant
 * access. Anything about cookies is a consent banner, not a consequence.
 */
export function isConsequential(name: string): boolean {
  const text = plain(name);
  if (!text || /\bcookies?\b/.test(text)) return false;
  return ANYWHERE.test(text) || FIRST.test(text) || ONLY.test(text);
}
