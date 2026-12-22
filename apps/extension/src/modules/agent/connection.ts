import {
  type AiSettings,
  ConnectionSchema,
  connectionSecrets,
  KeyConnectionSchema,
  ProviderSchema,
  type Connection,
  type Credential,
  type Effort,
  type KeyConnectionDraft,
  type ProviderSettings,
  type SignInConnection,
} from "../../shared/agent.ts";
import {
  editableAddress,
  PROVIDER_IDS,
  type ProviderId,
  type SignInProviderId,
} from "../../shared/providers.ts";
import type { SignInModel } from "../../shared/sign-in.ts";
import { slot, type Area } from "../../lib/slot.ts";

/**
 * A provider's own saved connection, with the slot's rules: a key stays for the browser session
 * unless the person remembers it, and a sign-in stays on this device until Sign out.
 */
function slotOf(provider: ProviderId) {
  return slot(
    `enarro-provider:${provider}`,
    ConnectionSchema.refine((connection) => connection.provider === provider),
  );
}

/** The provider new recordings use. Only a name, so it lives on this device whatever the slot does. */
const ACTIVE_KEY = "enarro-active-provider";

/** A new model, with the list's name for it. A name left undefined clears the old model's. */
interface ModelChoice {
  model: string;
  modelName: string | undefined;
}

interface Saved {
  value: Connection;
  area: Area;
}

async function pointer(): Promise<ProviderId | null> {
  const values: Record<string, unknown> = await chrome.storage.local.get(ACTIVE_KEY);
  return ProviderSchema.safeParse(values[ACTIVE_KEY]).data ?? null;
}

// ponytail: one read per provider (20 slots). Cheap for chrome.storage; read both areas in one
// get() each if the provider list grows by an order of magnitude.
async function savedAll(): Promise<Saved[]> {
  const found = await Promise.all(PROVIDER_IDS.map((provider) => slotOf(provider).read()));
  return found.filter((item) => item !== null);
}

/**
 * The connection new recordings use. None once it is removed, or gone with the browser session:
 * the person picks the next one, nothing picks it for them.
 */
export async function getConnection(): Promise<Connection | null> {
  const pointed = await pointer();
  return pointed ? await savedConnection(pointed) : null;
}

export async function savedConnection(provider: ProviderId): Promise<Connection | null> {
  return (await slotOf(provider).read())?.value ?? null;
}

export async function storedSignIn(provider: SignInProviderId): Promise<SignInConnection | null> {
  const connection = await savedConnection(provider);
  return connection && "credential" in connection ? connection : null;
}

/** What a page may see of one connection: never the key or the tokens. */
function settingsOf({ value: connection, area }: Saved): ProviderSettings {
  const shared = {
    provider: connection.provider,
    model: connection.model,
    ...(connection.modelName ? { modelName: connection.modelName } : {}),
    ...(connection.effort ? { effort: connection.effort } : {}),
    remembered: area === "local",
  };
  if ("credential" in connection) {
    const account = connection.credential?.account;
    return {
      ...shared,
      hasKey: false,
      signedIn: connection.credential !== null,
      ...(account ? { account } : {}),
    };
  }
  return {
    ...shared,
    ...(connection.baseUrl ? { baseUrl: connection.baseUrl } : {}),
    hasKey: connection.apiKey !== "",
  };
}

export async function connectionSettings(provider: ProviderId): Promise<ProviderSettings | null> {
  const found = await slotOf(provider).read();
  return found && settingsOf(found);
}

/** Every saved AI, in the provider list's order, and the one new recordings use. */
export async function aiSettings(): Promise<AiSettings> {
  const [saved, pointed] = await Promise.all([savedAll(), pointer()]);
  return {
    active: saved.some((item) => item.value.provider === pointed) ? pointed : null,
    saved: saved.map(settingsOf),
  };
}

/** Every key and token saved for any provider, in use or not. */
export async function savedSecrets(): Promise<string[]> {
  return (await savedAll()).flatMap((item) => connectionSecrets(item.value));
}

async function pointAt(provider: ProviderId): Promise<void> {
  await chrome.storage.local.set({ [ACTIVE_KEY]: provider });
}

/**
 * A new key or sign-in for the same provider keeps the effort the person chose, and the model's
 * name while the model stays the same.
 */
