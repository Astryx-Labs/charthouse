"use client";

import { useActionState, useState } from "react";

import { Badge, Field, inputClass } from "@/components/ui";

import { checkAccess, type CheckState } from "../actions";

type Option = { value: string; label: string };

export function CheckAccessForm({ subjects, actions, clusters, environments, defaultWho }: { subjects: { people: Option[]; tokens: Option[] }; actions: Option[]; clusters: Option[]; environments: string[]; defaultWho: string }) {
  const [state, action, pending] = useActionState<CheckState, FormData>(checkAccess, { error: null, result: null, asked: null });
  const [on, setOn] = useState("anything:");
  const r = state.result;
  return (
    <div className="space-y-5">
      <form action={action} className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end">
        <Field label="Person or token" htmlFor="check-who">
          <select id="check-who" name="who" defaultValue={defaultWho} className={inputClass}>
            <optgroup label="People">
              {subjects.people.map((p) => (
                <option key={p.value} value={`user:${p.value}`}>
                  {p.label}
                </option>
              ))}
            </optgroup>
            {subjects.tokens.length > 0 && (
              <optgroup label="API tokens">
                {subjects.tokens.map((t) => (
                  <option key={t.value} value={`token:${t.value}`}>
                    {t.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </Field>
        <Field label="Action" htmlFor="check-action">
          <select id="check-action" name="action" defaultValue="approve" className={inputClass}>
            {actions.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="On" htmlFor="check-on">
          <select id="check-on" name="on" value={on} onChange={(e) => setOn(e.target.value)} className={inputClass}>
            <option value="anything:">anywhere (any scope)</option>
            <option value="rollout:">a rollout…</option>
            {environments.length > 0 && (
              <optgroup label="Environments">
                {environments.map((e) => (
                  <option key={e} value={`environment:${e}`}>
                    every {e} cluster
                  </option>
                ))}
              </optgroup>
            )}
            {clusters.length > 0 && (
              <optgroup label="Clusters">
                {clusters.map((c) => (
                  <option key={c.value} value={`cluster:${c.value}`}>
                    {c.label}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </Field>
        <button type="submit" disabled={pending} className="inline-flex min-h-10 items-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-60">
          {pending ? "Checking…" : "Check"}
        </button>
        {on === "rollout:" && (
          <div className="md:col-span-4">
            <Field label="Rollout" htmlFor="check-rollout" hint="Every cluster the rollout touches is checked, and the approval rules apply">
              <input id="check-rollout" name="rolloutRef" placeholder="R-12" maxLength={40} className={`${inputClass} md:max-w-xs`} />
            </Field>
          </div>
        )}
      </form>
      {state.error && <p className="text-sm text-break">{state.error}</p>}
      {r && (
        <section aria-live="polite" className={`space-y-3 rounded-lg border px-4 py-3.5 ${r.allowed ? "border-safe/40 bg-safe/5" : "border-break/40 bg-break/5"}`}>
          <h2 className={`font-semibold ${r.allowed ? "text-safe" : "text-break"}`}>{r.summary}</h2>
          {r.clusters.length > 0 && (
            <ul className="space-y-2">
              {r.clusters.map((c) => (
                <li key={c.clusterId} className="flex gap-2">
                  <Badge tone={c.allowed ? "safe" : "breaking"}>{c.allowed ? "can" : "can't"}</Badge>
                  <span className="text-fg-2">
                    <span className="font-medium text-fg">{c.cluster}</span>
                    {c.environment && <span className="text-muted"> ({c.environment})</span>}: {c.reason}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {r.org && <p className="text-fg-2">{r.org.reason}</p>}
          {r.rules.map((rule) => (
            <p key={rule} className="text-fg-2">
              {rule}
            </p>
          ))}
          <p className="text-xs text-muted">The same explanation shows on disabled buttons, so people know whom to ask.</p>
        </section>
      )}
    </div>
  );
}
