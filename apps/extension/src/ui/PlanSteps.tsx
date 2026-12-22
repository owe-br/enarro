import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { IconName } from "@enarro/ui/icons";
import { isRunActive, type AgentRun, type StepSet } from "../shared/agent.ts";
import { Icon } from "./Icon.tsx";
import { stepDisplay } from "./stepDisplay.ts";
import { inSetup, planProgress } from "./trail.ts";
import "./PlanSteps.css";

type Part = keyof StepSet;

interface PlanStepsProps {
  run: AgentRun;
  busy: boolean;
  onAssign: (part: Part, step: number, manual: boolean) => Promise<void>;
  onEdit: (part: Part, step: number, remove: boolean) => void;
}

function walkMenu(event: KeyboardEvent<HTMLDivElement>): void {
  const menu = event.currentTarget;
  const items = [...menu.querySelectorAll("button")];
  const index = items.findIndex((item) => item === document.activeElement);
  let next: number;
  switch (event.key) {
    case "ArrowDown":
      next = (index + 1) % items.length;
      break;
    case "ArrowUp":
      next = (index + items.length - 1) % items.length;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = items.length - 1;
      break;
    case "Tab":
      menu.hidePopover();
      return;
    default:
      return;
  }
  event.preventDefault();
  items[next]?.focus();
}

/** Chrome anchors the menu to this button and handles Escape and clicks outside the list. */
function StepMenu({
  part,
  step,
  busy,
  onEdit,
}: Pick<PlanStepsProps, "busy" | "onEdit"> & { part: Part; step: number }) {
  const { t } = useTranslation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const label = t("planStepOptions", {
    section: t(part === "setup" ? "planSetupHeading" : "planVideoHeading"),
    step,
  });

  function item(icon: IconName, text: string, choose: () => void) {
    return (
      <button
        type="button"
        className="quiet"
        role="menuitem"
        tabIndex={-1}
        onClick={() => {
          menu.current?.hidePopover();
          // Return focus before the callback: Edit can then move it to the composer.
          trigger.current?.focus({ preventScroll: true });
          choose();
        }}
      >
        <Icon name={icon} size={18} />
        {text}
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        className="icon-button plan-step-options"
        ref={trigger}
        popoverTarget={busy ? undefined : id}
        aria-disabled={busy}
        aria-haspopup="menu"
        aria-label={label}
        title={busy ? t("pending") : label}
      >
        <Icon name="ellipsis" />
      </button>
      {!busy &&
        createPortal(
          <div
            id={id}
            ref={menu}
            className="plan-step-menu"
            popover="auto"
            role="menu"
            aria-label={label}
            onKeyDown={walkMenu}
            onToggle={(event) => {
              if (event.newState === "open") event.currentTarget.querySelector("button")?.focus();
            }}
          >
            {item("pencil", t("planStepAskChange"), () => onEdit(part, step, false))}
            {item("trash", t("planStepAskRemove"), () => onEdit(part, step, true))}
          </div>,
          document.body,
        )}
    </>
  );
}

/** Only the list scrolls. A long step starts at the top, leaving the rest available to read. */
function revealStep(box: HTMLElement, row: HTMLElement): void {
  const top = row.offsetTop;
  const bottom = top + row.offsetHeight;
  if (top < box.scrollTop || row.offsetHeight > box.clientHeight) box.scrollTop = top;
  else if (bottom > box.scrollTop + box.clientHeight) box.scrollTop = bottom - box.clientHeight;
}

/** Keep the disclosure separate from the assignment checkbox and the edit menu. */
export function StepDetails({
  children,
  detail,
  caption,
  language,
}: {
  children: ReactNode;
  detail: string;
  caption?: string;
  language: string;
}) {
  const { t } = useTranslation();
  const title = <span className="plan-step-text">{children}</span>;
  if (!detail && !caption) return title;
  return (
    <details
      className="plan-step-detail"
      onToggle={({ currentTarget }) => {
        if (!currentTarget.open) return;
        const box = currentTarget.closest<HTMLElement>(".plan-step-list");
        const row = currentTarget.closest("li");
        if (box && row) revealStep(box, row);
      }}
    >
      <summary>
        {title}
        <Icon name="chevronDown" size={16} />
      </summary>
      <div className="plan-step-body">
        {detail && <span lang={language}>{detail}</span>}
        {caption && (
          <span className="step-caption">
            <span className="step-caption-label">{t("planCaption")}</span> {caption}
          </span>
        )}
      </div>
    </details>
  );
}

function useFollowStep(current: number | undefined) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = list.current;
    const row = box?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!box || !row) return;
    // Reopening the section or resizing the side panel can hide the current row again.
    const observer = new ResizeObserver(() => revealStep(box, row));
    observer.observe(box);
    observer.observe(row);
    return () => observer.disconnect();
  }, [current]);
  return list;
}

function planPhase(run: AgentRun): Part | "review" | "starting" | "ended" {
  if (!isRunActive(run)) return "ended";
  if (run.status === "starting") return "starting";
  if (run.status === "running" || run.status === "takeover" || run.status === "action")
    return inSetup(run) ? "setup" : "plan";
  return "review";
}

