import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ToggleEvent,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { originPermission } from "../modules/browser/safety.ts";
import {
  connectionOrigin,
  EffortSchema,
  ProviderSettingsSchema,
  type Effort,
  type ProviderSettings,
} from "../shared/agent.ts";
import {
  EFFORT_LEVELS,
  isSignInProvider,
  PROVIDERS,
  takesEffort,
  type ProviderId,
  type SignInProviderId,
} from "../shared/providers.ts";
import { request } from "../shared/request.ts";
import {
  signInPermissions,
  SignInModelSchema,
  SignInStateSchema,
  UsageProviderSchema,
  type SignInModel,
} from "../shared/sign-in.ts";
import { chipText, modelLabel, modelWithId, providerName } from "./format.ts";
import { Icon } from "./Icon.tsx";
import { narrowModels, quickModels } from "./modelFilter.ts";
import { PlanUsage } from "./PlanUsage.tsx";
import { ProviderMark } from "./ProviderMark.tsx";

const EFFORT_LABELS = {
  low: "effortLow",
  medium: "effortMedium",
  high: "effortHigh",
  max: "effortMax",
} as const satisfies Record<Effort, string>;

/** How long the model thinks before each step. Automatic leaves it to the provider. */
export function EffortField({
  value,
  disabled,
  onChange,
}: {
  value: Effort | undefined;
  disabled?: boolean;
  onChange: (effort: Effort | null) => void;
}) {
  const { t } = useTranslation("providers");
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={`${id}-effort`}>{t("effort")}</label>
      <EffortSelect id={`${id}-effort`} value={value} disabled={disabled} onChange={onChange} />
      <p className="hint" id={`${id}-effort-help`}>
        {t("effortHelp")}
      </p>
    </div>
  );
}

function EffortSelect({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string;
  value: Effort | undefined;
  disabled?: boolean | undefined;
  onChange: (effort: Effort | null) => void;
}) {
  const { t } = useTranslation("providers");
  return (
    <select
      id={id}
      value={value ?? "auto"}
      disabled={disabled}
      aria-describedby={`${id}-help`}
      title={t("effortHelp")}
      onChange={(event) => onChange(EffortSchema.safeParse(event.target.value).data ?? null)}
    >
      <option value="auto">{t("effortAuto")}</option>
      {EFFORT_LEVELS.map((level) => (
        <option key={level} value={level}>
          {t(EFFORT_LABELS[level])}
        </option>
      ))}
    </select>
  );
}

/** Start from a click, before its Chrome permission gesture expires. */
export async function startPlanSignIn(provider: SignInProviderId) {
  const granted = await chrome.permissions.request({ origins: signInPermissions(provider) });
  if (!granted) throw new Error("provider-permission");
  return request({ target: "provider", type: "sign-in", provider }, SignInStateSchema);
}

