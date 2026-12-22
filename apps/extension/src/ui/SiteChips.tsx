import { Icon } from "./Icon.tsx";

/** The sites a plan or a request uses, one chip each. */
export function SiteChips({ origins }: { origins: readonly string[] }) {
  return (
    <ul className="chip-list">
      {origins.map((origin) => (
        <li key={origin} className="site-chip">
          <Icon name="globe" size={16} />
          <span>{new URL(origin).host}</span>
        </li>
      ))}
    </ul>
  );
}
