"use client";

import type { EnvironmentStage } from "@charthouse/contracts";
import { useActionState, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import { environmentAction, saveEnvironment, type EnvState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";
const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;

/** Create a stage (no `stage`) or edit one. */
export function StageForm({ stage, others, onDone }: { stage?: EnvironmentStage; others: string[]; onDone?: () => void }) {
  const [state, action, pending] = useActionState<EnvState, FormData>(async (prev, form) => {
    const out = await saveEnvironment(prev, form);
    if (out.ok) onDone?.();
    return out;
  }, { error: null });
  const [promote, setPromote] = useState(!!stage?.promotion);
  const allowed = stage?.allowedDrivers ?? DRIVERS;
  // Direct drivers never go below one approval (core/rollout directApprovalFloor): say so where 0 would apply to them.
  const [approvals, setApprovals] = useState(stage?.approvalsRequired === null || stage?.approvalsRequired === undefined ? "" : String(stage.approvalsRequired));
  const [direct, setDirect] = useState<Record<string, boolean>>({ helm: allowed.includes("helm"), managed: allowed.includes("managed") });
  const floored = approvals.trim() === "0" && (direct.helm || direct.managed);
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-3">
      {stage && <input type="hidden" name="id" value={stage.id} />}
      <label className="space-y-1">
        <span className="block text-xs text-muted">Name (matches the clusters&apos; environment)</span>
        <input name="name" required defaultValue={stage?.name} placeholder="prod-canary" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Approvals required</span>
        <input name="approvals" type="number" min={0} max={10} value={approvals} onChange={(e) => setApprovals(e.target.value)} placeholder="default (1, 2 if breaking)" className={inputClass} />
        <span className="block text-xs text-muted">Breaking CRD changes add one.</span>
        {floored && (
          <span role="note" className="block text-xs text-warn">
            0 applies to Flux and Argo CD clusters only: helm and managed clusters here still need 1 approval. Direct delivery has no Git review behind it, so Charthouse&apos;s approval is its only gate.
          </span>
        )}
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Bake time (minutes)</span>
        <input name="bakeMinutes" type="number" min={0} max={10080} defaultValue={stage?.bakeMinutes ?? 30} className={inputClass} />
        <span className="block text-xs text-muted">A wave here stays healthy this long before the next starts.</span>
      </label>
      <fieldset className="space-y-1 sm:col-span-3">
        <legend className="text-xs text-muted">Allowed drivers</legend>
        <div className="flex flex-wrap gap-4">
          {DRIVERS.map((d) => (
            <label key={d} className="flex items-center gap-1.5">
              <input type="checkbox" name={`driver-${d}`} defaultChecked={allowed.includes(d)} onChange={(e) => (d === "helm" || d === "managed" ? setDirect((x) => ({ ...x, [d]: e.target.checked })) : undefined)} />
              <span className="font-mono">{d}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="space-y-2 sm:col-span-3">
        <label className="flex items-center gap-2">
          <input type="checkbox" name="promote" checked={promote} onChange={(e) => setPromote(e.target.checked)} />
          <span className="font-medium">Promotion policy</span>
          <span className="text-xs text-muted">a version enters only after it has proven itself in an earlier environment</span>
        </label>
        {promote && (
          <div className="grid gap-3 rounded-md border border-line p-3 sm:grid-cols-4">
            <label className="space-y-1">
              <span className="block text-xs text-muted">Healthy in</span>
              <select name="from" defaultValue={stage?.promotion?.from ?? ""} className={inputClass}>
                <option value="">the previous stage</option>
                {others.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="block text-xs text-muted">On at least (clusters)</span>
              <input name="minClusters" type="number" min={1} max={1000} defaultValue={stage?.promotion?.minClusters ?? 3} className={inputClass} />
            </label>
            <label className="space-y-1">
              <span className="block text-xs text-muted">For at least (hours)</span>
              <input name="minHours" type="number" min={0} max={2160} defaultValue={stage?.promotion?.minHours ?? 24} className={inputClass} />
            </label>
            <label className="flex items-end gap-2 pb-2">
              <input type="checkbox" name="noFailures" defaultChecked={stage?.promotion?.noFailures ?? true} />
              <span>No failed target there</span>
            </label>
            <p className="text-xs text-muted sm:col-span-4">An environment with fewer clusters than this needs all of them.</p>
          </div>
        )}
      </fieldset>
      <label className="flex items-start gap-2 sm:col-span-3">
        <input type="checkbox" name="autoMergeKeepCurrent" defaultChecked={stage?.autoMergeKeepCurrent ?? false} className="mt-1" />
        <span>
          <span className="font-medium">Auto-merge keep-current PRs</span>
          <span className="block text-xs text-muted">Charthouse merges its own keep-current pull requests into this environment&apos;s GitOps repos once the forge reports the required checks passing. Other rollouts always wait for review. Off by default.</span>
        </span>
      </label>
      <div className="flex items-center gap-3 sm:col-span-3">
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Saving…" : stage ? "Save" : "Add environment"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Saved</span>}
      </div>
    </form>
  );
}

export function StageRowActions({ stage, others, first, last }: { stage: EnvironmentStage; others: string[]; first: boolean; last: boolean }) {
  const [state, action, pending] = useActionState<EnvState, FormData>(environmentAction, { error: null });
  const [editing, setEditing] = useState(false);
  return (
    <div className="flex flex-col items-end gap-2">
      <form action={action} className="flex gap-1">
        <input type="hidden" name="id" value={stage.id} />
        <button type="submit" name="action" value="up" disabled={pending || first} aria-label={`Move ${stage.name} earlier`} className={`${btn} border border-line-strong hover:bg-hover`}>
          ↑
        </button>
        <button type="submit" name="action" value="down" disabled={pending || last} aria-label={`Move ${stage.name} later`} className={`${btn} border border-line-strong hover:bg-hover`}>
          ↓
        </button>
        <button type="button" onClick={() => setEditing((e) => !e)} className={`${btn} border border-line-strong hover:bg-hover`}>
          {editing ? "Close" : "Edit"}
        </button>
        <ConfirmSubmit
          name="action"
          value="delete"
          disabled={pending}
          confirm={`Remove ${stage.name} from the pipeline? Its clusters keep running; no promotion policy, bake time or approval override applies to them afterwards.`}
          className={`${btn} text-muted hover:text-break`}
        >
          Remove
        </ConfirmSubmit>
      </form>
      {state.error && <span className="max-w-sm text-right text-xs text-break">{state.error}</span>}
      {editing && (
        <div className="w-full min-w-[min(100%,40rem)] rounded-md border border-line bg-panel-2 p-3 text-left">
          <StageForm stage={stage} others={others} onDone={() => setEditing(false)} />
        </div>
      )}
    </div>
  );
}
