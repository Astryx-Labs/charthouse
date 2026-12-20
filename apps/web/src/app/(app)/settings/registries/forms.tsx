"use client";

import { parseEcrHost, PROVIDER_INFO, REGISTRY_PROVIDERS, suggestRegistryProvider, type RegistryProvider } from "@charthouse/core/registry";
import { useActionState, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import { createRegistry, deleteRegistry, publishVersion, type RegistryState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

export function AddRegistry() {
  const [state, action, pending] = useActionState<RegistryState, FormData>(createRegistry, { error: null });
  const [url, setUrl] = useState("");
  const [picked, setPicked] = useState<RegistryProvider | null>(null);
  const suggested = suggestRegistryProvider(url);
  const provider = picked ?? suggested;
  const info = PROVIDER_INFO[provider];
  const ecrRegion = provider === "ecr" ? (parseEcrHost(url.replace(/^oci:\/\//, "").split("/")[0] ?? "")?.region ?? "") : "";
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1">
        <span className="block text-xs text-muted">Name</span>
        <input name="name" required placeholder="ghcr" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Registry URL</span>
        <input name="url" required value={url} onChange={(e) => setUrl(e.target.value)} placeholder="oci://ghcr.io/acme/charts" className={`${inputClass} font-mono`} />
        <span className="block text-xs text-muted">
          Chart publishing pushes under the path (<code className="font-mono">oci://host/path</code>); a registry used only for images can be just{" "}
          <code className="font-mono">oci://host</code>.
        </span>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Provider</span>
        <select name="provider" value={provider} onChange={(e) => setPicked(e.target.value as RegistryProvider)} className={inputClass}>
          {REGISTRY_PROVIDERS.map((p) => (
            <option key={p} value={p}>
              {PROVIDER_INFO[p].label}
              {p === suggested && url ? " (suggested)" : ""}
            </option>
          ))}
        </select>
        {picked && picked !== suggested && url && (
          <button type="button" onClick={() => setPicked(null)} className="text-xs text-muted underline hover:text-fg">
            Use the suggestion for this host ({PROVIDER_INFO[suggested].label})
          </button>
        )}
      </label>
      {provider === "ecr" ? (
        <label className="space-y-1">
          <span className="block text-xs text-muted">AWS region</span>
          <input key={ecrRegion} name="region" defaultValue={ecrRegion} placeholder="eu-west-1" pattern="[a-z]{2}(-[a-z]+)+-\d" className={`${inputClass} font-mono`} />
          <span className="block text-xs text-muted">Read from the registry host when it is an ECR host; set it for a custom domain.</span>
        </label>
      ) : (
        <div className="hidden sm:block" />
      )}
      <label className="space-y-1">
        <span className="block text-xs text-muted">Credentials: secret name</span>
        <input name="credentialsRef" placeholder="charthouse-registry" className={`${inputClass} font-mono`} />
        <span className="block text-xs text-muted">
          A secret mounted at <code className="font-mono">/var/run/secrets/charthouse/oci/&lt;name&gt;/</code> with{" "}
          {info.secretKeys.map((k, i) => (
            <span key={k}>
              {i > 0 && " and "}
              <code className="font-mono">{k}</code>
            </span>
          ))}
          . {info.help} Never paste credentials here. Empty for an open registry.
        </span>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Pull secret in clusters (optional)</span>
        <input name="pullSecretName" placeholder="registry-pull" className={`${inputClass} font-mono`} />
        <span className="block text-xs text-muted">Rendered into Flux HelmRepository for private registries.</span>
      </label>
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Adding…" : "Add registry"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Added</span>}
      </div>
    </form>
  );
}

export function RemoveRegistry({ id, name, publications }: { id: string; name: string; publications: number }) {
  const [state, action, pending] = useActionState<RegistryState, FormData>(deleteRegistry, { error: null });
  return (
    <form action={action}>
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit
        disabled={pending}
        confirm={`Remove ${name}?${publications ? ` Its ${publications} publication records go too (the registry keeps the charts).` : ""}`}
        className={`${btn} text-muted hover:text-break`}
      >
        Remove
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function PublishVersion({ chartId, chartVersionId, registries }: { chartId: string; chartVersionId: string; registries: { id: string; name: string; url: string; published: boolean }[] }) {
  const [state, action, pending] = useActionState<RegistryState, FormData>(publishVersion, { error: null });
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="chartId" value={chartId} />
      <input type="hidden" name="chartVersionId" value={chartVersionId} />
      <div className="flex flex-wrap items-center gap-2">
        <select name="registryId" aria-label="Registry" className={`${inputClass.replace("w-full", "w-auto")} py-1.5`}>
          {registries.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name} ({r.url}){r.published ? " · published" : ""}
            </option>
          ))}
        </select>
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Publishing…" : "Publish"}
        </button>
      </div>
      {state.error && <p className="text-sm text-break">{state.error}</p>}
      {state.message && !state.error && <p className="font-mono text-xs text-safe">{state.message}</p>}
    </form>
  );
}
