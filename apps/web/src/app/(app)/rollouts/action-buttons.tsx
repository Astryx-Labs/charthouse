"use client";

import { useActionState, useEffect, useRef } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { SoloApprove } from "./solo-approve";
import { Tooltip } from "@/components/tooltip";

import { createAdoption, createRemoval, createRollback, createRollout, rolloutAction, type ActionState } from "./actions";

const VARIANT = {
  primary: "bg-accent text-on-accent hover:bg-accent/90",
  secondary: "border border-line-strong hover:bg-hover",
  danger: "border border-break/50 text-break hover:bg-break/10",
} as const;

export type RolloutButton = {
  action: string;
  label: string;
  variant?: keyof typeof VARIANT;
  confirm?: string | { title?: string; body: string; confirmLabel?: string };
  disabled?: boolean;
  title?: string;
  /** Single-operator approval of a direct plan: the dialog asks for the password and the cluster names (`phrase`). */
  soloConfirm?: { phrase: string; password: boolean };
};

/** The rollout's actions as one form; each button posts its own action. `onDone` runs after each action that went through. */
export function RolloutActions({ rolloutRef, buttons, onDone, align = "end" }: { rolloutRef: string; buttons: RolloutButton[]; onDone?: () => void; align?: "start" | "end" }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(rolloutAction, { error: null });
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !pending && !state.error) onDone?.();
    was.current = pending;
  }, [pending, state, onDone]);
  if (!buttons.length) return null;
  return (
    <form action={action} className={`flex flex-col gap-1.5 ${align === "start" ? "items-start" : "items-end"}`}>
      <input type="hidden" name="ref" value={rolloutRef} />
      <div className={`flex flex-wrap gap-2 ${align === "start" ? "justify-start" : "justify-end"}`}>
        {buttons.map((b) => {
          if (b.soloConfirm) return <SoloApprove key={b.action} label={b.label} confirm={b.soloConfirm} pending={pending} error={state.error} disabled={pending || b.disabled} className={`inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:pointer-events-none disabled:opacity-50 ${VARIANT.primary}`} />;
          const button = (
            <ConfirmSubmit
              key={b.action}
              name="action"
              value={b.action}
              disabled={pending || b.disabled}
              confirm={b.confirm ? (typeof b.confirm === "string" ? { body: b.confirm, danger: b.variant === "danger" } : { ...b.confirm, danger: b.variant === "danger" }) : null}
              className={`inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:pointer-events-none disabled:opacity-50 ${VARIANT[b.variant ?? "secondary"]}`}
            >
              {b.label}
            </ConfirmSubmit>
          );
          // The wrapper takes the hover while the button is disabled, so the reason (b.title) still shows.
          return b.title ? (
            <Tooltip key={b.action} label={b.title} side="bottom" wrap>
              <span className="inline-flex">{button}</span>
            </Tooltip>
          ) : (
            button
          );
        })}
      </div>
      {pending && <span className="text-xs text-muted">Working…</span>}
      {state.error && <span className="max-w-md text-right text-sm text-break">{state.error}</span>}
    </form>
  );
}

export function CreateRolloutButton({ chartId, toVersionId, slice, install, disabled }: { chartId: string; toVersionId: string; slice: object; install?: object; disabled?: boolean }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(createRollout, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1.5">
      <input type="hidden" name="chartId" value={chartId} />
      <input type="hidden" name="toVersionId" value={toVersionId} />
      <input type="hidden" name="slice" value={JSON.stringify(slice)} />
      {install && <input type="hidden" name="install" value={JSON.stringify(install)} />}
      <Tooltip label="Promote each wave automatically once it's through its gate and bake time. Stops at the first refusal (policy, freeze, failure) and says why. Approvals are still needed." side="left" wrap>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" name="autoAdvance" className="accent-current" />
          Auto-advance waves after approval
        </label>
      </Tooltip>
      <Tooltip label="With auto-advance: also start wave 1 once the plan is approved. Without it, a person starts the rollout." side="left" wrap>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" name="autoStart" className="accent-current" />
          …and start it once approved
        </label>
      </Tooltip>
      <Tooltip label="One active rollout per cluster and release. Superseding aborts the older rollout, only while it hasn't delivered anything." side="left" wrap>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" name="supersede" className="accent-current" />
          Supersede an overlapping rollout that hasn&apos;t delivered
        </label>
      </Tooltip>
      <button type="submit" disabled={pending || disabled} className={`inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:opacity-50 ${VARIANT.primary}`}>
        {pending ? "Saving plan…" : "Save plan for approval"}
      </button>
      {state.error && <span className="max-w-md text-right text-sm text-break">{state.error}</span>}
    </form>
  );
}

