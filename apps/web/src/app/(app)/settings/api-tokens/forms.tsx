"use client";

import { useActionState, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { Field, inputClass } from "@/components/ui";

import { createToken, revokeToken, type CreateTokenState, type RevokeState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

export type LevelOption = { value: "read" | "plan" | "deliver" | "publish"; label: string; help: string };

export function CreateToken({ levels, environments, clusters }: { levels: LevelOption[]; environments: string[]; clusters: { value: string; label: string }[] }) {
  const [state, action, pending] = useActionState<CreateTokenState, FormData>(createToken, { status: "idle" });
  const [copied, setCopied] = useState(false);
  if (state.status === "done") {
    return (
      <div className="space-y-3">
        <p>
          <span className="font-medium">{state.name}</span>: copy the token now. Charthouse keeps only its hash and can&apos;t show it again.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-md border border-line bg-ink px-3 py-2 font-mono text-sm">{state.token}</code>
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(state.token).then(() => setCopied(true));
            }}
            className={`${btn} border border-line-strong hover:bg-hover`}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <pre className="overflow-x-auto rounded-md border border-line bg-ink p-3 font-mono text-xs text-muted">{`curl -X POST "$CHARTHOUSE_API/api/rpc/rollouts/list" \\
  -H "Authorization: Bearer $CHARTHOUSE_TOKEN" \\
  -H "content-type: application/json" -d '{"json":{}}'`}</pre>
      </div>
    );
  }
  return (
    <form action={action} className="grid gap-4 md:grid-cols-2">
      <Field label="Name" htmlFor="token-name" hint="What uses it">
        <input id="token-name" name="name" required maxLength={100} placeholder="GitHub Actions: release" className={inputClass} />
      </Field>
      <fieldset className="space-y-2 md:row-span-3">
        <legend className="mb-1.5 font-medium">Access</legend>
        {levels.map((l, i) => (
          <label key={l.value} className="flex items-start gap-2">
            <input type="radio" name="level" value={l.value} defaultChecked={i === 0} className="mt-1" />
            <span>
              <span className="font-medium">{l.label}</span> <span className="text-muted">— {l.help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className="space-y-3 rounded-md border border-line p-3">
        <legend className="px-1 text-xs text-muted">Scope (leave empty for the whole organization)</legend>
        <Field label="Environment" htmlFor="token-env">
          <select id="token-env" name="environment" defaultValue="" className={inputClass}>
            <option value="">any</option>
            {environments.map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Cluster labels" htmlFor="token-labels" hint="key=value, separated by commas">
          <input id="token-labels" name="labels" placeholder="team=payments" className={inputClass} />
        </Field>
        <Field label="One cluster" htmlFor="token-cluster">
          <select id="token-cluster" name="clusterId" defaultValue="" className={inputClass}>
            <option value="">any</option>
            {clusters.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>
      </fieldset>
      <label className="space-y-1">
        <span className="block font-medium">Expires</span>
        <select name="expiresInDays" defaultValue="90" className={inputClass}>
          <option value="7">in 7 days</option>
          <option value="30">in 30 days</option>
          <option value="90">in 90 days</option>
          <option value="365">in a year</option>
          <option value="">never</option>
        </select>
      </label>
      <p className="text-sm text-fg-2 md:col-span-2">
        Tokens never approve, never change members, roles, drivers or opt-ins, and never solo-approve. A token can&apos;t exceed you: if your access shrinks, so does the token&apos;s. Shown once; stored hashed.
      </p>
      <div className="md:col-span-2">
        <button type="submit" disabled={pending} className={`${btn} min-h-10 bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Creating…" : "Create token"}
        </button>
      </div>
      {state.status === "error" && <p className="text-sm text-break md:col-span-2">{state.message}</p>}
    </form>
  );
}

export function RevokeToken({ id, name }: { id: string; name: string }) {
  const [state, action, pending] = useActionState<RevokeState, FormData>(revokeToken, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit disabled={pending} confirm={`Revoke ${name}? Anything using it stops working right away.`} className={`${btn} text-muted hover:text-break`}>
        Revoke
      </ConfirmSubmit>
      {state.error && <span className="max-w-xs text-right text-xs text-break">{state.error}</span>}
    </form>
  );
}
