"use client";

import { useActionState, useState } from "react";

import { deleteScanPolicy, markNotAffected, refreshFeeds, rescanVersion, revokeNotAffected, saveScanPolicy, type SecurityActionState } from "@/lib/security-actions";

import { ConfirmSubmit } from "./confirm-dialog";
import { inputClass } from "./ui";

const btn = "inline-flex min-h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-3 font-medium disabled:opacity-50";
const secondary = `${btn} border border-line-strong bg-panel text-fg hover:bg-hover`;
const primary = `${btn} bg-accent text-on-accent hover:bg-accent/90`;
const initial: SecurityActionState = { error: null };

export function RescanButton({ chartVersionId, path }: { chartVersionId: string; path: string }) {
  const [state, action, pending] = useActionState(rescanVersion, initial);
  return (
    <form action={action} className="flex items-center gap-2">
      <input type="hidden" name="chartVersionId" value={chartVersionId} />
      <input type="hidden" name="path" value={path} />
      <button type="submit" disabled={pending} className={secondary}>
        {pending ? "Queuing…" : "Rescan"}
      </button>
      {state.ok && !state.error && <span className="text-xs text-safe">Queued</span>}
      {state.error && <span className="max-w-xs text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function RefreshFeedsButton() {
  const [state, action, pending] = useActionState(refreshFeeds, initial);
  return (
    <form action={action} className="flex items-center gap-2">
      <button type="submit" disabled={pending} className={secondary}>
        {pending ? "Asking…" : "Refresh feeds now"}
      </button>
      {state.ok && !state.error && <span className="text-xs text-safe">Runs on the next tick</span>}
      {state.error && <span className="max-w-xs text-xs text-break">{state.error}</span>}
    </form>
  );
}

/** "Mark not affected…": a reason is required; it's kept with the decision. */
export function NotAffectedButton({ cve, chartId, chart, images, path, label = "Not affected…" }: { cve: string; chartId: string | null; chart: string | null; images: string[]; path: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(markNotAffected, initial);
  if (state.ok && !state.error) return <span className="text-xs text-safe">Recorded</span>;
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="text-xs text-muted underline-offset-2 hover:text-fg hover:underline">
        {label}
      </button>
    );
  }
  return (
    <form action={action} className="grid min-w-64 gap-2 rounded-md border border-line bg-panel-2 p-3 text-left text-sm">
      <input type="hidden" name="cve" value={cve} />
      <input type="hidden" name="path" value={path} />
      {chartId && <input type="hidden" name="chartId" value={chartId} />}
      <div className="font-medium">
        <span className="font-mono">{cve}</span> doesn't affect us
      </div>
      <label className="space-y-1">
        <span className="block text-xs text-muted">For</span>
        <select name="scope" defaultValue={chartId ? "chart" : "image"} className={inputClass}>
          {chartId && <option value="chart">every version of {chart}</option>}
          {images.length > 0 && <option value="image">the image (any tag)</option>}
        </select>
      </label>
      {images.length > 0 && (
        <label className="space-y-1">
          <span className="block text-xs text-muted">Image (when scoped to an image)</span>
          <select name="image" defaultValue={images[0]} className={`${inputClass} font-mono`}>
            {images.map((i) => (
              <option key={i} value={i}>
                {i}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="space-y-1">
        <span className="block text-xs text-muted">Why (required, kept with the decision)</span>
        <textarea name="reason" required minLength={10} maxLength={2000} rows={3} placeholder="The vulnerable code path isn't reachable: we don't enable HTTP/2" className={inputClass} />
      </label>
      <div className="flex items-center gap-2">
        <button type="submit" disabled={pending} className={primary}>
          {pending ? "Saving…" : "Record decision"}
        </button>
        <button type="button" onClick={() => setOpen(false)} className={`${btn} text-muted hover:text-fg`}>
          Cancel
        </button>
      </div>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function RevokeButton({ id, cve, path }: { id: string; cve: string; path: string }) {
  const [state, action, pending] = useActionState(revokeNotAffected, initial);
  return (
    <form action={action} className="inline-flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="path" value={path} />
      <ConfirmSubmit disabled={pending} confirm={`Revoke the "not affected" decision for ${cve}? Policies count it again right away.`} className={`${btn} text-muted hover:text-break`}>
        Revoke
      </ConfirmSubmit>
      {state.error && <span className="max-w-xs text-right text-xs text-break">{state.error}</span>}
    </form>
  );
}

const RULE_LABEL: Record<string, string> = {
  "block-kev": "Block known-exploited CVEs (CISA KEV)",
  "block-critical-without-fix": "Block critical CVEs with no fix available",
  "block-critical": "Block every critical CVE",
  "block-epss": "Block when EPSS is at or above",
  "block-misconfig-high": "Block critical or high misconfigurations (accepted ones don't hold)",
};

export function ScanPolicyForm({ environments, policy }: { environments: string[]; policy?: { environment: string; mode: "warn" | "block"; rules: string[]; epssThreshold: number | null; blockUnscanned: boolean } }) {
  const [state, action, pending] = useActionState(saveScanPolicy, initial);
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1">
        <span className="block text-xs text-muted">Environment</span>
        {policy ? (
          <>
            <input type="hidden" name="environment" value={policy.environment} />
            <div className="py-2 font-mono">{policy.environment}</div>
          </>
        ) : (
          <select name="environment" required className={inputClass} defaultValue="">
            <option value="" disabled>
              pick an environment
            </option>
            {environments.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        )}
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Mode</span>
        <select name="mode" defaultValue={policy?.mode ?? "warn"} className={inputClass}>
          <option value="warn">Warn: show findings on plans, block nothing</option>
          <option value="block">Block: the rules below hold rollouts</option>
        </select>
      </label>
      <fieldset className="space-y-2 sm:col-span-2">
        <legend className="mb-1 text-xs text-muted">Rules</legend>
        {Object.entries(RULE_LABEL).map(([rule, label]) => (
          <label key={rule} className="flex flex-wrap items-center gap-2">
            <input type="checkbox" name={rule} defaultChecked={policy?.rules.includes(rule) ?? rule === "block-kev"} />
            <span>{label}</span>
            {rule === "block-epss" && (
              <span className="inline-flex items-center gap-1">
                <input name="epssPercent" type="number" min={1} max={100} step={1} defaultValue={policy?.epssThreshold !== null && policy?.epssThreshold !== undefined ? Math.round(policy.epssThreshold * 100) : ""} placeholder="10" className={`${inputClass} w-20`} aria-label="EPSS threshold in percent" />%
              </span>
            )}
          </label>
        ))}
        <label className="flex items-center gap-2">
          <input type="checkbox" name="blockUnscanned" defaultChecked={policy?.blockUnscanned ?? false} />
          <span>Hold versions that haven't been scanned</span>
        </label>
      </fieldset>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={primary}>
          {pending ? "Saving…" : policy ? "Save" : "Add policy"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Saved</span>}
      </div>
    </form>
  );
}

export function DeleteScanPolicy({ environment }: { environment: string }) {
  const [state, action, pending] = useActionState(deleteScanPolicy, initial);
  return (
    <form action={action} className="inline-flex flex-col items-end gap-1">
      <input type="hidden" name="environment" value={environment} />
      <ConfirmSubmit disabled={pending} confirm={`Remove the scan policy for ${environment}? Rollouts there won't be gated on vulnerabilities.`} className={`${btn} text-muted hover:text-break`}>
        Remove
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}
