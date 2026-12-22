import { useEffect, useState } from "react";
import type { Recording } from "../shared/protocol.ts";

export function recordingFragment(
  recording: Pick<Recording, "id" | "title">,
  section?: "voice",
): string {
  const slug =
    recording.title
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "recording";
  return `#recording/${slug}~${recording.id}${section ? `/${section}` : ""}`;
}

export function recordingId(fragment: string): string | null {
  return (
    /^#(?:recording|result)\/[^/]*~([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/voice)?$/i.exec(
      fragment,
    )?.[1] ?? null
  );
}

export function libraryUrl(fragment = "#recordings"): string {
  return `${chrome.runtime.getURL("library.html")}${fragment}`;
}

export function useFragment(): string {
  const [fragment, setFragment] = useState(location.hash);
  useEffect(() => {
    const changed = () => setFragment(location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  return fragment;
}
