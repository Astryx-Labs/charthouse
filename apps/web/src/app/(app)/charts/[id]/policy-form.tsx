"use client";

import type { VersionPolicy } from "@charthouse/contracts";
import { useActionState } from "react";

import { inputClass } from "@/components/ui";

import { saveChartPolicy, type PolicyState } from "./policy-actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

export function PolicyForm({ chartId, policy }: { chartId: string; policy: VersionPolicy }) {
  const [state, action, pending] = useActionState<PolicyState, FormData>(saveChartPolicy, { error: null });
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2">
      <input type="hidden" name="chartId" value={chartId} />
      <label className="space-y-1">
        <span className="block text-xs text-muted">Allowed ranges, one per line (empty: every version)</span>
        <textarea name="allowed" rows={3} defaultValue={policy.allowed.join("\n")} placeholder={"^1.14\n>=2.0.0 <3"} className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Blocked ranges, one per line</span>
        <textarea name="blocked" rows={3} defaultValue={policy.blocked.join("\n")} placeholder={"1.15.0\n>=1.16.0 <1.16.3"} className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Max skew (minor versions behind the newest approved)</span>
        <input name="maxMinorSkew" type="number" min={0} max={100} defaultValue={policy.maxMinorSkew ?? ""} placeholder="no limit" className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Skew applies in (environments, comma-separated; empty: all)</span>
        <input name="skewEnvironments" defaultValue={policy.skewEnvironments.join(", ")} placeholder="prod" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1 sm:col-span-2">
        <span className="block text-xs text-muted">End of life per version line: one per line, the line then the date</span>
        <textarea name="eol" rows={3} defaultValue={policy.eol.map((e) => `${e.line} ${e.date}`).join("\n")} placeholder={"1.13 2026-12-31\n1 2027-06-30"} className={`${inputClass} font-mono`} />
        <span className="block text-xs text-muted">The most specific line wins: 1.13 beats 1 for 1.13.x.</span>
      </label>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Saving…" : "Save policy"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Saved</span>}
      </div>
    </form>
  );
}
