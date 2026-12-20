"use client";

import Link from "next/link";
import { useActionState, useState } from "react";

import { ArgoSettingsFields, argoDefaults, argoSettingsError } from "@/components/argocd-settings";
import { Field, inputClass } from "@/components/ui";

import { registerCluster, type RegisterState } from "../actions";
import { AgentInstall } from "../agent-install";

const DRIVERS = [
  { id: "flux", label: "Flux", hint: "Charthouse opens PRs in your Flux repo; Flux applies them." },
  { id: "argocd", label: "Argo CD", hint: "Charthouse opens PRs in your Argo CD apps repo." },
  { id: "helm", label: "Helm", hint: "The agent applies CRDs, then runs helm upgrade. Direct: approvals are the only gate." },
  { id: "managed", label: "Managed", hint: "The agent runs the whole rollout. Direct: approvals are the only gate." },
];

export function RegisterForm({ hubUrl }: { hubUrl: string }) {
  const [state, action, pending] = useActionState<RegisterState, FormData>(registerCluster, { status: "idle" });
  const [driver, setDriver] = useState(DRIVERS[0]!.id);
  const [argo, setArgo] = useState(argoDefaults);

  if (state.status === "done") {
    return (
      <div className="space-y-4">
        <AgentInstall name={state.name} token={state.agentToken} hubUrl={hubUrl} direct={state.direct} />
        <Link href={`/fleet/${state.clusterId}`} className="inline-flex min-h-10 items-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90">
          I&apos;ve saved the token: open {state.name}
        </Link>
      </div>
    );
  }

  return (
    <form action={action} className="space-y-5">
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Name" htmlFor="name" hint="Lowercase letters, digits and dashes, unique.">
          <input id="name" name="name" required pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" maxLength={63} placeholder="prod-use1-a" className={`${inputClass} font-mono`} />
        </Field>
        <Field label="Environment" htmlFor="environment">
          <input id="environment" name="environment" placeholder="prod" className={inputClass} />
        </Field>
        <Field label="Region" htmlFor="region">
          <input id="region" name="region" placeholder="us-east-1" className={inputClass} />
        </Field>
        <Field label="Labels" htmlFor="labels" hint="key=value, comma separated. Used for fleet slices and, later, RBAC.">
          <input id="labels" name="labels" placeholder="team=platform, tier=edge" className={`${inputClass} font-mono`} />
        </Field>
      </div>
      <fieldset>
        <legend className="mb-2 font-medium">Delivery driver</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {DRIVERS.map((d) => (
            <label key={d.id} className="flex cursor-pointer gap-3 rounded-md border border-line bg-panel p-3 has-checked:border-accent has-checked:bg-accent/5">
              <input type="radio" name="driver" value={d.id} checked={driver === d.id} onChange={() => setDriver(d.id)} className="mt-1 size-4 accent-[var(--color-accent)]" />
              <span>
                <span className="block font-medium">{d.label}</span>
                <span className="block text-muted">{d.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {driver === "argocd" && (
        <section aria-labelledby="argo-settings" className="space-y-2 rounded-md border border-line p-4">
          <h2 id="argo-settings" className="font-medium">
            Argo CD settings
          </h2>
          <p className="text-sm text-muted">The defaults fit Argo CD installed in this cluster. Change them later on the cluster&apos;s Settings tab.</p>
          <ArgoSettingsFields value={argo} onChange={setArgo} name="argocd" />
        </section>
      )}
      {state.status === "error" && (
        <p role="alert" className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-break">
          {state.message}
        </p>
      )}
      <button type="submit" disabled={pending || (driver === "argocd" && !!argoSettingsError(argo))} className="inline-flex min-h-10 items-center rounded-md bg-accent px-4 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-60">
        {pending ? "Registering…" : "Register and get the agent token"}
      </button>
    </form>
  );
}
