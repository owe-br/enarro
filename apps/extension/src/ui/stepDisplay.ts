const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** A plan step stays intact for execution. Only the panel reads a leading "Title: instructions". */
export function stepDisplay(text: string) {
  // Older plans have no title. Prefer the first sentence, or stop at the site in a long one.
  const [first] = text.split(/[.!?;:]\s+|\n/u, 1);
  const words = (first || text).trim().split(/\s+/u);
  let label = "";
  for (const [index, word] of words.entries()) {
    const site = /^https?:\/\//iu.test(word) ? URL.parse(word)?.host : undefined;
    if (index) label += " ";
    label += site?.replace(/^www\./iu, "") ?? word;
    if (site && index > 0 && words.length > 7) break;
    if (index + 1 === 7 && words.length > 10) {
      label += "…";
      break;
    }
  }
  // A pasted identifier can take up the entire panel even when it's only one word.
  let title = label;
  if (label.length > 72) {
    const chars = Array.from(graphemes.segment(label), ({ segment }) => segment);
    if (chars.length > 72) title = `${chars.slice(0, 71).join("")}…`;
  }
  const detail = text.startsWith(`${title}: `) ? text.slice(title.length + 2) : text;
  return { title, detail: detail === title ? "" : detail };
}