function PlanPart({
  run,
  part,
  phase,
  ...actions
}: PlanStepsProps & { part: Part; phase: ReturnType<typeof planPhase> }) {
  const { t } = useTranslation();
  const setup = part === "setup";
  const steps = run[part];
  const heading = t(setup ? "planSetupHeading" : "planVideoHeading");
  const review = phase === "review";
  const active = phase === part;
  const progress = planProgress(run);
  const cursor = progress?.setup === setup ? progress.current : undefined;
  const current = active ? cursor : undefined;
  const list = useFollowStep(current);
  const stopped = run.status === "stopped" || run.status === "failed";
  const waiting = run.status === "takeover" || run.status === "action";
  const retry = waiting && (run.notice?.kind === "tab-read" || Boolean(run.notice?.controlIssue));
  const now = t(retry ? "planWaiting" : waiting ? "planYourTurn" : "planNow");
  // A step can be skipped or revisited. Only count reported steps that belong to this list.
  const marked = new Set(run.completedSteps?.[part]);
  const done = steps.filter((_, index) => marked.has(index + 1)).length;
  const past = phase === "ended" || (setup && phase === "plan");
  let state = "pending";
  if (active) state = waiting ? "waiting" : "current";
  else if (done === steps.length) state = "completed";
  else if (past && (done > 0 || cursor !== undefined)) state = "partial";
  const canEdit = run.status === "approval";
  // The checkbox responds immediately. The saved run remains authoritative on failure or revision.
  const [saving, setSaving] = useState<{ step: number; manual: boolean } | null>(null);
  const busy = actions.busy || saving !== null;

  function assign(step: number, manual: boolean): void {
    if (busy) return;
    setSaving({ step, manual });
    void actions.onAssign(part, step, manual).finally(() => setSaving(null));
  }

  return (
    <details
      className={setup ? "plan-phase plan-setup" : "plan-phase"}
      data-part={part}
      data-state={state}
      open={review || (active && run.status !== "takeover")}
    >
      <summary>
        <Icon name="chevronRight" size={16} />
        <span className="plan-phase-title">
          {heading}
          {active && (
            <span className="plan-phase-current">
              {current !== undefined || waiting ? now : t("runChoosing")}
              {current && <> · {t("planStepAt", { current })}</>}
            </span>
          )}
          {stopped && cursor && (
            <span className="plan-phase-stopped">
              {t("planStoppedAt", { current: cursor, total: steps.length })}
            </span>
          )}
        </span>
        <span className="plan-phase-count">
          {state === "completed" && <Icon name="circleCheck" size={16} />}
          {state === "partial" && <Icon name="pause" size={16} />}
          {active && <Icon name={retry ? "clock" : waiting ? "hand" : "arrowRight"} size={16} />}
          {review || (!run.completedSteps && !active)
            ? t("planStepCount", { count: steps.length })
            : t("planStepsMarked", { done, total: steps.length })}
        </span>
      </summary>
      <div className="plan-step-list" ref={list} tabIndex={0} role="region" aria-label={heading}>
        {setup && review && <p className="hint">{t("planSetupHelp")}</p>}
        <ol className="plan-steps">
          {steps.map((text, index) => {
            const step = index + 1;
            const pending = saving?.step === step;
            const manual = pending
              ? saving.manual
              : (run.manualSteps?.[part].includes(step) ?? false);
            const finished = marked.has(step);
            const here = step === current;
            const halted = stopped && step === cursor;
            const { title, detail } = stepDisplay(text);
            const status = finished
              ? t("planStepDone")
              : here
                ? now
                : t(past ? "planStepUnconfirmed" : "planStepPending");
            return (
              <li key={step} data-step={step} aria-current={here ? "step" : undefined}>
                {canEdit ? (
                  <label className="check plan-step-toggle">
                    <input
                      type="checkbox"
                      aria-label={t("planStepAutomatic", { section: heading, step, text: title })}
                      checked={!manual}
                      aria-disabled={busy}
                      aria-busy={pending}
                      onChange={(event) => assign(step, !event.currentTarget.checked)}
                    />
                  </label>
                ) : (
                  <span
                    className="plan-step-check"
                    data-done={finished}
                    role="img"
                    aria-label={status}
                    title={status}
                  >
                    {finished ? (
                      <Icon name="circleCheck" size={18} />
                    ) : here ? (
                      <Icon name="arrowRight" size={18} />
                    ) : null}
                  </span>
                )}
                <StepDetails
                  detail={detail}
                  caption={setup ? undefined : run.captions[index]}
                  language={run.draft.language}
                >
                  <span className="plan-step-number" aria-hidden="true">
                    {step}.
                  </span>{" "}
                  {here && <span className="now-tag">{now}</span>}
                  <span className="plan-step-title" lang={run.draft.language}>
                    {title}
                  </span>
                  {halted && <span className="plan-step-stopped">{t("planStepStopped")}</span>}
                  {manual ? (
                    <span className="plan-step-manual">
                      <Icon name="userRound" size={14} />
                      {t("planStepMe")}
                    </span>
                  ) : (
                    !setup &&
                    run.consequentialSteps.includes(step) && (
                      <span className="behalf-tag">{t("planOnYourBehalf")}</span>
                    )
                  )}
                </StepDetails>
                {canEdit && (
                  <StepMenu part={part} step={step} busy={busy} onEdit={actions.onEdit} />
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </details>
  );
}

export function PlanSteps(props: PlanStepsProps) {
  const { t } = useTranslation();
  const { run } = props;
  if (!run.plan.length) return null;
  const phase = planPhase(run);
  // Reset native disclosures only on a phase change, never for an update inside that phase.
  return (
    <div className="plan-tracker" data-phase={phase} key={`${run.id}-${phase}`}>
      {run.status === "approval" && (
        <p className="hint plan-assignment-help">{t("planAssignmentHelp")}</p>
      )}
      {run.setup.length > 0 && <PlanPart {...props} part="setup" phase={phase} />}
      <PlanPart {...props} part="plan" phase={phase} />
    </div>
  );
}
