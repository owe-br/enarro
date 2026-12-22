import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon.tsx";

export interface LiveModelOption {
  id: string;
  name?: string;
}

/**
 * Live model selector with a manual fallback.
 *
 * Never uses a hardcoded model list: models come from `load(askChrome)` against the provider's live
 * API, and the person can always type any model id when a server has no list route.
 */
export function ModelPicker({
  id,
  value,
  onChange,
  load,
  autoLoad = false,
  disabled = false,
  invalid = false,
  describedBy,
  hint,
  loadLabel,
  placeholder = "model-id",
  onLoaded,
}: {
  id: string;
  value: string;
  onChange: (model: string) => void;
  /** Fetch the provider's live catalog. `askChrome` is true when triggered by a click gesture. */
  load: (askChrome: boolean) => Promise<LiveModelOption[]>;
  /** Fetch automatically on mount (for already-saved connections whose host permission exists). */
  autoLoad?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string | undefined;
  hint?: string | undefined;
  loadLabel?: string | undefined;
  placeholder?: string;
  onLoaded?: (models: LiveModelOption[]) => void;
}) {
  const { t: p } = useTranslation("providers");
  const [models, setModels] = useState<LiveModelOption[] | null>(null);
  const [loading, setLoading] = useState(autoLoad);
  const [problem, setProblem] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const mounted = useRef(true);
  const requestId = useRef(0);
  const loadRef = useRef(load);
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => {
    loadRef.current = load;
    valueRef.current = value;
    onChangeRef.current = onChange;
    onLoadedRef.current = onLoaded;
  });

  const fetchList = useCallback(
    async (askChrome: boolean) => {
      const turn = ++requestId.current;
      setLoading(true);
      setProblem(null);
      try {
        const list = await loadRef.current(askChrome);
        if (!mounted.current || turn !== requestId.current) return;
        setModels(list);
        if (list.length > 0) {
          setManual(false);
          if (!valueRef.current.trim() && list[0]) onChangeRef.current(list[0].id);
        }
        onLoadedRef.current?.(list);
      } catch (cause) {
        if (!mounted.current || turn !== requestId.current) return;
        setProblem(cause instanceof Error && cause.message ? cause.message : p("modelsLoadFailed"));
      } finally {
        if (mounted.current && turn === requestId.current) setLoading(false);
      }
    },
    [p],
  );

  useEffect(() => {
    mounted.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (autoLoad) timer = setTimeout(() => void fetchList(false), 0);
    return () => {
      mounted.current = false;
      requestId.current += 1;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [autoLoad, fetchList]);

  const hasList = models !== null && models.length > 0;
  const showSelect = hasList && !manual;
  const trimmed = value.trim();
  const unlisted = showSelect && trimmed !== "" && !models.some((item) => item.id === trimmed);

  return (
    <div className="stack">
      {showSelect ? (
        <select
          id={id}
          value={value}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
        >
          {unlisted && <option value={value}>{value}</option>}
          {models.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name && item.name !== item.id ? `${item.name} (${item.id})` : item.id}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          spellCheck={false}
          autoComplete="off"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      <div className="actions">
        <button
          type="button"
          className="secondary small"
          disabled={disabled || loading}
          onClick={() => void fetchList(true)}
        >
          <Icon name="refreshCw" size={16} />
          {loading
            ? p("modelsLoadingList")
            : hasList
              ? p("modelsRefresh")
              : (loadLabel ?? p("modelsLoad"))}
        </button>
        {hasList && (
          <button
            type="button"
            className="quiet small"
            disabled={disabled}
            onClick={() => setManual((current) => !current)}
          >
            {manual ? p("modelsPickList") : p("modelsTypeCustom")}
          </button>
        )}
      </div>
      {models !== null && models.length === 0 && !problem && (
        <p className="hint">{p("modelsEmpty")}</p>
      )}
      {hint && !problem && <p className="hint">{hint}</p>}
      {problem && (
        <p role="alert" className="feedback error">
          {problem}
        </p>
      )}
    </div>
  );
}
