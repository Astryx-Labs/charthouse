"use client";

import { useActionState } from "react";

import { inputClass } from "@/components/ui";

import { deleteBackup, runBackup, saveBackup, type BackupState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

const INTERVALS = [
  { m: 60, label: "every hour" },
  { m: 360, label: "every 6 hours" },
  { m: 1440, label: "daily" },
  { m: 10080, label: "weekly" },
];

export function BackupForm({ repos, current }: { repos: { id: string; name: string }[]; current: { repoId: string; pathPrefix: string; intervalMinutes: number; enabled: boolean } | null }) {
  const [state, action, pending] = useActionState<BackupState, FormData>(saveBackup, { error: null });
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-3">
      <label className="space-y-1">
        <span className="block text-xs text-muted">Repository</span>
        <select name="repoId" required defaultValue={current?.repoId ?? ""} className={inputClass}>
          <option value="" disabled>
            Choose a GitOps repo
          </option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Folder in the backup branch</span>
        <input name="pathPrefix" defaultValue={current?.pathPrefix ?? "charthouse"} placeholder="charthouse" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">How often</span>
        <select name="intervalMinutes" defaultValue={String(current?.intervalMinutes ?? 1440)} className={inputClass}>
          {INTERVALS.map((i) => (
            <option key={i.m} value={i.m}>
              {i.label}
            </option>
          ))}
          {current && !INTERVALS.some((i) => i.m === current.intervalMinutes) && <option value={current.intervalMinutes}>every {current.intervalMinutes} minutes</option>}
        </select>
      </label>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
        <label className="flex items-center gap-2">
          <input type="checkbox" name="enabled" defaultChecked={current?.enabled ?? true} /> Scheduled backups on
        </label>
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Saving…" : "Save"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.message && !state.error && <span className="text-sm text-safe">{state.message}</span>}
      </div>
    </form>
  );
}

export function BackupNow() {
  const [state, action, pending] = useActionState<BackupState>(runBackup, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <button type="submit" disabled={pending} className={`${btn} border border-line hover:bg-hover`}>
        {pending ? "Backing up…" : "Back up now"}
      </button>
      {state.error && <span className="text-sm text-break">{state.error}</span>}
      {state.message && !state.error && <span className="text-sm text-safe">{state.message}</span>}
    </form>
  );
}

export function TurnOff() {
  const [state, action, pending] = useActionState<BackupState>(deleteBackup, { error: null });
  return (
    <form action={action}>
      <button type="submit" disabled={pending} className={`${btn} border border-line hover:bg-hover`}>
        Turn off backups
      </button>
      {state.error && <span className="ml-2 text-sm text-break">{state.error}</span>}
    </form>
  );
}
