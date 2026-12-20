"use client";

import { useActionState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { LocalDateTime } from "@/components/time";
import { inputClass } from "@/components/ui";

import { createFreeze, deleteFreeze, type FreezeState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

/** datetime-local values are the viewer's local time; the API takes ISO timestamps. */
const toIso = (local: FormDataEntryValue | null) => {
  const d = new Date(String(local ?? ""));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
};

export function AddFreeze({ environments }: { environments: string[] }) {
  const [state, action, pending] = useActionState<FreezeState, FormData>(async (prev, form) => {
    form.set("startsAt", toIso(form.get("startsLocal")));
    form.set("endsAt", toIso(form.get("endsLocal")));
    if (!form.get("startsAt") || !form.get("endsAt")) return { error: "Pick a start and an end" };
    return createFreeze(prev, form);
  }, { error: null });
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1">
        <span className="block text-xs text-muted">Environment</span>
        <select name="environment" defaultValue="" className={inputClass}>
          <option value="">every environment</option>
          {environments.map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Reason (shown on every plan it holds)</span>
        <input name="reason" required maxLength={300} placeholder="Holiday change freeze" className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Starts (your local time)</span>
        <input name="startsLocal" type="datetime-local" required className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Ends (your local time)</span>
        <input name="endsLocal" type="datetime-local" required className={inputClass} />
      </label>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Scheduling…" : "Schedule freeze"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Scheduled</span>}
      </div>
    </form>
  );
}

export function RemoveFreeze({ id, label }: { id: string; label: string }) {
  const [state, action, pending] = useActionState<FreezeState, FormData>(deleteFreeze, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit disabled={pending} confirm={`Lift the freeze on ${label}? Held rollouts can deliver again right away.`} className={`${btn} text-muted hover:text-break`}>
        Lift
      </ConfirmSubmit>
      {state.error && <span className="max-w-xs text-right text-xs text-break">{state.error}</span>}
    </form>
  );
}

/** A timestamp in the viewer's own time zone (rendered after mount, so server and client agree). */
/** An absolute date-time in the viewer's time zone: the shared formatter (components/time), 24-hour like everywhere else. */
export function LocalTime({ iso }: { iso: string }) {
  return <LocalDateTime iso={iso} />;
}
