"use client";

import type { ArgoClusterSettings } from "@charthouse/contracts";
import { ARGO_DEFAULTS, checkArgoSettings } from "@charthouse/core/argocd";
import { useId } from "react";

import { inputClass } from "@/components/ui";

export const argoDefaults = (): ArgoClusterSettings => structuredClone(ARGO_DEFAULTS);

/** Why these settings can't be saved (core/argocd), or null. */
export const argoSettingsError = (v: ArgoClusterSettings) => checkArgoSettings(v);

const field = `${inputClass} py-1.5`;
const choice = "flex cursor-pointer items-start gap-2.5 rounded-md border border-line bg-panel p-2.5 has-checked:border-accent has-checked:bg-accent/5";

/**
 * Argo CD settings for one cluster: where Charthouse writes Applications (Argo CD's namespace), the AppProject, the
 * destination and the sync policy. With `name`, a hidden input carries them as JSON for a server action form.
 */
export function ArgoSettingsFields({ value, onChange, name, disabled }: { value: ArgoClusterSettings; onChange: (v: ArgoClusterSettings) => void; name?: string; disabled?: boolean }) {
  const id = useId();
  const error = argoSettingsError(value);
  const dest = value.destination;
  const set = (patch: Partial<ArgoClusterSettings>) => onChange({ ...value, ...patch });
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      {name && <input type="hidden" name={name} value={JSON.stringify(value)} />}
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-ns`} className="block space-y-1">
          <span className="block text-sm font-medium">Argo CD namespace</span>
          <input id={`${id}-ns`} value={value.namespace} onChange={(e) => set({ namespace: e.target.value.trim() })} maxLength={63} className={`${field} font-mono`} />
          <span className="block text-xs text-muted">Where Argo CD watches for Applications; Charthouse writes them there.</span>
        </label>
        <label htmlFor={`${id}-project`} className="block space-y-1">
          <span className="block text-sm font-medium">AppProject</span>
          <input id={`${id}-project`} value={value.project} onChange={(e) => set({ project: e.target.value.trim() })} maxLength={253} className={`${field} font-mono`} />
          <span className="block text-xs text-muted">The project Charthouse&apos;s Applications belong to.</span>
        </label>
      </div>

      <div role="radiogroup" aria-labelledby={`${id}-dest`} className="space-y-1.5">
        <span id={`${id}-dest`} className="block text-sm font-medium">
          Destination
        </span>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className={choice}>
            <input type="radio" name={`${id}-dest-kind`} checked={dest.kind === "in-cluster"} onChange={() => set({ destination: { kind: "in-cluster" } })} className="mt-0.5 size-4 accent-[var(--color-accent)]" />
            <span>
              <span className="block text-sm font-medium">Argo CD runs in this cluster</span>
              <span className="block text-xs break-all text-muted">server https://kubernetes.default.svc</span>
            </span>
          </label>
          <label className={choice}>
            <input type="radio" name={`${id}-dest-kind`} checked={dest.kind === "name"} onChange={() => set({ destination: { kind: "name", name: dest.kind === "name" ? dest.name : "" } })} className="mt-0.5 size-4 accent-[var(--color-accent)]" />
            <span>
              <span className="block text-sm font-medium">A cluster Argo CD knows by name</span>
              <span className="block text-xs text-muted">as in argocd cluster list</span>
            </span>
          </label>
          <label className={choice}>
            <input type="radio" name={`${id}-dest-kind`} checked={dest.kind === "server"} onChange={() => set({ destination: { kind: "server", server: dest.kind === "server" ? dest.server : "" } })} className="mt-0.5 size-4 accent-[var(--color-accent)]" />
            <span>
              <span className="block text-sm font-medium">An API server URL</span>
              <span className="block text-xs text-muted">the server Argo CD knows it by</span>
            </span>
          </label>
        </div>
        {dest.kind === "name" && (
          <label htmlFor={`${id}-dest-name`} className="block space-y-1">
            <span className="sr-only">Destination cluster name</span>
            <input id={`${id}-dest-name`} value={dest.name} onChange={(e) => set({ destination: { kind: "name", name: e.target.value.trim() } })} placeholder="prod-east" maxLength={253} className={`${field} font-mono`} />
          </label>
        )}
        {dest.kind === "server" && (
          <label htmlFor={`${id}-dest-server`} className="block space-y-1">
            <span className="sr-only">Destination API server URL</span>
            <input id={`${id}-dest-server`} value={dest.server} onChange={(e) => set({ destination: { kind: "server", server: e.target.value.trim() } })} placeholder="https://10.0.0.1:6443" maxLength={512} className={`${field} font-mono`} />
          </label>
        )}
      </div>

      <div role="radiogroup" aria-labelledby={`${id}-sync`} className="space-y-1.5">
        <span id={`${id}-sync`} className="block text-sm font-medium">
          Sync policy
        </span>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={choice}>
            <input type="radio" name={`${id}-sync-mode`} checked={value.sync.automated} onChange={() => set({ sync: { automated: true, prune: true, selfHeal: true } })} className="mt-0.5 size-4 accent-[var(--color-accent)]" />
            <span>
              <span className="block text-sm font-medium">Automated</span>
              <span className="block text-xs text-muted">Argo CD syncs each merged change itself.</span>
            </span>
          </label>
          <label className={choice}>
            <input type="radio" name={`${id}-sync-mode`} checked={!value.sync.automated} onChange={() => set({ sync: { automated: false, prune: false, selfHeal: false } })} className="mt-0.5 size-4 accent-[var(--color-accent)]" />
            <span>
              <span className="block text-sm font-medium">Manual</span>
              <span className="block text-xs text-muted">A person syncs each merged change in Argo CD; rollouts wait until it&apos;s Synced and Healthy.</span>
            </span>
          </label>
        </div>
        {value.sync.automated && (
          <div className="flex flex-wrap gap-4 pt-1 text-sm">
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={value.sync.prune} onChange={(e) => set({ sync: { ...value.sync, prune: e.target.checked } })} className="size-4 accent-[var(--color-accent)]" />
              Prune (delete objects a new chart version drops)
            </label>
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={value.sync.selfHeal} onChange={(e) => set({ sync: { ...value.sync, selfHeal: e.target.checked } })} className="size-4 accent-[var(--color-accent)]" />
              Self-heal (undo changes made outside Git)
            </label>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-break">
          {error}
        </p>
      )}
    </fieldset>
  );
}
