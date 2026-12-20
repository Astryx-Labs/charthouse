"use client";

import type { ExceptionPolicy } from "@charthouse/contracts";
import { useActionState } from "react";

import { inputClass } from "@/components/ui";
import { saveExceptionPolicy, type ExceptionResult } from "@/lib/exception-actions";

const initial: ExceptionResult = { error: null };

/** The exceptions policy (owners and admins): longest acceptance per severity, second approver, chart-wide. */
export function ExceptionPolicyForm({ policy }: { policy: ExceptionPolicy }) {
  const [state, action, pending] = useActionState(saveExceptionPolicy, initial);
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1">
        <span className="block text-xs text-muted">Longest acceptance, High and critical (days)</span>
        <input name="maxDaysHigh" type="number" min={1} max={365} required defaultValue={policy.maxDaysHigh} className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Longest acceptance, medium and low (days)</span>
        <input name="maxDaysOther" type="number" min={1} max={365} required defaultValue={policy.maxDaysOther} className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Second approver</span>
        <select name="secondApprover" defaultValue={policy.secondApprover} className={inputClass}>
          <option value="high_in_production">High and critical in production</option>
          <option value="high_everywhere">High and critical, every environment</option>
          <option value="never">Never (not recommended)</option>
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Who can accept chart-wide (every cluster)</span>
        <select name="chartScope" defaultValue={policy.chartScope} className={inputClass}>
          <option value="admins">Owners and admins</option>
          <option value="members">Every member</option>
        </select>
      </label>
      <p className="text-xs text-muted sm:col-span-2">Members can always accept one object or one release on its cluster. The reason is always required (20 characters at least). The organization&apos;s only member, its owner, is recorded as a solo-owner acceptance instead of a second approver, never through an API token.</p>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className="inline-flex min-h-9 items-center rounded-md bg-accent px-3 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50">
          {pending ? "Saving…" : "Save policy"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Saved</span>}
      </div>
    </form>
  );
}
