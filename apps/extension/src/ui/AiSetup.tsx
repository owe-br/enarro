import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import {
  AiSettingsSchema,
  connectionOrigin,
  type AiSettings,
  type Effort,
  KeyConnectionDraftSchema,
  KeyConnectionSchema,
  ProviderSettingsSchema,
  type ProviderSettings,
} from "../shared/agent.ts";
import {
  editableAddress,
  isSignInProvider,
  KEY_PROVIDER_IDS,
  needsKey,
  presetBaseUrl,
  PROVIDER_IDS,
  PROVIDERS,
  providerKind,
  SIGN_IN_PROVIDER_IDS,
  takesEffort,
  validEndpoint,
  type KeyProviderId,
  type ProviderId,
  type SignInProviderId,
} from "../shared/providers.ts";
import {
  signInPermissions,
  SignInModelSchema,
  SignInStateSchema,
  type SignInFailure,
  type SignInModel,
  type SignInState,
} from "../shared/sign-in.ts";
import { request } from "../shared/request.ts";
import { originPermission } from "../modules/browser/safety.ts";
import { EffortField, selectSavedAi, startPlanSignIn } from "./EngineMenu.tsx";
import { modelWithId, providerName } from "./format.ts";
import { CopyButton } from "./CopyButton.tsx";
import { GoogleStart } from "./GoogleStart.tsx";
import { Icon } from "./Icon.tsx";
import { ModelPicker, type LiveModelOption } from "./ModelPicker.tsx";
import { ProviderMark } from "./ProviderMark.tsx";

/** One of the saved AIs, or a new one ("new"). */
type Way = "new" | ProviderId;

/** One provider list, in the order people reach for them: a plan they pay for comes first. */
const SECTIONS = [
  { label: "sectionSubscription", providers: SIGN_IN_PROVIDER_IDS },
  { label: "sectionApiKey", providers: KEY_PROVIDER_IDS.filter((id) => !editableAddress(id)) },
  { label: "sectionLocal", providers: KEY_PROVIDER_IDS.filter((id) => PROVIDERS[id].local) },
  { label: "sectionOther", providers: ["custom"] },
] as const satisfies readonly { label: string; providers: readonly ProviderId[] }[];

/** What the vendor's approval page will name, so it doesn't read as someone else's. */
const NOTES = {
  antigravity: "antigravityNote",
  opencode: "opencodeNote",
  chatgpt: "codexNote",
  claude: "claudeNote",
  "kimi-plan": "kimiNote",
  "xai-plan": "grokNote",
  meta: "metaNote",
  "github-copilot": "copilotNote",
} as const satisfies Record<SignInProviderId, string>;
const RISKS: Partial<Record<SignInProviderId, "antigravityRisk" | "claudeRisk">> = {
  antigravity: "antigravityRisk",
  claude: "claudeRisk",
};

const FAILURES = {
  denied: "failureDenied",
  expired: "failureExpired",
  interrupted: "failureInterrupted",
  network: "failureNetwork",
  "rate-limited": "failureRateLimited",
  busy: "failureBusy",
  setup: "failureSetup",
  failed: "failureFailed",
} as const satisfies Record<SignInFailure, string>;

export type Run = (
  name: string,
  work: () => Promise<string | null>,
  explain?: (code: string) => string | undefined,
) => Promise<boolean>;

/** Save the effort of a saved provider. The field itself shows the result. */
function chooseEffort(run: Run, provider: ProviderId, effort: Effort | null): void {
  void run("effort", async () => {
    await request(
      { target: "agent", type: "choose-effort", provider, effort },
      ProviderSettingsSchema,
    );
    return null;
  });
}

/**
 * Pick the AI that plans and drives recordings: one of the saved AIs (one per provider), or a
 * new one. Each saved AI is its own choice, so adding one never replaces another, and picking a
 * ready one puts it in use at once. The first one starts from a Google key, with every other
 * provider a press away.
 */