/** Save a removal plan: destructive styling, and a confirmation that says it can't be undone. */
export function CreateAdoptionButton({ input, label, summary, disabled }: { input: { clusterId: string; namespace: string; name: string; managedBy: string; images?: string }; label: string; summary: string; disabled?: boolean }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(createAdoption, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1.5">
      {Object.entries(input).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <ConfirmSubmit
        disabled={pending || disabled}
        confirm={{ body: summary, confirmLabel: "Save adoption plan" }}
        className={`inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:opacity-50 ${VARIANT.primary}`}
      >
        {pending ? "Saving adoption plan…" : label}
      </ConfirmSubmit>
      {state.error && <span className="max-w-md text-right text-sm text-break">{state.error}</span>}
    </form>
  );
}

/** Save a rollback plan: asks first in an in-page dialog that repeats what it can't undo. */
export function CreateRollbackButton({ rolloutRef, clusterIds, summary, disabled }: { rolloutRef: string; clusterIds: string[] | null; summary: string; disabled?: boolean }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(createRollback, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1.5">
      <input type="hidden" name="ref" value={rolloutRef} />
      {clusterIds && <input type="hidden" name="clusterIds" value={JSON.stringify(clusterIds)} />}
      <Tooltip label="One active rollout per cluster and release. Superseding aborts the older rollout, only while it hasn't delivered anything." side="left" wrap>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" name="supersede" className="accent-current" />
          Supersede an overlapping rollout that hasn&apos;t delivered
        </label>
      </Tooltip>
      <ConfirmSubmit
        disabled={pending || disabled}
        confirm={{ body: summary, confirmLabel: "Save rollback plan", danger: true }}
        className={`inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:opacity-50 ${VARIANT.danger}`}
      >
        {pending ? "Saving rollback plan…" : "Save rollback plan for approval"}
      </ConfirmSubmit>
      {state.error && <span className="max-w-md text-right text-sm text-break">{state.error}</span>}
    </form>
  );
}

export function CreateRemovalButton({ chartId, chart, slice, clusters, disabled }: { chartId: string; chart: string; slice: object; clusters: number; disabled?: boolean }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(createRemoval, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1.5">
      <input type="hidden" name="chartId" value={chartId} />
      <input type="hidden" name="slice" value={JSON.stringify(slice)} />
      <Tooltip label="One active rollout per cluster and release. Superseding aborts the older rollout, only while it hasn't delivered anything." side="left" wrap>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" name="supersede" className="accent-current" />
          Supersede an overlapping rollout that hasn&apos;t delivered
        </label>
      </Tooltip>
      <ConfirmSubmit
        disabled={pending || disabled}
        confirm={{
          body: `Save a plan to remove ${chart} from ${clusters} ${clusters === 1 ? "cluster" : "clusters"}? It needs approval before anything is deleted, and once delivered it can't be undone.`,
          confirmLabel: "Save removal plan",
        }}
        className={`inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:opacity-50 ${VARIANT.danger}`}
      >
        {pending ? "Saving removal plan…" : "Save removal plan for approval"}
      </ConfirmSubmit>
      {state.error && <span className="max-w-md text-right text-sm text-break">{state.error}</span>}
    </form>
  );
}
