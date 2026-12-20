"use client";

import { useActionState, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import { checkWatchNow, createWatch, rotateWebhookToken, type CheckState, type WatchFormState, type WebhookTokenState } from "./images-actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";
const secondary = `${btn} border border-line-strong hover:bg-hover`;

const TONE = { published: "text-safe", unchanged: "text-muted", waiting: "text-warn", failed: "text-break", busy: "text-muted" } as const;

export function CheckNow({ id, chartId }: { id: string; chartId: string }) {
  const [state, action, pending] = useActionState<CheckState, FormData>(checkWatchNow, { status: "idle" });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="chartId" value={chartId} />
      <button type="submit" disabled={pending} className={secondary}>
        {pending ? "Checking…" : "Check now"}
      </button>
      {state.status === "done" && <span className={`max-w-72 text-right text-xs ${TONE[state.outcome.result]}`}>{state.outcome.message}</span>}
      {state.status === "error" && <span className="max-w-72 text-right text-xs text-break">{state.message}</span>}
    </form>
  );
}

export function RotateWebhookToken({ id, chartId, url, configured }: { id: string; chartId: string; url: string; configured: boolean }) {
  const [state, action, pending] = useActionState<WebhookTokenState, FormData>(rotateWebhookToken, { status: "idle" });
  if (state.status === "done") {
    return (
      <div className="space-y-2">
        <p className="text-warn">Copy the token now: it isn&apos;t shown again. Only its hash is stored.</p>
        <pre className="overflow-x-auto rounded-md border border-line bg-ink p-3 font-mono text-xs">{state.token}</pre>
        <p className="text-xs text-muted">Send it with every call:</p>
        <pre className="overflow-x-auto rounded-md border border-line bg-ink p-3 font-mono text-xs">{`curl -X POST -H 'X-Charthouse-Token: ${state.token}' ${url}`}</pre>
      </div>
    );
  }
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="chartId" value={chartId} />
      {state.status === "error" && <p className="text-sm text-break">{state.message}</p>}
      <ConfirmSubmit
        disabled={pending}
        confirm={configured ? { body: "Issue a new webhook token? The current one stops working right away.", confirmLabel: "Rotate token" } : null}
        className={secondary}
      >
        {pending ? "Issuing…" : configured ? "Rotate webhook token" : "Create webhook token"}
      </ConfirmSubmit>
    </form>
  );
}

type Registry = { id: string; name: string; url: string };

export function WatchForm({ chartId, registries }: { chartId: string; registries: Registry[] }) {
  const [state, action, pending] = useActionState<WatchFormState, FormData>(createWatch, { error: null });
  const [kind, setKind] = useState<"semver" | "track">("semver");
  const [mode, setMode] = useState<"inline" | "split">("inline");
  if (registries.length === 0) return <p className="text-muted">Add the image&apos;s registry under Settings → Registries first: its URL and credentials are used to read tags.</p>;
  return (
    <form action={action} className="grid gap-4 sm:grid-cols-2">
      <input type="hidden" name="chartId" value={chartId} />
      <label className="space-y-1">
        <span className="block text-xs text-muted">Registry the image lives in</span>
        <select name="registryId" required className={inputClass}>
          {registries.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name} ({r.url.replace(/^oci:\/\//, "")})
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Repository</span>
        <input name="repository" required placeholder="acme/billing-api" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Policy</span>
        <select name="policyKind" value={kind} onChange={(e) => setKind(e.target.value as "semver" | "track")} className={inputClass}>
          <option value="semver">SemVer range: the highest matching tag</option>
          <option value="track">Track a tag: rebuild when its digest changes</option>
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">{kind === "semver" ? "Range (prereleases only if the range names one)" : "Tag"}</span>
        <input key={kind} name="policyValue" required placeholder={kind === "semver" ? ">=1.0.0 <2" : "main"} className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Write mode</span>
        <select name="mode" value={mode} onChange={(e) => setMode(e.target.value as "inline" | "split")} className={inputClass}>
          <option value="inline">inline: tag path gets tag@digest</option>
          <option value="split">split: tag and digest in their own paths</option>
        </select>
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="space-y-1">
          <span className="block text-xs text-muted">Tag path in values.yaml</span>
          <input name="tagPath" defaultValue="image.tag" className={`${inputClass} font-mono`} />
        </label>
        <label className="space-y-1">
          <span className="block text-xs text-muted">Digest path{mode === "split" ? "" : " (split mode)"}</span>
          <input name="digestPath" placeholder="image.digest" required={mode === "split"} disabled={mode !== "split"} className={`${inputClass} font-mono`} />
        </label>
      </div>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Version bump for each new image</span>
        <select name="bump" defaultValue="patch" className={inputClass}>
          <option value="patch">patch</option>
          <option value="minor">minor</option>
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Push new versions to</span>
        <select name="publishRegistryId" defaultValue="" className={inputClass}>
          <option value="">nowhere (catalog only)</option>
          {registries.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Check every (minutes, at least 5)</span>
        <input name="intervalMinutes" type="number" min={5} max={1440} defaultValue={15} className={inputClass} />
      </label>
      <label className="flex items-center gap-2 self-end pb-2">
        <input type="checkbox" name="setAppVersion" defaultChecked />
        <span>Set Chart.yaml appVersion to the tag</span>
      </label>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Saving…" : "Watch this image"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Watching. The first check runs within a minute, or use Check now.</span>}
      </div>
    </form>
  );
}