/** Open the vendor now. The same settings screen handles waiting, cancellation and the result. */
export function ReconnectPlan({
  provider,
  compact = false,
}: {
  provider: SignInProviderId;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = PROVIDERS[provider].name;
  const label = compact ? p("reconnectShort") : p("reconnect", { name });
  async function reconnect() {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await startPlanSignIn(provider);
      location.hash = "#settings/ai";
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      if (code === "provider-permission") setProblem(p("permissionDenied", { name }));
      else if (code === "provider-run-active") setProblem(t("aiLockedByRun"));
      else setProblem(p("signInFailed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="secondary small"
        disabled={busy}
        aria-label={compact && !busy ? p("reconnect", { name }) : undefined}
        onClick={() => void reconnect()}
      >
        {!compact && <Icon name="userRound" size={16} />}
        {busy ? t("pending") : label}
      </button>
      {problem && (
        <p className="agent-field-error" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

type Models =
  | { status: "loading" | "ready"; list: SignInModel[] }
  | { status: "failed"; code: string; list: SignInModel[] };

/** The model or effort being saved: its row or select shows it at once. */
type Saving = { model: string } | { effort: Effort | null };

const PERMISSION_CODES = ["agent-permission", "provider-permission"];

/** The live model list request for a saved AI: a plan asks its account, a key its provider. */
function modelsRequest(provider: ProviderId, baseUrl: string | undefined) {
  if (isSignInProvider(provider)) return { target: "provider", type: "models", provider } as const;
  return {
    target: "agent",
    type: "models",
    provider,
    ...(baseUrl ? { baseUrl } : {}),
  } as const;
}

/** A live switch can send the current task to a different provider. Request its origin
 * in the click, before saving anything, and tell the background which run this is for. */
export async function selectSavedAi(settings: ProviderSettings, runId?: string): Promise<void> {
  if (runId) {
    const origins = isSignInProvider(settings.provider)
      ? signInPermissions(settings.provider)
      : [originPermission(connectionOrigin(settings))];
    if (!(await chrome.permissions.request({ origins }))) throw new Error("browser-permission");
  }
  await request(
    { target: "agent", type: "switch-connection", provider: settings.provider, runId },
    z.null(),
  );
}

export function EngineMenu({
  popoverId,
  own,
  ready,
  locked,
  duringRun,
  onChanged,
  onSwitch,
}: {
  popoverId: string;
  /** The AI new recordings use. */
  own: ProviderSettings;
  /** Every saved AI that can plan now, in the provider list's order. */
  ready: ProviderSettings[];
  locked: boolean;
  duringRun: boolean;
  onChanged: () => Promise<void>;
  onSwitch: (to: ProviderId) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const chip = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // Bumped on every close, so the find field and a typed model start empty the next time.
  const [session, setSession] = useState(0);
  const [announced, setAnnounced] = useState("");
  const [models, setModels] = useState<Models>({ status: "loading", list: [] });
  const [switching, setSwitching] = useState<ProviderId | null>(null);
  const [switchProblem, setSwitchProblem] = useState<string | null>(null);
  const turn = useRef(0);
  const tiles = ready.length > 1;
  const name = providerName(own.provider, t);
  const ownProvider = own.provider;
  const ownBase = own.baseUrl;
  // Read inside the list's reply without reloading the list each time the model changes.
  const latest = useRef(own);
  useEffect(() => {
    latest.current = own;
  });

  // Only an explicit refresh keeps a previous list. Switching accounts starts from scratch.
  const loadModels = useCallback(
    (previous: SignInModel[] = []) => {
      const mine = ++turn.current;
      setModels({ status: "loading", list: previous });
      void request(modelsRequest(ownProvider, ownBase), z.array(SignInModelSchema)).then(
        (list) => {
          if (mine !== turn.current) return;
          setModels({ status: "ready", list });
          // The background names the saved model from this list: read it back when that changed it.
          const saved = latest.current;
          const listedName = list.find((item) => item.id === saved.model)?.name || undefined;
          if (listedName !== saved.modelName) void onChanged();
        },
        (cause: unknown) =>
          mine === turn.current &&
          setModels({
            status: "failed",
            list: previous,
            code: cause instanceof Error ? cause.message : "",
          }),
      );
    },
    [ownProvider, ownBase, onChanged],
  );

  // During a run, leave the network to the recording until the person opens the picker.
  const loadCatalog = !locked && (!duringRun || open || session > 0);
  useEffect(() => {
    if (!loadCatalog) return;
    const timer = setTimeout(loadModels, 0);
    return () => {
      clearTimeout(timer);
      turn.current += 1;
    };
  }, [loadCatalog, own.account, loadModels]);

  /** Try again asks Chrome first, inside the click, when Chrome's access was the problem. */
  async function retry(): Promise<void> {
    const mine = turn.current;
    if (models.status === "failed" && PERMISSION_CODES.includes(models.code)) {
      const origins = isSignInProvider(own.provider)
        ? signInPermissions(own.provider)
        : [originPermission(connectionOrigin(own))];
      if (!(await chrome.permissions.request({ origins }).catch(() => false))) return;
    }
    if (mine === turn.current) loadModels(models.list);
  }

  function toggled(event: ToggleEvent<HTMLDivElement>): void {
    const opening = event.newState === "open";
    setOpen(opening);
    if (!opening) {
      setSession((value) => value + 1);
      setSwitchProblem(null);
      return;
    }
    // Focus moves in: the find field, the chosen model, or the first thing to press.
    const root = popover.current;
    const first =
      root?.querySelector<HTMLElement>("[data-initial-focus]") ??
      root?.querySelector<HTMLElement>("input, select, button:not([aria-disabled='true']), a");
    first?.focus();
  }

  function picked(model: string | null): void {
    popover.current?.hidePopover();
    chip.current?.focus();
    if (model) setAnnounced(p("modelSaved", { model }));
  }

  async function switchTo(next: ProviderId, label: string): Promise<void> {
    if (next === own.provider || switching) return;
    setSwitching(next);
    setSwitchProblem(null);
    try {
      await onSwitch(next);
      setAnnounced(p("modelSaved", { model: label }));
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      if (code === "browser-permission") setSwitchProblem(t("aiPermissionDenied"));
      else if (code === "agent-not-ready") setSwitchProblem(t("agentRunChanged"));
      else setSwitchProblem(t("aiSaveFailed"));
    } finally {
      setSwitching(null);
    }
  }

  /** Where the words go once this AI is picked: the fact that changes with a tile. */
  function dataLine(): string {
    if (isSignInProvider(own.provider)) return p("planDataShort", { name });
    if (own.provider === "custom" && own.baseUrl)
      return p("customDataTo", { host: new URL(own.baseUrl).host });
    if (PROVIDERS[own.provider].local) return p("localDataGoes", { provider: name });
    return t("aiDataGoes", { provider: name });
  }

  const effort = takesEffort(own.provider)
    ? p(own.effort ? EFFORT_LABELS[own.effort] : "effortAuto")
    : undefined;
  const model = modelLabel(own);
  const identity = `${name}: ${chipText(own, effort)}`;
  const tooltip =
    own.modelName && own.modelName !== own.model ? `${identity} (${own.model})` : identity;
  const label = (
    <span className="engine-chip-summary" aria-hidden="true">
      <strong className="ai-chip-text">{model}</strong>
      {effort && <span className="engine-chip-effort">· {effort}</span>}
    </span>
  );
  const addAi = !duringRun && (
    <a
      className="button quiet engine-add"
      href="#settings/ai/add"
      aria-label={t("aiAddAnother")}
      title={t("aiAddAnother")}
    >
      <Icon name="plus" size={18} />
    </a>
  );
  const mark = <ProviderMark provider={own.provider} size={16} />;
  if (locked)
    return (
      <span className="button quiet ai-chip engine-chip" title={`${tooltip}. ${p("engineLocked")}`}>
        {mark}
        {label}
        <span className="sr-only">
          {identity}. {p("engineLocked")}
        </span>
      </span>
    );
  return (
    <>
      <button
        ref={chip}
        className="secondary ai-chip engine-chip"
        type="button"
        popoverTarget={popoverId}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${p("engineLabel")} ${identity}`}
        title={`${p("engineLabel")} ${tooltip}`}
      >
        {mark}
        {label}
        {/* It opens upward: the arrow points where the choices appear. */}
        <Icon name={open ? "chevronDown" : "chevronUp"} size={14} />
      </button>
      <span className="sr-only" role="status">
        {announced}
      </span>
      {/* In the body, not in the composer's form: Enter in the find field must never send. */}
      {createPortal(
        <div
          ref={popover}
          id={popoverId}
          popover="auto"
          role="dialog"
          aria-label={tiles ? t("aiWhich") : name}
          className="engine-popover"
          onToggle={toggled}
        >
          {duringRun && <p className="hint engine-data">{p("nextCallHelp")}</p>}
          {tiles ? (
            <>
              <div className="engine-head">
                {/* Pressed buttons, not tabs: one is on, and there is no panel to own. */}
                <div
                  className="engine-tiles"
                  role="group"
                  aria-label={t("aiWhich")}
                  aria-busy={switching !== null || undefined}
                >
                  {ready.map((item) => {
                    const tileName = providerName(item.provider, t);
                    return (
                      <button
                        key={item.provider}
                        type="button"
                        className="engine-tile"
                        aria-pressed={own.provider === item.provider}
                        title={`${tileName}: ${modelWithId(item)}`}
                        onClick={() => void switchTo(item.provider, tileName)}
                      >
                        <ProviderMark provider={item.provider} size={16} />
                        <span className="ai-chip-text">{tileName}</span>
                      </button>
                    );
                  })}
                </div>
                {addAi}
              </div>
              {!duringRun && <p className="hint engine-data">{dataLine()}</p>}
              {switchProblem && (
                <p role="alert" className="agent-field-error engine-problem">
                  {switchProblem}
                </p>
              )}
            </>
          ) : (
            <div className="engine-head">
              <span className="engine-current">
                <ProviderMark provider={own.provider} size={18} />
                <strong>{name}</strong>
              </span>
              {addAi}
            </div>
          )}
          <EngineChoices
            key={`${session}-${own.provider}`}
            settings={own}
            name={name}
            models={models}
            showUsage={open}
            duringRun={duringRun}
            onRetry={() => void retry()}
            onChanged={onChanged}
            onPicked={picked}
          />
        </div>,
        document.body,
      )}
    </>
  );
}

/** The AI in use, in the popover: its models and the effort. */
function EngineChoices({
  settings,
  name,
  models,
  showUsage,
  duringRun,
  onRetry,
  onChanged,
  onPicked,
}: {
  settings: ProviderSettings;
  name: string;
  models: Models;
  showUsage: boolean;
  duringRun: boolean;
  onRetry: () => void;
  onChanged: () => Promise<void>;
  onPicked: (model: string | null) => void;
}) {
  const { t } = useTranslation();
  const { t: p } = useTranslation("providers");
  const listLabel = useId();
  const effortId = useId();
  const find = useRef<HTMLInputElement>(null);
  const listbox = useRef<HTMLUListElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [browse, setBrowse] = useState(false);
  const [query, setQuery] = useState("");
  const [typed, setTyped] = useState(settings.model);
  const [saving, setSaving] = useState<Saving | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const signIn = isSignInProvider(settings.provider);
  const usageProvider = settings.signedIn
    ? UsageProviderSchema.safeParse(settings.provider).data
    : undefined;

  const loading = models.status === "loading";
  const failed = models.status === "failed";
  const { list } = models;
  // A key provider without a list takes a typed name; a plan's model must come from its list.
  const manualEntry = !signIn && !loading && list.length === 0;
  const current = settings.model
    ? { id: settings.model, ...(settings.modelName ? { name: settings.modelName } : {}) }
    : undefined;
  const quick = quickModels(list, current);
  const unlisted = current !== undefined && !list.some(({ id }) => id === current.id);
  const { shown, hidden, matched } = narrowModels(list, query);
  const rows = browse ? shown : quick;
  const searching = browse && query.trim() !== "";
  const canBrowse = list.some(({ id }) => !quick.some((model) => model.id === id));
  const chosen = saving && "model" in saving ? saving.model : settings.model;
  const roving = rows.find((row) => row.id === chosen)?.id ?? rows[0]?.id;
  const effort = saving && "effort" in saving ? (saving.effort ?? undefined) : settings.effort;

  async function save(next: Saving, work: () => Promise<unknown>): Promise<boolean> {
    if (saving) return false;
    setSaving(next);
    setProblem(null);
    try {
      await work();
      await onChanged();
      return true;
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : "";
      const model = "model" in next ? next.model : settings.model;
      if (code === "provider-model-unlisted") setProblem(p("modelUnlisted", { name, model }));
      else if (code === "provider-network") setProblem(p("modelsNetwork", { name }));
      else if (code === "provider-signed-out") setProblem(p("signedOut", { name }));
      else if (code === "agent-already-active" || code === "provider-run-active")
        setProblem(t("aiLockedByRun"));
      else setProblem(t("aiSaveFailed"));
      return false;
    } finally {
      setSaving(null);
    }
  }

  /** A model from the list carries the list's name for it; one typed by hand has none. */
  async function pick(value: string, modelName?: string): Promise<void> {
    const model = value.trim();
    if (!model) {
      setProblem(t("aiModelRequired"));
      return;
    }
    if (model === settings.model) {
      onPicked(null);
      return;
    }
    const { provider } = settings;
    const saved = await save({ model }, () =>
      isSignInProvider(provider)
        ? request({ target: "provider", type: "choose-model", provider, model }, z.null())
        : request(
            {
              target: "agent",
              type: "choose-model",
              provider,
              model,
              ...(modelName ? { modelName } : {}),
            },
            ProviderSettingsSchema,
          ),
    );
    if (saved) onPicked(modelName || model);
  }

  function changeView(next: boolean): void {
    setBrowse(next);
    setQuery("");
    requestAnimationFrame(() => {
      const quick =
        moreButton.current ?? listbox.current?.querySelector<HTMLElement>('[tabindex="0"]');
      (next ? find.current : quick)?.focus();
    });
  }

  function chooseEffort(next: Effort | null): void {
    void save({ effort: next }, () =>
      request(
        { target: "agent", type: "choose-effort", provider: settings.provider, effort: next },
        ProviderSettingsSchema,
      ),
    );
  }

  /** Arrow keys walk the list; Up from the first row goes back to the find field. */
  function walk(event: KeyboardEvent<HTMLUListElement>): void {
    const options = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')];
    const at = options.findIndex((option) => option === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown":
        next = Math.min(at + 1, options.length - 1);
        break;
      case "ArrowUp":
        next = at - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    if (next < 0) find.current?.focus();
    else options[next]?.focus();
  }

  /** Why there is no list, in words, with the fix. */
  function listProblem(): string | null {
    if (models.status === "failed") {
      const { code } = models;
      if (PERMISSION_CODES.includes(code)) return p("modelsPermission", { name });
      if (code === "model-unavailable" || code === "provider-network")
        return p("modelsNetwork", { name });
      if (code === "model-auth") return p("modelsKeyRefused", { name });
      if (code === "provider-signed-out") return p("signedOut", { name });
      return manualEntry ? p("modelsLoadFailed") : p("modelsFailed", { name });
    }
    if (loading || list.length > 0) return null;
    return manualEntry ? p("modelsEmpty") : p("modelsFailed", { name });
  }

  const problemWithList = listProblem();
  const refreshLabel = loading ? p("modelsLoadingList") : p("modelsRefresh");

  return (
    <>
      <div className="engine-section">
        <div className="engine-model-head">
          <div className="engine-model-controls">
            <div className="engine-label">
              <span id={listLabel}>{browse ? p("modelsAll") : t("aiModel")}</span>
              {!problemWithList && (browse || !canBrowse) && (
                <button
                  type="button"
                  className="icon-button"
                  aria-disabled={loading || undefined}
                  aria-label={refreshLabel}
                  title={refreshLabel}
                  onClick={() => {
                    if (!loading) onRetry();
                  }}
                >
                  <Icon name="refreshCw" size={16} />
                </button>
              )}
            </div>
            {!browse && canBrowse && (
              <button
                ref={moreButton}
                type="button"
                className="quiet small engine-model-more"
                aria-label={p("modelsAll")}
                onClick={() => changeView(true)}
              >
                {p("modelsBrowse")}
                <Icon name="chevronRight" size={16} />
              </button>
            )}
          </div>
          {browse ? (
            <button type="button" className="quiet small" onClick={() => changeView(false)}>
              {p("modelsBack")}
            </button>
          ) : (
            takesEffort(settings.provider) && (
              <div className="engine-effort">
                <label htmlFor={effortId}>{p("effort")}</label>
                <EffortSelect
                  id={effortId}
                  value={effort}
                  disabled={saving !== null}
                  onChange={chooseEffort}
                />
                <span className="sr-only" id={`${effortId}-help`}>
                  {p("effortHelp")}
                </span>
              </div>
            )
          )}
        </div>
        {browse && (
          <input
            ref={find}
            type="search"
            className="engine-find"
            data-initial-focus=""
            aria-label={p("modelsFind")}
            placeholder={p("modelsFind")}
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                listbox.current?.querySelector<HTMLElement>('[role="option"]')?.focus();
              }
              if (event.key === "Enter" && searching && shown[0]) {
                event.preventDefault();
                void pick(shown[0].id, shown[0].name);
              }
            }}
          />
        )}
        {manualEntry ? (
          <div className="engine-typed">
            <input
              data-initial-focus=""
              aria-labelledby={listLabel}
              spellCheck={false}
              autoComplete="off"
              placeholder="model-id"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void pick(typed);
              }}
            />
            <button
              type="button"
              className="secondary small"
              aria-disabled={saving !== null || undefined}
              onClick={() => void pick(typed)}
            >
              {saving ? t("saving") : p("modelUse")}
            </button>
          </div>
        ) : (
          rows.length > 0 && (
            <ul
              ref={listbox}
              role="listbox"
              aria-labelledby={listLabel}
              aria-busy={saving !== null || undefined}
              className="model-list"
              onKeyDown={walk}
            >
              {rows.map((row) => (
                <li
                  key={row.id}
                  role="option"
                  className="model-option"
                  aria-selected={row.id === chosen}
                  tabIndex={row.id === roving ? 0 : -1}
                  title={modelWithId({ model: row.id, modelName: row.name })}
                  {...(row.id === roving && !browse ? { "data-initial-focus": "" } : {})}
                  onClick={() => void pick(row.id, row.name)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    void pick(row.id, row.name);
                  }}
                >
                  <Icon name="check" size={16} />
                  <span className="model-name">{row.name ?? row.id}</span>
                  {unlisted && row.id === settings.model && !loading && (
                    <span className="model-tag">
                      {list.length ? p("modelNotListed") : p("savedModel")}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )
        )}
        {loading && (
          <p className="hint" role="status">
            {p("modelsLoadingList")}
          </p>
        )}
        {searching && matched === 0 && (
          <p className="hint">{p("modelsNoMatch", { query: query.trim() })}</p>
        )}
        {browse && hidden > 0 && <p className="hint">{p("modelsMore", { count: hidden })}</p>}
        {problemWithList && (
          <p className="hint" role={failed ? "alert" : undefined}>
            {problemWithList}
            {list.length > 0 && <> {p("modelsStale")}</>}
          </p>
        )}
        {(problemWithList || (signIn && !browse)) && (
          <div className="actions">
            {problemWithList && (
              <button type="button" className="secondary small" onClick={onRetry}>
                <Icon name="refreshCw" size={16} />
                {t("retry")}
              </button>
            )}
            {!duringRun && isSignInProvider(settings.provider) && (
              <ReconnectPlan key={models.status} provider={settings.provider} compact />
            )}
          </div>
        )}
      </div>
      {showUsage && usageProvider && (
        <div hidden={browse}>
          <PlanUsage provider={usageProvider} name={name} />
        </div>
      )}
      {problem && (
        <p role="alert" className="agent-field-error engine-problem">
          {problem}
        </p>
      )}
    </>
  );
}
