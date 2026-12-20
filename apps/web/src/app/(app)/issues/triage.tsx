"use client";

import type { Issue, IssueList } from "@charthouse/contracts";
import { useActionState } from "react";

import { inputClass } from "@/components/ui";

import { triageIssue, type TriageState } from "./actions";

const SNOOZE = [
  { hours: 1, label: "1 hour" },
  { hours: 4, label: "4 hours" },
  { hours: 24, label: "1 day" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "1 week" },
];

const BTN = "inline-flex min-h-10 flex-1 items-center justify-center rounded-md border border-line-strong bg-panel px-3 font-medium hover:bg-hover disabled:opacity-50";
const select = inputClass.replace("w-full", "w-full min-w-0");

/** Assign / Snooze / Acknowledge (or Reopen) for one issue, as one form: each button posts its own action. */
export function IssueTriage({ issue, members }: { issue: Issue; members: IssueList["members"] }) {
  const [state, action, pending] = useActionState<TriageState, FormData>(triageIssue, { error: null, done: null });
  const id = (s: string) => `triage-${s}`;
  return (
    <form action={action} className="grid gap-3 border-t border-line pt-4" aria-label="Triage">
      <input type="hidden" name="key" value={issue.key} />
      <div className="grid grid-cols-[1fr_auto] items-end gap-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={id("assignee")} className="block text-xs text-muted">
            Owner
          </label>
          <select id={id("assignee")} name="assignee" defaultValue={issue.assignee?.id ?? ""} className={select}>
            <option value="">Unassigned</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" name="action" value="assign" disabled={pending} className={BTN}>
          Assign
        </button>
      </div>
      <div className="grid grid-cols-[1fr_auto] items-end gap-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={id("hours")} className="block text-xs text-muted">
            Snooze for
          </label>
          <select id={id("hours")} name="hours" defaultValue="24" className={select}>
            {SNOOZE.map((s) => (
              <option key={s.hours} value={s.hours}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <button type="submit" name="action" value="snooze" disabled={pending} className={BTN}>
          Snooze
        </button>
      </div>
      <div className="space-y-1">
        <label htmlFor={id("note")} className="block text-xs text-muted">
          Note (optional, saved with snooze or acknowledge)
        </label>
        <input id={id("note")} name="note" maxLength={1000} defaultValue={issue.note ?? ""} className={inputClass} />
      </div>
      <div className="flex gap-2">
        {issue.status === "open" ? (
          <button type="submit" name="action" value="acknowledge" disabled={pending} className={BTN}>
            Acknowledge
          </button>
        ) : (
          <button type="submit" name="action" value="reopen" disabled={pending} className={BTN}>
            Reopen
          </button>
        )}
      </div>
      <p role="status" aria-live="polite" className="min-h-5 text-sm">
        {pending ? <span className="text-muted">Saving…</span> : state.error ? <span className="text-break">{state.error}</span> : state.done ? <span className="text-safe">{state.done}.</span> : null}
      </p>
    </form>
  );
}
