"use client";

import type { SourceSync } from "@charthouse/contracts";
import { useActionState } from "react";

import { inputClass } from "@/components/ui";

import { runJob, setChart, setJob, setRolloutAutomation, setSource, type AutomationState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";
const initial: AutomationState = { error: null };

export function JobControls({ name, enabled }: { name: string; enabled: boolean }) {
  const [toggleState, toggle, toggling] = useActionState(setJob, initial);
  const [runState, run, running] = useActionState(runJob, initial);
  const error = toggleState.error ?? runState.error;
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-1">
        <form action={run}>
          <input type="hidden" name="name" value={name} />
          <button type="submit" disabled={running || !enabled} className={`${btn} border border-line-strong hover:bg-hover`}>
            {running ? "…" : "Run now"}
          </button>
        </form>
        <form action={toggle}>
          <input type="hidden" name="name" value={name} />
          <input type="hidden" name="enabled" value={enabled ? "false" : "true"} />
          <button type="submit" disabled={toggling} className={`${btn} ${enabled ? "text-muted hover:text-break" : "bg-accent text-on-accent hover:bg-accent/90"}`}>
            {enabled ? "Turn off" : "Turn on"}
          </button>
        </form>
      </div>
      {error && <span className="max-w-xs text-right text-xs text-break">{error}</span>}
    </div>
  );
}

export function SourceForm({ source }: { source: SourceSync }) {
  const [state, action, pending] = useActionState(setSource, initial);
  return (
    <form action={action} className="flex flex-wrap items-end gap-2">
      <input type="hidden" name="sourceId" value={source.id} />
      <label className="flex items-center gap-2 pb-2">
        <input type="checkbox" name="enabled" defaultChecked={source.enabled} />
        <span>Sync</span>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Every (hours)</span>
        <input name="intervalHours" type="number" min={0.25} max={168} step={0.25} defaultValue={source.intervalMinutes / 60} className={`${inputClass} w-24`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Only versions in range</span>
        <input name="versionRange" maxLength={200} defaultValue={source.versionRange ?? ""} placeholder="any newer stable" className={`${inputClass} w-44 font-mono`} />
      </label>
      <button type="submit" disabled={pending} className={`${btn} border border-line-strong hover:bg-hover`}>
        {pending ? "Saving…" : "Save"}
      </button>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
      {state.ok && !state.error && <span className="text-xs text-safe">Saved</span>}
    </form>
  );
}

export function AutoPublishForm({ chartId, registries, selected }: { chartId: string; registries: { id: string; name: string }[]; selected: string[] }) {
  const [state, action, pending] = useActionState(setChart, initial);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="chartId" value={chartId} />
      {registries.map((r) => (
        <label key={r.id} className="flex items-center gap-1.5">
          <input type="checkbox" name="registryIds" value={r.id} defaultChecked={selected.includes(r.id)} />
          <span>{r.name}</span>
        </label>
      ))}
      <button type="submit" disabled={pending} className={`${btn} border border-line-strong hover:bg-hover`}>
        {pending ? "Saving…" : "Save"}
      </button>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
      {state.ok && !state.error && <span className="text-xs text-safe">Saved</span>}
    </form>
  );
}

/** Rollout page: auto-advance and auto-start for one rollout. */
export function RolloutAutomationForm({ rolloutRef, autoAdvance, autoStart, stoppedReason, canManage }: { rolloutRef: string; autoAdvance: boolean; autoStart: boolean; stoppedReason: string | null; canManage: boolean }) {
  const [state, action, pending] = useActionState(setRolloutAutomation, initial);
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="ref" value={rolloutRef} />
      {stoppedReason && <p className="text-sm text-break">Auto-advance stopped: {stoppedReason}. Save again to turn it back on.</p>}
      <label className="flex items-start gap-2">
        <input type="checkbox" name="autoAdvance" defaultChecked={autoAdvance} disabled={!canManage} className="mt-1" />
        <span>
          Auto-advance: deliver the next wave once the current one is through its gate and bake time.
          <span className="block text-xs text-muted">Policies, freezes and failures stop it; it never approves anything.</span>
        </span>
      </label>
      <label className="flex items-start gap-2">
        <input type="checkbox" name="autoStart" defaultChecked={autoStart} disabled={!canManage} className="mt-1" />
        <span>
          Auto-start: start wave 1 as soon as approvals are complete.
          <span className="block text-xs text-muted">Only together with auto-advance.</span>
        </span>
      </label>
      {canManage && (
        <div className="flex items-center gap-3">
          <button type="submit" disabled={pending} className={`${btn} border border-line-strong hover:bg-hover`}>
            {pending ? "Saving…" : "Save"}
          </button>
          {state.error && <span className="text-sm text-break">{state.error}</span>}
          {state.ok && !state.error && <span className="text-sm text-safe">Saved</span>}
        </div>
      )}
    </form>
  );
}