export function AiSetup({
  inline = false,
  adding = false,
  onReady,
}: {
  inline?: boolean;
  /** Open on "Add another AI", as the AI popover's link asks. */
  adding?: boolean;
  onReady?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const id = useId();
  const [ais, setAis] = useState<AiSettings | null>(null);
  const [signIn, setSignIn] = useState<SignInState>({ state: "idle" });
  const [picked, setPicked] = useState<Way | null>(adding ? "new" : null);
  const [chosen, setChosen] = useState<ProviderId | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The provider whose sign-in finishes in the background while the person is on its page.
  const waiting = useRef<SignInProviderId | null>(null);
  const ready = useRef(onReady);
  useEffect(() => {
    ready.current = onReady;
  });

  const read = useCallback(async () => {
    const [settings, status] = await Promise.allSettled([
      request({ target: "agent", type: "settings" }, AiSettingsSchema),
      request({ target: "provider", type: "status" }, SignInStateSchema),
    ]);
    const saved = settings.status === "fulfilled" ? settings.value.saved : null;
    if (settings.status === "fulfilled") setAis(settings.value);
    if (status.status === "fulfilled") {
      const next = status.value;
      setSignIn(next);
      // A sign-in in progress stays on screen through to its end, a failed one included.
      if (next.state === "waiting") {
        const { provider } = next;
        const known = saved?.some((item) => item.provider === provider) === true;
        setPicked((current) => current ?? (known ? provider : "new"));
        setChosen((current) => current ?? provider);
      }
      const waited = waiting.current;
      waiting.current = next.state === "waiting" ? next.provider : null;
      const done = saved?.find((item) => item.provider === waited);
      if (waited && next.state === "idle" && next.connected === waited && done?.signedIn) {
        // The new sign-in is in use now: its own choice shows checked.
        setPicked(null);
        setChosen(null);
        setNotice(t("aiSaved", { provider: PROVIDERS[waited].name }));
        await ready.current?.();
      }
    }
    if ([settings, status].some((result) => result.status === "rejected"))
      setProblem(t("aiReadFailed"));
  }, [t]);

  useEffect(() => {
    const timer = setTimeout(() => void read(), 0);
    const changed = (raw: unknown) => {
      if (z.object({ target: z.literal("ui") }).safeParse(raw).success) void read();
      return false;
    };
    chrome.runtime.onMessage.addListener(changed);
    return () => {
      clearTimeout(timer);
      chrome.runtime.onMessage.removeListener(changed);
    };
  }, [read]);

  const run: Run = async (name, work, explain) => {
    if (busy) return false;
    setBusy(name);
    setProblem(null);
    setNotice(null);
    try {
      setNotice(await work());
      await read();
      return true;
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      const explained = explain?.(code);
      if (explained) setProblem(explained);
      else if (code === "browser-permission") setProblem(t("aiPermissionDenied"));
      else if (code === "agent-already-active" || code === "provider-run-active")
        setProblem(t("aiLockedByRun"));
      else if (name === "sign-in") setProblem(p("signInFailed"));
      else setProblem(t("aiSaveFailed"));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const { saved, active, ownRunId } = ais ?? { saved: [], active: null };
  const savedFor = (target: ProviderId) => saved.find((item) => item.provider === target) ?? null;
  const usable = (settings: ProviderSettings) =>
    providerKind(settings) === "key" || settings.signedIn === true;

  /** What shows checked when the person has not picked: a sign-in on screen, then what is in use. */
  function current(): Way | null {
    if (signIn.state === "failed") return savedFor(signIn.provider) ? signIn.provider : "new";
    return active;
  }
  // A pick of an AI removed since then falls back. After Remove or Sign out the AI in use shows.
  const way: Way | null =
    picked === "new" || (picked !== null && savedFor(picked) !== null) ? picked : current();
  // The provider in the "Add another AI" list: the person's pick (or a sign-in in progress), or the
  // sign-in that failed. One already saved has its own choice above instead.
  const requested = chosen ?? (signIn.state === "failed" ? signIn.provider : null);
  const provider: ProviderId | "" = requested && !savedFor(requested) ? requested : "";
  const sections = SECTIONS.map((section) => ({
    ...section,
    providers: section.providers.filter((item) => !savedFor(item)),
  })).filter((section) => section.providers.length > 0);

  function pick(next: Way): void {
    setPicked(next);
    setProblem(null);
    setNotice(null);
    // An AI that is already set up takes over at once. A new one waits for Save or a finished
    // sign-in, and a signed-out plan for Sign in again.
    if (next !== "new") {
      const saved = savedFor(next);
      if (saved && usable(saved)) switchTo(next);
    }
  }

  function switchTo(target: ProviderId): void {
    void run("use", async () => {
      const selected = savedFor(target);
      if (!selected) throw new Error("agent-provider-required");
      await selectSavedAi(selected, ownRunId);
      await ready.current?.();
      return null;
    }).then(() => setPicked(null));
  }

  function choose(next: ProviderId): void {
    setChosen(next);
    setProblem(null);
    setNotice(null);
  }

  function signInWith(target: SignInProviderId): void {
    const name = PROVIDERS[target].name;
    void run(
      "sign-in",
      async () => {
        const next = await startPlanSignIn(target);
        waiting.current = next.state === "waiting" ? target : null;
        setSignIn(next);
        return null;
      },
      (code) => (code === "provider-permission" ? p("permissionDenied", { name }) : undefined),
    );
  }

  function cancelSignIn(): void {
    waiting.current = null;
    void run("cancel", async () => {
      setSignIn(await request({ target: "provider", type: "cancel-sign-in" }, SignInStateSchema));
      return null;
    });
  }

  function forget(target: ProviderId, message: string): void {
    void run("forget", async () => {
      await request({ target: "agent", type: "forget-connection", provider: target }, z.null());
      setPicked(null);
      return message;
    });
  }

  /** The setup under a provider's choice: its sign-in, or its key, model and effort. */
  function setup(target: ProviderId) {
    const saved = savedFor(target);
    return isSignInProvider(target) ? (
      <SignInSetup
        key={signIn.state === "waiting" && signIn.provider === target ? "waiting" : target}
        provider={target}
        saved={saved}
        signIn={signIn.state !== "idle" && signIn.provider === target ? signIn : { state: "idle" }}
        busy={busy}
        run={run}
        onSignIn={() => signInWith(target)}
        onCancel={cancelSignIn}
        onSignOut={() => forget(target, p("signedOutDone", { name: PROVIDERS[target].name }))}
      />
    ) : (
      <KeySetup
        key={target}
        provider={target}
        saved={saved}
        busy={busy}
        run={run}
        onForget={() => forget(target, t("aiRemoved"))}
        onSaved={async () => {
          // The saved AI is in use now: its own choice shows checked.
          setPicked(null);
          setChosen(null);
          await onReady?.();
        }}
      />
    );
  }

  const ways: { value: Way; title: string; hint: string }[] = [
    ...saved.map((item) => ({
      value: item.provider,
      title: providerName(item.provider, t),
      hint: usable(item) ? modelWithId(item) : p("ownSignedOut"),
    })),
    { value: "new", title: t("aiAddAnother"), hint: p("newAiHelp") },
  ];

  const first = saved.length === 0;
  const starting = ais !== null && first && way === null;
  return (
    <div className="stack">
      {ownRunId && <p className="hint">{p("nextCallHelp")}</p>}
      {starting && (
        <GoogleStart
          busy={busy}
          run={run}
          onSaved={async () => onReady?.()}
          onOther={() => pick("new")}
        />
      )}
      {!first && (
        <fieldset className="ai-choices">
          <legend className={inline ? "sr-only" : undefined}>{t("aiWhich")}</legend>
          {ways
            .filter(
              ({ value }) => !ownRunId || (value !== "new" && savedFor(value)?.signedIn !== false),
            )
            .map((item) => (
              <label key={item.value} className="ai-choice">
                <input
                  type="radio"
                  name={`${id}-way`}
                  value={item.value}
                  checked={way === item.value}
                  onChange={() => pick(item.value)}
                />
                <span className="ai-choice-title">
                  {item.value === "new" ? (
                    <Icon name="keyRound" size={18} />
                  ) : (
                    <ProviderMark provider={item.value} size={20} />
                  )}
                  <strong>{item.title}</strong>
                </span>
                <span className="hint">{item.hint}</span>
              </label>
            ))}
        </fieldset>
      )}

      {way === "new" && (
        <>
          {first && (
            <button
              type="button"
              className="text-action"
              disabled={busy !== null || signIn.state === "waiting"}
              onClick={() => {
                setPicked(null);
                setChosen(null);
                setSignIn({ state: "idle" });
              }}
            >
              <Icon name="arrowLeft" size={18} />
              {p("backToGoogleKey")}
            </button>
          )}
          <div className="field">
            <label htmlFor={`${id}-provider`}>{t("aiProvider")}</label>
            <select
              id={`${id}-provider`}
              name="provider"
              value={provider}
              onChange={(event) => {
                const next = PROVIDER_IDS.find((item) => item === event.target.value);
                if (next) choose(next);
              }}
            >
              {provider === "" && (
                <option value="" disabled>
                  {p("chooseProvider")}
                </option>
              )}
              {sections.map((section) => (
                <optgroup key={section.label} label={p(section.label)}>
                  {section.providers.map((item) => (
                    <option key={item} value={item}>
                      {providerName(item, t)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          {provider !== "" && setup(provider)}
        </>
      )}

      {way !== null && way !== "new" && setup(way)}

      {problem && (
        <p role="alert" className="feedback error">
          {problem}
        </p>
      )}
      {notice && (
        <p role="status" className="feedback">
          {notice}
        </p>
      )}
    </div>
  );
}

type Models =
  | { status: "loading" }
  | { status: "ready"; list: SignInModel[] }
  | { status: "failed"; code: string };

/** A plan sign-in: waiting on the vendor's page, signed in with a model, or a way to try again. */
function SignInSetup({
  provider,
  saved,
  signIn,
  busy,
  run,
  onSignIn,
  onCancel,
  onSignOut,
}: {
  provider: SignInProviderId;
  saved: ProviderSettings | null;
  signIn: SignInState;
  busy: string | null;
  run: Run;
  onSignIn: () => void;
  onCancel: () => void;
  onSignOut: () => void;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const id = useId();
  const [models, setModels] = useState<Models>({ status: "loading" });
  const [choosing, setChoosing] = useState<string | null>(null);
  const name = PROVIDERS[provider].name;
  const signedIn = saved?.signedIn === true;
  const account = saved?.account;

  const load = useCallback(
    async (askChrome: boolean) => {
      // A retry asks Chrome first, inside the click, in case the person removed the access.
      if (
        askChrome &&
        !(await chrome.permissions.request({ origins: signInPermissions(provider) }))
      ) {
        setModels({ status: "failed", code: "provider-permission" });
        return;
      }
      setModels({ status: "loading" });
      try {
        const list = await request(
          { target: "provider", type: "models", provider },
          z.array(SignInModelSchema),
        );
        setModels({ status: "ready", list });
      } catch (cause) {
        setModels({ status: "failed", code: cause instanceof Error ? cause.message : "" });
      }
    },
    [provider],
  );

  // The account's own list, read again for each sign-in.
  useEffect(() => {
    if (!signedIn || signIn.state === "waiting") return;
    const timer = setTimeout(() => void load(false), 0);
    return () => clearTimeout(timer);
  }, [signedIn, account, signIn.state, load]);

  if (signIn.state === "waiting")
    return (
      <div className="feedback">
        <p role="status">
          <strong>{p("waiting")}</strong>
        </p>
        {signIn.userCode && (
          <div className="sign-in-code">
            <p className="hint">{p("waitingCode")}</p>
            <code>{signIn.userCode}</code>
            <CopyButton text={signIn.userCode} label={p("waitingCode")} />
          </div>
        )}
        <p className="hint">{p("waitingHint")}</p>
        <div className="actions">
          <button
            className="secondary small"
            onClick={() =>
              void request({ target: "provider", type: "show-sign-in" }, SignInStateSchema).catch(
                () => undefined,
              )
            }
          >
            <Icon name="externalLink" size={16} />
            {p("showSignIn")}
          </button>
          <button className="quiet small" disabled={busy === "cancel"} onClick={onCancel}>
            {t("cancel")}
          </button>
        </div>
      </div>
    );

  if (!saved || !signedIn) {
    const risk = RISKS[provider];
    const label =
      signIn.state === "failed" ? t("retry") : saved ? p("signInAgain") : p("signInWith", { name });
    return (
      <>
        {signIn.state === "failed" ? (
          <p role="alert" className="feedback error">
            {p(FAILURES[signIn.reason], { name })}
          </p>
        ) : (
          saved && <p className="feedback">{p("signedOut", { name })}</p>
        )}
        <p className="hint">{p(NOTES[provider])}</p>
        {risk && <p className="hint">{p(risk)}</p>}
        <button disabled={busy !== null} onClick={onSignIn}>
          <Icon name={signIn.state === "failed" ? "refreshCw" : "userRound"} size={18} />
          {busy === "sign-in" ? t("pending") : label}
        </button>
        <p className="hint">{p("planData", { name })}</p>
      </>
    );
  }

  const list = models.status === "ready" ? models.list : [];
  const unlisted = models.status === "ready" && !list.some((item) => item.id === saved.model);
  const nameOf = (model: string) => list.find((item) => item.id === model)?.name ?? model;

  function choose(model: string): void {
    setChoosing(model);
    void run(
      "model",
      async () => {
        await request({ target: "provider", type: "choose-model", provider, model }, z.null());
        return p("modelSaved", { model: nameOf(model) });
      },
      (code) =>
        code === "provider-model-unlisted"
          ? p("modelUnlisted", { name, model: nameOf(model) })
          : undefined,
    ).finally(() => setChoosing(null));
  }

  function modelsProblem(code: string): string {
    if (code === "provider-permission") return p("modelsPermission", { name });
    if (code === "provider-network") return p("modelsNetwork", { name });
    if (code === "provider-signed-out") return p("signedOut", { name });
    return p("modelsFailed", { name });
  }

  return (
    <>
      <p className="signed-in-as">{account ? p("signedInAs", { account }) : p("signedIn")}</p>
      {signIn.state === "failed" && (
        <p role="alert" className="feedback error">
          {p(FAILURES[signIn.reason], { name })}
        </p>
      )}
      <div className="field">
        <label htmlFor={`${id}-model`}>{t("aiModel")}</label>
        <select
          id={`${id}-model`}
          value={choosing ?? saved.model}
          disabled={models.status !== "ready" || busy !== null}
          aria-describedby={`${id}-model-help`}
          onChange={(event) => choose(event.target.value)}
        >
          {(models.status !== "ready" || unlisted) && (
            <option value={saved.model}>
              {saved.modelName ?? saved.model}
              {models.status === "failed" && ` (${p("savedModel")})`}
            </option>
          )}
          {list.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name ?? item.id}
            </option>
          ))}
        </select>
        <div id={`${id}-model-help`}>
          {models.status === "loading" && <p className="hint">{p("modelsLoading")}</p>}
          {unlisted && (
            <p className="agent-field-error">{p("modelUnlisted", { name, model: saved.model })}</p>
          )}
          {models.status === "failed" && (
            <div role="alert" className="feedback error">
              <p>{modelsProblem(models.code)}</p>
              {models.code !== "provider-signed-out" && (
                <button type="button" className="secondary small" onClick={() => void load(true)}>
                  <Icon name="refreshCw" size={16} />
                  {t("retry")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {takesEffort(provider) && (
        <EffortField
          value={saved.effort}
          disabled={busy !== null}
          onChange={(effort) => chooseEffort(run, provider, effort)}
        />
      )}
      <p className="hint">{p("planData", { name })}</p>
      <div className="actions">
        <button type="button" className="secondary" disabled={busy !== null} onClick={onSignIn}>
          <Icon name="userRound" size={18} />
          {busy === "sign-in" ? t("pending") : p("reconnect", { name })}
        </button>
        <button className="quiet" disabled={busy !== null} onClick={onSignOut}>
          <Icon name="logOut" size={18} />
          {busy === "forget" ? t("pending") : p("signOut")}
        </button>
      </div>
    </>
  );
}

/** The key form's fields, in the order an error focuses them. */
type KeyField = "baseUrl" | "model" | "apiKey";
const FIELD_ERRORS = {
  baseUrl: "aiAddressInvalid",
  model: "aiModelRequired",
  apiKey: "aiKeyRequired",
} as const satisfies Record<KeyField, string>;

/** An API key for a hosted preset, or a local server or custom address. */
function KeySetup({
  provider,
  saved,
  busy,
  run,
  onForget,
  onSaved,
}: {
  provider: KeyProviderId;
  saved: ProviderSettings | null;
  busy: string | null;
  run: Run;
  onForget: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const id = useId();
  const presetAddress = editableAddress(provider) ? (presetBaseUrl(provider) ?? "") : "";
  const [editing, setEditing] = useState(false);
  // The saved key's live list, so a model picked from it is saved with its name.
  const listed = useRef<LiveModelOption[]>([]);
  const [model, setModel] = useState(saved?.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? presetAddress);
  // Keys stay for the browser session unless the person chooses this device (PRODUCT.md).
  const [remember, setRemember] = useState(saved?.remembered ?? false);
  // The field Save stopped at. Its error sits under it, and focus goes there once it shows.
  const [invalid, setInvalid] = useState<{ field: KeyField } | null>(null);
  useEffect(() => {
    if (invalid) document.getElementById(`${id}-${invalid.field}`)?.focus();
  }, [id, invalid]);
  const errorId = (field: KeyField) =>
    invalid?.field === field ? `${id}-${field}-error` : undefined;
  const fieldError = (field: KeyField) =>
    invalid?.field === field && (
      <p id={errorId(field)} className="agent-field-error">
        {t(FIELD_ERRORS[field])}
      </p>
    );

  const name = providerName(provider, t);
  const trimmedBase = editableAddress(provider) ? baseUrl.trim() : "";
  const savedBase = saved?.baseUrl ?? presetAddress;
  const sameAddress = !editableAddress(provider) || savedBase === trimmedBase;
  const keepsKey = apiKey.trim() === "" && saved?.hasKey === true && sameAddress;

  function modelLoadError(code: string): string {
    if (code === "agent-permission") return p("modelsPermission", { name });
    if (code === "agent-key-required") return t("aiKeyRequired");
    if (code === "agent-invalid-endpoint") return t("aiAddressInvalid");
    if (code === "model-auth") return p("modelsKeyRefused", { name });
    if (code === "model-unavailable") return p("modelsNetwork", { name });
    return p("modelsFailed", { name });
  }

  async function loadModels(askChrome: boolean, fromSaved: boolean): Promise<SignInModel[]> {
    const endpointBase = fromSaved
      ? saved?.baseUrl
      : editableAddress(provider)
        ? trimmedBase || undefined
        : undefined;
    if (endpointBase !== undefined && !validEndpoint(endpointBase))
      throw new Error(t("aiAddressInvalid"));
    if (provider === "custom" && !endpointBase) throw new Error(t("aiAddressInvalid"));
    const draftKey = fromSaved ? "" : apiKey.trim();
    if (!fromSaved && needsKey(provider) && !draftKey && !keepsKey)
      throw new Error(t("aiKeyRequired"));
    const origin = connectionOrigin({
      provider,
      ...(endpointBase === undefined ? {} : { baseUrl: endpointBase }),
    });
    if (askChrome && !(await chrome.permissions.request({ origins: [originPermission(origin)] })))
      throw new Error(p("modelsPermission", { name }));
    try {
      return await request(
        fromSaved
          ? {
              target: "agent",
              type: "models",
              provider,
              ...(saved?.baseUrl ? { baseUrl: saved.baseUrl } : {}),
            }
          : {
              target: "agent",
              type: "models",
              provider,
              ...(draftKey ? { apiKey: draftKey } : {}),
              ...(endpointBase ? { baseUrl: endpointBase } : {}),
            },
        z.array(SignInModelSchema),
      );
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      throw new Error(modelLoadError(code));
    }
  }

  function save(): void {
    const payload = {
      provider,
      model: model.trim(),
      ...(editableAddress(provider) && trimmedBase ? { baseUrl: trimmedBase } : {}),
    };
    const connection = keepsKey
      ? KeyConnectionDraftSchema.safeParse(payload)
      : KeyConnectionSchema.safeParse({ ...payload, apiKey: apiKey.trim() });
    if (!connection.success) {
      const field = connection.error.issues[0]?.path[0];
      // A new object each time, so pressing Save again brings focus back to the field.
      setInvalid({ field: field === "apiKey" || field === "baseUrl" ? field : "model" });
      return;
    }
    setInvalid(null);
    void run("save", async () => {
      const granted = await chrome.permissions.request({
        origins: [originPermission(connectionOrigin(connection.data))],
      });
      if (!granted) throw new Error("browser-permission");
      await request(
        { target: "agent", type: "save-connection", connection: connection.data, remember },
        ProviderSettingsSchema,
      );
      setApiKey("");
      setEditing(false);
      await onSaved();
      return t("aiSaved", { provider: name });
    });
  }

  if (saved && !editing)
    return (
      <div className="stack">
        <div className="field">
          <label htmlFor={`${id}-ready-model`}>{t("aiModel")}</label>
          <ModelPicker
            id={`${id}-ready-model`}
            value={saved.model}
            autoLoad
            disabled={busy !== null}
            load={(askChrome) => loadModels(askChrome, true)}
            onLoaded={(list) => {
              listed.current = list;
            }}
            onChange={(next) => {
              if (!next.trim() || next === saved.model) return;
              // The list's name for it; a model typed by hand has none.
              const modelName = listed.current.find((item) => item.id === next)?.name || undefined;
              void run("model", async () => {
                await request(
                  {
                    target: "agent",
                    type: "choose-model",
                    provider,
                    model: next,
                    ...(modelName ? { modelName } : {}),
                  },
                  ProviderSettingsSchema,
                );
                return p("modelSaved", { model: modelName ?? next });
              });
            }}
          />
        </div>
        {takesEffort(saved.provider) && (
          <EffortField
            value={saved.effort}
            disabled={busy !== null}
            onChange={(effort) => chooseEffort(run, provider, effort)}
          />
        )}
        <div className="actions">
          <button
            type="button"
            className="secondary small"
            disabled={busy !== null}
            onClick={() => {
              setModel(saved.model);
              setBaseUrl(saved.baseUrl ?? presetAddress);
              setRemember(saved.remembered);
              setApiKey("");
              setInvalid(null);
              setEditing(true);
            }}
          >
            <Icon name="pencil" size={16} />
            {t("change")}
          </button>
          <button type="button" className="quiet small" disabled={busy !== null} onClick={onForget}>
            {t("remove")}
          </button>
        </div>
      </div>
    );

  const keyHintId = `${id}-apiKey-hint`;
  const keyDescribedBy = [errorId("apiKey"), saved?.hasKey ? keyHintId : undefined]
    .filter(Boolean)
    .join(" ");

  return (
    <form
      className="settings-form"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      {editableAddress(provider) && (
        <div className="field">
          <label htmlFor={`${id}-baseUrl`}>{t("aiAddress")}</label>
          <input
            id={`${id}-baseUrl`}
            type="url"
            inputMode="url"
            spellCheck={false}
            autoComplete="off"
            placeholder={presetBaseUrl(provider) ?? "https://api.example.com/v1"}
            value={baseUrl}
            aria-invalid={invalid?.field === "baseUrl" || undefined}
            aria-describedby={errorId("baseUrl")}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          {fieldError("baseUrl")}
        </div>
      )}
      <div className="field">
        <label htmlFor={`${id}-apiKey`}>
          {needsKey(provider) ? t("aiKey") : t("aiKeyOptional")}
        </label>
        <input
          id={`${id}-apiKey`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={apiKey}
          aria-invalid={invalid?.field === "apiKey" || undefined}
          aria-describedby={keyDescribedBy || undefined}
          onChange={(event) => setApiKey(event.target.value)}
        />
        {fieldError("apiKey")}
        {saved?.hasKey && (
          <p id={keyHintId} className="hint">
            {sameAddress ? p("voiceKeyKept") : p("voiceKeyDropped")}
          </p>
        )}
        {PROVIDERS[provider].keyUrl && (
          <a
            className="text-action hint"
            href={PROVIDERS[provider].keyUrl}
            target="_blank"
            rel="noreferrer"
          >
            {t("aiGetKey", { provider: PROVIDERS[provider].name })}
          </a>
        )}
      </div>
      <div className="field">
        <label htmlFor={`${id}-model`}>{t("aiModel")}</label>
        <ModelPicker
          id={`${id}-model`}
          value={model}
          autoLoad={keepsKey}
          disabled={busy !== null}
          invalid={invalid?.field === "model"}
          describedBy={errorId("model")}
          hint={p("aiModelLiveHint")}
          load={(askChrome) => loadModels(askChrome, false)}
          onChange={setModel}
        />
        {fieldError("model")}
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={remember}
          onChange={(event) => setRemember(event.target.checked)}
        />
        <span>
          {t("aiRemember")}
          <span className="hint block">{t("aiRememberHint")}</span>
        </span>
      </label>
      <p className="hint">
        {provider === "custom"
          ? p("customDataGoes")
          : PROVIDERS[provider].local
            ? p("localDataGoes", { provider: PROVIDERS[provider].name })
            : t("aiDataGoes", { provider: PROVIDERS[provider].name })}
      </p>
      <div className="actions">
        <button type="submit" disabled={busy !== null}>
          {busy === "save" ? t("saving") : t("aiSave")}
        </button>
        {saved && (
          <button type="button" className="quiet" onClick={() => setEditing(false)}>
            {t("cancel")}
          </button>
        )}
      </div>
    </form>
  );
}