async function kept(
  provider: ProviderId,
  model: string,
): Promise<{ effort?: Effort; modelName?: string }> {
  const saved = await savedConnection(provider);
  return {
    ...(saved?.effort ? { effort: saved.effort } : {}),
    ...(saved?.modelName && saved.model === model ? { modelName: saved.modelName } : {}),
  };
}

/** Keep the saved key when a draft leaves it out for the same address. */
async function keptKey(draft: KeyConnectionDraft): Promise<string> {
  const saved = await savedConnection(draft.provider);
  if (!saved || "credential" in saved) return "";
  if (editableAddress(draft.provider) && saved.baseUrl !== draft.baseUrl) return "";
  return saved.apiKey;
}

/** Saves a key provider in its own slot, next to the others, and puts it in use. */
export async function saveConnection(raw: KeyConnectionDraft, remember: boolean): Promise<void> {
  const apiKey = raw.apiKey ?? (await keptKey(raw));
  const connection = KeyConnectionSchema.parse({
    ...(await kept(raw.provider, raw.model)),
    ...raw,
    apiKey,
  });
  await slotOf(connection.provider).save(connection, remember);
  await pointAt(connection.provider);
}

/** A sign-in replaces that provider's earlier one only, stays on this device and goes in use. */
export async function saveSignIn(connection: SignInConnection): Promise<void> {
  await slotOf(connection.provider).save(
    { ...(await kept(connection.provider, connection.model)), ...connection },
    true,
  );
  await pointAt(connection.provider);
}

// A selection and a token renewal can finish together. Serialize the short read/replace
// operations in the background worker so neither can put back the other one's old value.
let edits = Promise.resolve();
function editSaved(
  provider: ProviderId,
  change: (current: Connection) => Connection | null,
): Promise<boolean> {
  const edited = edits.then(async () => {
    const own = slotOf(provider);
    const found = await own.read();
    if (!found) return false;
    const next = change(found.value);
    if (!next) return false;
    await own.replace(ConnectionSchema.parse(next), found.area);
    return true;
  });
  edits = edited.then(
    () => undefined,
    () => undefined,
  );
  return edited;
}

/** A renewed token, a cleared one or a model verified against the signed-in account's list. */
export function updateSignIn(
  provider: SignInProviderId,
  patch: { credential: Credential | null } | ModelChoice,
): Promise<boolean> {
  return editSaved(provider, (value) => ("credential" in value ? { ...value, ...patch } : null));
}

/** A key provider's model or any provider's effort. Null restores the default effort. */
export function updateConnection(
  provider: ProviderId,
  patch: ModelChoice | { effort: Effort | null },
): Promise<boolean> {
  return editSaved(provider, (value) => {
    if ("model" in patch) return "credential" in value ? null : { ...value, ...patch };
    return { ...value, effort: patch.effort ?? undefined };
  });
}

/** Name the saved model from the provider's live list. True when pages need to read it again. */
export function nameSavedModel(provider: ProviderId, listed: SignInModel[]): Promise<boolean> {
  return editSaved(provider, (value) => {
    const modelName = listed.find((item) => item.id === value.model)?.name || undefined;
    return modelName === value.modelName ? null : { ...value, modelName };
  });
}

/** Put a saved AI in use for the next call. False when nothing is saved for it. */
export async function switchConnection(
  provider: ProviderId,
  check?: (connection: Connection) => Promise<void>,
): Promise<boolean> {
  const selected = await savedConnection(provider);
  if (!selected || ("credential" in selected && !selected.credential)) return false;
  await check?.(selected);
  await pointAt(provider);
  return true;
}

export async function forgetConnection(provider: ProviderId): Promise<void> {
  await slotOf(provider).forget();
  if ((await pointer()) === provider) await chrome.storage.local.remove(ACTIVE_KEY);
}

/**
 * Before several AIs, one slot held the only one. This moves it to its provider's slot, in the
 * same area, puts it in use and deletes the old slot. Run once, when Chrome updates Enarro.
 */
export async function moveSingleConnection(): Promise<void> {
  const single = slot("enarro-provider", ConnectionSchema);
  const found = await single.read();
  if (found) {
    const { provider } = found.value;
    const own = slotOf(provider);
    // A connection saved in the new shape already is newer than the old one.
    if (!(await own.read())) await own.save(found.value, found.area === "local");
    if (!(await pointer())) await pointAt(provider);
  }
  await single.forget();
}
