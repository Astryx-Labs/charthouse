"use client";

import { useActionState, useState } from "react";

import { Field, inputClass } from "@/components/ui";

import { createChart, type CreateState } from "../authoring-actions";

const TEMPLATES = [
  { id: "web", name: "Web service", body: "Deployment, Service, HTTPRoute, HPA and PodDisruptionBudget, with our probe, resource and security defaults." },
  { id: "worker", name: "Worker", body: "Deployment with no Service, for queue consumers and background jobs." },
  { id: "cron", name: "CronJob", body: "Scheduled job with concurrency, history limits and a deadline." },
  { id: "operator", name: "Operator with CRDs", body: "Controller Deployment, RBAC and an example CRD that Charthouse versions as revisions." },
  { id: "library", name: "Library chart", body: "Shared helpers only, for other charts to depend on. Not installable on its own." },
  { id: "blank", name: "Blank", body: "Just Chart.yaml and an empty values.yaml. Design every template yourself in the editor." },
];

const INCLUDE = [
  { id: "httproute", label: "HTTPRoute (Gateway API)", on: true },
  { id: "hpa", label: "HorizontalPodAutoscaler", on: true },
  { id: "pdb", label: "PodDisruptionBudget", on: true },
  { id: "servicemonitor", label: "ServiceMonitor", on: false },
  { id: "externalsecret", label: "ExternalSecret", on: false },
];

export function NewChartForm() {
  const [state, action, pending] = useActionState<CreateState, FormData>(createChart, { error: null });
  const [template, setTemplate] = useState<string>(TEMPLATES[0]!.id);
  // Only templates that deploy a workload take an image; only the web service takes a port and extras.
  const hasImage = ["web", "worker", "cron", "operator"].includes(template);
  const isWeb = template === "web";
  return (
    <form action={action} className="space-y-6">
      <fieldset>
        <legend className="mb-3 text-xs font-medium tracking-wide text-muted uppercase">Template</legend>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {TEMPLATES.map((t, i) => (
            <label key={t.id} className="flex cursor-pointer flex-col gap-2 rounded-lg border border-line bg-panel p-4 has-checked:border-accent has-checked:bg-accent/5">
              <span className="flex items-center justify-between">
                <span className="font-semibold">{t.name}</span>
                <input type="radio" name="template" value={t.id} defaultChecked={i === 0} onChange={() => setTemplate(t.id)} className="size-4 accent-[var(--color-accent)]" />
              </span>
              <span className="leading-relaxed text-muted">{t.body}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <section className="space-y-5 rounded-lg border border-line bg-panel p-5">
        <h2 className="font-medium">Details</h2>
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label="Chart name" htmlFor="name" hint="Lowercase letters, digits and dashes. Can't be changed later.">
            <input id="name" name="name" required maxLength={53} pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" placeholder="billing-api" className={`${inputClass} font-mono`} />
          </Field>
          <Field label="App version" htmlFor="appVersion" hint="The image tag deployed by default.">
            <input id="appVersion" name="appVersion" placeholder="1.0.0" className={`${inputClass} font-mono`} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Description" htmlFor="description">
              <input id="description" name="description" maxLength={300} placeholder="One line for Chart.yaml" className={inputClass} />
            </Field>
          </div>
          {hasImage && (
            <Field label="Image repository" htmlFor="image">
              <input id="image" name="image" placeholder="ghcr.io/your-org/billing-api" className={`${inputClass} font-mono`} />
            </Field>
          )}
          {isWeb && (
            <Field label="Container port" htmlFor="port">
              <input id="port" name="port" type="number" min={1} max={65535} defaultValue={8080} className={`${inputClass} font-mono`} />
            </Field>
          )}
          {isWeb && (
          <fieldset className="sm:col-span-2">
            <legend className="mb-2 font-medium">Include (web service)</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2 text-fg-2">
              {INCLUDE.map((x) => (
                <label key={x.id} className="flex items-center gap-2">
                  <input type="checkbox" name="include" value={x.id} defaultChecked={x.on} className="size-4 accent-[var(--color-accent)]" />
                  {x.label}
                </label>
              ))}
            </div>
          </fieldset>
          )}
        </div>
      </section>

      {state.error && (
        <p role="alert" className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-break">
          {state.error}
        </p>
      )}
      <button type="submit" disabled={pending} className="inline-flex min-h-10 items-center rounded-md bg-accent px-4 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-60">
        {pending ? "Creating…" : "Create draft and open the editor"}
      </button>
    </form>
  );
}
