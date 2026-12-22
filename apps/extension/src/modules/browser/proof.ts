import type { JournalEntry, Recording } from "../../shared/protocol";
import { fixtureCredential } from "./credentials";
import { createProofDriver } from "./driver";
import { createJournal } from "./journal";
import type { PageSnapshot } from "@enarro/shared";
import { ProofError } from "./safety";

export { prepareBrowser, releaseBrowser } from "./driver";

interface ProofOptions {
  signal: AbortSignal;
  onEntry: (entry: JournalEntry) => Promise<void>;
}

function control(
  snapshot: PageSnapshot,
  name: string,
  kind: "click" | "password",
  role?: string,
): string {
  const matches = snapshot.controls.filter(
    (item) =>
      item.name.replace(/\s+/g, " ").trim() === name &&
      item.kind === kind &&
      (role === undefined || item.role === role),
  );
  if (matches.length !== 1 || !matches[0]) throw new ProofError("control");
  return matches[0].ref;
}

export async function runFixtureProof(recording: Recording, options: ProofOptions): Promise<void> {
  if (recording.source !== "tab" || recording.tabId === null || recording.status !== "recording")
    throw new ProofError("owner");
  const driver = createProofDriver(recording.id, recording.tabId, options.signal);
  const { credentials, reference } = fixtureCredential(recording.id);
  const clear = () => credentials.clear();
  driver.signal.addEventListener("abort", clear, { once: true });

  const { step } = createJournal(recording, options.onEntry, () => driver.url);

  try {
    const start = await step("inspect", "Inspect the start page", () => driver.snapshot("/start"));
    await step(
      "click",
      "Open the details page",
      () => driver.click(control(start, "Start the walkthrough", "click", "link")),
      { point: (point) => point },
    );
    await step("navigate", "Wait for the details page", () => driver.waitForPath("/details"));
    const details = await step("inspect", "Inspect the details page", () =>
      driver.snapshot("/details"),
    );
    await step("credential", "Fill the test password", () =>
      driver.fillCredential(control(details, "Test password", "password"), credentials, reference),
    );
    await step(
      "click",
      "Send the test note",
      async () => {
        const filledDetails = await driver.snapshot("/details");
        return driver.click(control(filledDetails, "Send test note", "click", "button"));
      },
      { point: (point) => point },
    );
    await step("navigate", "Wait for the sent note", () => driver.waitForPath("/done"));
    const done = await step("inspect", "Inspect the sent note", () => driver.snapshot("/done"));
    await step(
      "click",
      "Show the result",
      () => driver.click(control(done, "Show result", "click", "link")),
      { point: (point) => point },
    );
    await step("navigate", "Wait for the result page", () => driver.waitForPath("/finish"));
    await step("inspect", "Inspect the result page", () => driver.snapshot("/finish"));
  } finally {
    driver.signal.removeEventListener("abort", clear);
    clear();
  }
}
