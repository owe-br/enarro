/** A caption editor's clock: minutes, seconds and tenths in the person's number format (0:04,2). */
export function clockText(ms: number, locale: string): string {
  const tenths = Math.round(Math.max(0, ms) / 100);
  const seconds = new Intl.NumberFormat(locale, {
    minimumIntegerDigits: 2,
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
    useGrouping: false,
  }).format((tenths % 600) / 10);
  return `${Math.floor(tenths / 600)}:${seconds}`;
}

/**
 * What a person types in a time field: "4", "4,2", "4.25 s", "0:04,2" or "1:02.5".
 * Null for anything else, so the field can say so instead of guessing.
 */
export function parseClock(text: string): number | null {
  const match = /^\s*(?:(\d{1,3}):)?(\d+(?:[.,]\d+)?)\s*s?\s*$/i.exec(text);
  if (!match?.[2]) return null;
  const seconds = Number(match[2].replace(",", "."));
  if (match[1] !== undefined && seconds >= 60) return null;
  return Math.round((Number(match[1] ?? 0) * 60 + seconds) * 1000);
}
