"use client";

import { useActionState } from "react";

import { Tooltip } from "@/components/tooltip";
import { inputClass } from "@/components/ui";

import { addAgeKey, deleteAgeKey, deleteStore, setCluster, setStore, type FormState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";
const primary = `${btn} bg-accent text-on-accent hover:bg-accent/90`;
const secondary = `${btn} border border-line hover:bg-hover`;

type ClusterOption = { id: string; name: string };

function ScopeFields({ clusters }: { clusters: ClusterOption[] }) {
  return (
    <>
      <label className="space-y-1">
        <span className="block text-xs text-muted">For</span>
        <select name="scopeKind" defaultValue="environment" className={inputClass}>
          <option value="environment">Environment</option>
          <option value="cluster">Cluster</option>
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Environment name, or cluster</span>
        <input name="scopeValue" required list="secret-clusters" placeholder="prod (or a cluster id)" className={inputClass} />
        <datalist id="secret-clusters">
          {clusters.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </datalist>
      </label>
    </>
  );
}

function Result({ state }: { state: FormState }) {
  return state.error ? <span className="text-sm text-break">{state.error}</span> : state.ok ? <span className="text-sm text-safe">Saved</span> : null;
}

export function AgeKeyForm({ clusters }: { clusters: ClusterOption[] }) {
  const [state, action, pending] = useActionState<FormState, FormData>(addAgeKey, { error: null });
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-4">
      <ScopeFields clusters={clusters} />
      <label className="space-y-1">
        <span className="block text-xs text-muted">Name</span>
        <input name="name" required maxLength={63} placeholder="prod flux key" className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">age public key</span>
        <input name="recipient" required placeholder="age1…" className={`${inputClass} font-mono`} />
      </label>
      <div className="flex items-center gap-3 sm:col-span-4">
        <button type="submit" disabled={pending} className={primary}>
          Add public key
        </button>
        <Result state={state} />
      </div>
    </form>
  );
}

export function StoreForm({ clusters }: { clusters: ClusterOption[] }) {
  const [state, action, pending] = useActionState<FormState, FormData>(setStore, { error: null });
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-5">
      <ScopeFields clusters={clusters} />
      <label className="space-y-1">
        <span className="block text-xs text-muted">Kind</span>
        <select name="kind" defaultValue="SecretStore" className={inputClass}>
          <option value="SecretStore">SecretStore</option>
          <option value="ClusterSecretStore">ClusterSecretStore</option>
        </select>
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Name template</span>
        <input name="nameTemplate" defaultValue="{namespace}-secret-store" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Provider</span>
        <select name="provider" defaultValue="aws-secrets-manager" className={inputClass}>
          <option value="aws-secrets-manager">AWS Secrets Manager</option>
          <option value="azure-keyvault">Azure Key Vault</option>
          <option value="vault">HashiCorp Vault</option>
          <option value="gcp-secret-manager">GCP Secret Manager</option>
        </select>
      </label>
      <div className="flex items-center gap-3 sm:col-span-5">
        <button type="submit" disabled={pending} className={primary}>
          Set store
        </button>
        <Result state={state} />
      </div>
    </form>
  );
}

export function DeleteButton({ id, kind }: { id: string; kind: "key" | "store" }) {
  const [state, action, pending] = useActionState<FormState, FormData>(kind === "key" ? deleteAgeKey : deleteStore, { error: null });
  return (
    <form action={action} className="inline">
      <input type="hidden" name="id" value={id} />
      <button type="submit" disabled={pending} className={secondary}>
        Remove
      </button>
      {state.error && <span className="ml-2 text-sm text-break">{state.error}</span>}
    </form>
  );
}

export function ClusterOptIns({ c }: { c: { id: string; driver: string; decryptInCluster: boolean; readSecretsInCluster: boolean; argocdSopsPlugin: boolean } }) {
  const [state, action, pending] = useActionState<FormState, FormData>(setCluster, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-3 text-sm">
      <input type="hidden" name="clusterId" value={c.id} />
      <Tooltip label="The spoke agent decrypts SOPS documents with its in-cluster charthouse-sops-age key and writes the Secrets" side="top" wrap>
        <label className="flex items-center gap-1">
          <input type="checkbox" name="decryptInCluster" defaultChecked={c.decryptInCluster} disabled={c.driver !== "helm" && c.driver !== "managed"} /> decrypt in-cluster
        </label>
      </Tooltip>
      <Tooltip label="The spoke agent may read Secrets in release namespaces to pass values-mode keys to Helm" side="top" wrap>
        <label className="flex items-center gap-1">
          <input type="checkbox" name="readSecretsInCluster" defaultChecked={c.readSecretsInCluster} disabled={c.driver !== "helm" && c.driver !== "managed"} /> read secrets in-cluster
        </label>
      </Tooltip>
      <Tooltip label="Argo CD has KSOPS / helm-secrets" side="top" wrap>
        <label className="flex items-center gap-1">
          <input type="checkbox" name="argocdSopsPlugin" defaultChecked={c.argocdSopsPlugin} disabled={c.driver !== "argocd"} /> Argo CD SOPS plugin
        </label>
      </Tooltip>
      <button type="submit" disabled={pending} className={secondary}>
        Save
      </button>
      <Result state={state} />
    </form>
  );
}
