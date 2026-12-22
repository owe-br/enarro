import { PROOF_ORIGIN } from "../../shared/protocol";
import { RUN_WALL_MS } from "../agent/budget.ts";
import { browserPage } from "./snapshot-script";
import {
  approvedOrigins,
  assertFilled,
  bounded,
  checkSignal,
  currentBrowserTab,
  FillResultSchema,
  ProofError,
  scriptResult,
} from "./safety";

export type CredentialRef = symbol;
/** The longest a password stays in memory, counted from Start: as long as a run can last. */
export const MAX_CREDENTIAL_MS = RUN_WALL_MS;

interface FillTarget {
  recordingId: string;
  tabId: number;
  documentId: string;
  ref: string;
  requireHostPermission: boolean;
  /** The account the password is for, typed into the form's account field when it differs. */
  account?: string;
}

export class RunCredentials {
  readonly #secrets = new Map<CredentialRef, { value: string; expiresAt: number }>();
  readonly #origin: string;
  #closed = false;

  constructor(
    readonly recordingId: string,
    origin: string,
  ) {
    const approved = approvedOrigins([origin])[0];
    if (!recordingId || !approved) throw new ProofError("credential");
    this.#origin = approved;
  }

  add(value: string, lifetimeMs = 30_000): CredentialRef {
    if (
      this.#closed ||
      typeof value !== "string" ||
      !value ||
      value.length > 10_000 ||
      !Number.isFinite(lifetimeMs) ||
      lifetimeMs <= 0 ||
      lifetimeMs > MAX_CREDENTIAL_MS
    )
      throw new ProofError("credential");
    const ref = Symbol("run credential");
    this.#secrets.set(ref, { value, expiresAt: Date.now() + lifetimeMs });
    return ref;
  }

  /** Whether this reference can still fill: nothing was typed with it yet. */
  has(reference: CredentialRef): boolean {
    return this.#secrets.has(reference);
  }

  clear(): void {
    this.#closed = true;
    this.#secrets.clear();
  }

  async fillPassword(
    reference: CredentialRef,
    target: FillTarget,
    signal: AbortSignal,
  ): Promise<void> {
    checkSignal(signal);
    if (this.#closed || target.recordingId !== this.recordingId) throw new ProofError("credential");
    await currentBrowserTab(target.tabId, [this.#origin], signal, target.requireHostPermission);
    checkSignal(signal);
    const secret = this.#secrets.get(reference);
    // Only this operation reads the secret. The reference is spent unless the page refused the
    // fill before typing.
    let refused = false;
    try {
      if (!secret || Date.now() >= secret.expiresAt) throw new ProofError("credential");
      const raw: unknown = await bounded(() => {
        checkSignal(signal);
        return chrome.scripting.executeScript({
          target: { tabId: target.tabId, documentIds: [target.documentId] },
          world: "ISOLATED",
          func: browserPage,
          args: [
            {
              kind: "password",
              origin: this.#origin,
              ref: target.ref,
              secret: secret.value,
              ...(target.account ? { account: target.account } : {}),
            },
          ],
        });
      }, signal);
      assertFilled(scriptResult(raw, FillResultSchema), target.documentId);
    } catch (error) {
      refused = error instanceof ProofError && error.notSent !== undefined;
      throw error;
    } finally {
      if (!refused) this.#secrets.delete(reference);
    }
    await currentBrowserTab(target.tabId, [this.#origin], signal, target.requireHostPermission);
  }
}

export function fixtureCredential(recordingId: string): {
  credentials: RunCredentials;
  reference: CredentialRef;
} {
  const credentials = new RunCredentials(recordingId, PROOF_ORIGIN);
  return { credentials, reference: credentials.add("not-a-real-password") };
}
