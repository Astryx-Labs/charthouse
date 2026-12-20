"use client";

import type { DirectDelivery } from "@charthouse/contracts";
import Link from "next/link";
import { useActionState } from "react";

import { RelativeTime } from "@/components/time";
import { ConfirmSubmit } from "@/components/confirm-dialog";

import { setDirectOptIn, type OptInState } from "../actions";

const yesNo = (v: boolean | null | undefined) => (v === true ? <span className="text-safe">yes</span> : v === false ? <span className="text-break">no</span> : <span className="text-muted">unknown</span>);
const at = (iso: string | null) => (iso ? <> · <RelativeTime iso={iso} /></> : null);

function Toggle({ clusterId, which, on, label, confirmText }: { clusterId: string; which: "directApply" | "applyCrds" | "migrateStorage"; on: boolean; label: string; confirmText: string }) {
  const [state, action, pending] = useActionState<OptInState, FormData>(setDirectOptIn, { status: "idle" });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="clusterId" value={clusterId} />
      <input type="hidden" name="which" value={which} />
      <input type="hidden" name="on" value={on ? "false" : "true"} />
      <ConfirmSubmit
        disabled={pending}
        confirm={on ? null : { body: confirmText, confirmLabel: `Turn on ${label}` }}
        className={`inline-flex min-h-9 items-center rounded-md border px-3 font-medium disabled:opacity-60 ${on ? "border-line-strong hover:bg-hover" : "border-warn/60 text-warn hover:bg-warn/10"}`}
      >
        {pending ? "Saving…" : on ? `Turn off ${label}` : `Turn on ${label}`}
      </ConfirmSubmit>
      {state.status === "error" && <span className="text-sm text-break">{state.message}</span>}
    </form>
  );
}

/** Direct delivery for helm / managed clusters: the two opt-ins (off by default, audited) and what the agent can actually do. */
export function DirectDeliveryPanel({ s, canManage }: { s: DirectDelivery; canManage: boolean }) {
  const a = s.agent;
  const namespaces = a ? Object.entries(a.releases.namespaces) : [];
  return (
    <div className="space-y-4">
      <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2.5 text-fg-2">
        <span className="font-semibold text-warn">Direct apply changes this cluster without Git review.</span> Approved rollouts send this cluster&apos;s agent Ed25519-signed, single-use
        commands (<code className="font-mono">helm upgrade --install</code>, <code className="font-mono">helm rollback</code>); Charthouse&apos;s approvals and roles are the only gate.
        Applying CRDs is a separate opt-in: it needs cluster-scoped rights on <code className="font-mono">customresourcedefinitions</code>, and CRDs are never downgraded or deleted.
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <div className="font-medium">Direct apply: {s.directApply.on ? <span className="text-warn">on</span> : <span className="text-muted">off</span>}</div>
          {s.directApply.by && <p className="text-xs text-muted">Last changed by {s.directApply.by}{at(s.directApply.at)}</p>}
          {canManage && (
            <Toggle
              clusterId={s.clusterId}
              which="directApply"
              on={s.directApply.on}
              label="direct apply"
              confirmText="Turn on direct apply? Approved rollouts will run helm upgrade on this cluster through its agent, with no pull request in between."
            />
          )}
        </div>
        <div className="space-y-2">
          <div className="font-medium">Apply CRDs: {s.applyCrds.on ? <span className="text-warn">on</span> : <span className="text-muted">off</span>}</div>
          {s.applyCrds.by && <p className="text-xs text-muted">Last changed by {s.applyCrds.by}{at(s.applyCrds.at)}</p>}
          {canManage && (
            <Toggle
              clusterId={s.clusterId}
              which="applyCrds"
              on={s.applyCrds.on}
              label="apply CRDs"
              confirmText="Turn on CRD apply? The agent will server-side apply the CustomResourceDefinitions a rollout ships, cluster-wide, before upgrading the release."
            />
          )}
        </div>
      </div>

      {s.warnings.length > 0 && (
        <ul className="space-y-1 rounded-md border border-break/40 bg-break/5 px-3 py-2 text-sm text-break">
          {s.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      <div className="space-y-1.5">
        <div className="font-medium">What the agent can do</div>
        {a ? (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">Verifies signed commands</dt>
            <dd>{yesNo(a.commandsEnabled)}</dd>
            <dt className="text-muted">Helm</dt>
            <dd>{a.helm.available ? <span className="font-mono">{a.helm.version}</span> : <span className="text-break">not available (upgrade the agent)</span>}</dd>
            <dt className="text-muted">Patch CRDs (cluster-scoped)</dt>
            <dd>{yesNo(a.applyCrds)}</dd>
            <dt className="text-muted">Manage releases, all namespaces</dt>
            <dd>{yesNo(a.releases.allNamespaces)}</dd>
            {namespaces.length > 0 && (
              <>
                <dt className="text-muted">Per namespace</dt>
                <dd className="flex flex-wrap gap-x-2">
                  {namespaces.map(([ns, ok]) => (
                    <span key={ns} className={ok ? "text-safe" : "text-break"}>
                      {ns} {ok ? "✓" : "✗"}
                    </span>
                  ))}
                </dd>
              </>
            )}
            <dt className="text-muted">Reported</dt>
            <dd className="text-muted"><RelativeTime iso={a.reportedAt} /></dd>
          </dl>
        ) : (
          <p className="text-muted">Not reported yet. Agents report this when they run with COMMAND_PUBLIC_KEY (see the install snippet).</p>
        )}
        <p className="text-xs text-muted">
          Rights come from <code className="font-mono">deploy/agent/direct/rbac-direct.yaml</code> and <code className="font-mono">rbac-crds.yaml</code>, which you bind yourself; the agent
          checks them with SelfSubjectAccessReviews.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <Link href={`/fleet/${s.clusterId}/commands`} className="text-brass hover:underline">
          Commands log and audit trail
        </Link>
        <span className="text-muted">Hub signing key {s.signing.enabled ? <span className="font-mono">{s.signing.keyId}</span> : <span className="text-break">not configured</span>}</span>
      </div>
    </div>
  );
}

/**
 * Storage-version migrations, for every driver: what the opt-in allows, the RBAC it needs, and whether the agent can.
 * GitOps clusters too: a migration is an in-cluster data operation the agent performs, not a manifest change.
 */
export function StorageMigrationPanel({ s, canManage, gitops }: { s: DirectDelivery; canManage: boolean; gitops: boolean }) {
  const a = s.agent;
  const warnings = s.warnings.filter((w) => w.startsWith("Storage-version migrations"));
  return (
    <div className="space-y-4">
      <div className="space-y-2 text-fg-2">
        <p>
          When a rollout upgrades a chart whose new CRDs stop serving a version this cluster still stores (<code className="font-mono">status.storedVersions</code>), the agent can migrate
          first: it rewrites every object of that CRD in the current storage version (an unchanged update, retried on conflicts, rate limited), and only when all succeeded trims{" "}
          <code className="font-mono">storedVersions</code>. It never deletes or changes an object&apos;s content.
        </p>
        <p className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2">
          <span className="font-semibold text-warn">Can&apos;t be undone safely.</span> <code className="font-mono">helm rollback</code> won&apos;t revert a migration, and older chart versions may
          not read the rewritten objects. Rollouts say so before they run; each migration is a signed, single-use command of an approved rollout, recorded in the audit log.
        </p>
        {gitops && <p className="text-sm text-muted">The pull request follows once the migration is done. The agent needs COMMAND_PUBLIC_KEY (install snippet) to verify the hub&apos;s commands.</p>}
      </div>

      <div className="space-y-2">
        <div className="font-medium">Storage-version migrations: {s.migrateStorage.on ? <span className="text-warn">on</span> : <span className="text-muted">off</span>}</div>
        {s.migrateStorage.by && <p className="text-xs text-muted">Last changed by {s.migrateStorage.by}{at(s.migrateStorage.at)}</p>}
        {canManage && (
          <Toggle
            clusterId={s.clusterId}
            which="migrateStorage"
            on={s.migrateStorage.on}
            label="storage-version migrations"
            confirmText="Turn on storage-version migrations? Approved rollouts may have this cluster's agent rewrite custom resources in their storage version and trim CRD status.storedVersions. It can't be undone safely, and helm rollback won't revert it."
          />
        )}
      </div>

      {warnings.length > 0 && (
        <ul className="space-y-1 rounded-md border border-break/40 bg-break/5 px-3 py-2 text-sm text-break">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted">Verifies signed commands</dt>
        <dd>{a ? yesNo(a.commandsEnabled) : <span className="text-muted">not reported</span>}</dd>
        <dt className="text-muted">Patch CRD status (trim storedVersions)</dt>
        <dd>{a?.migrateStorage ? yesNo(a.migrateStorage.crdStatus) : <span className="text-muted">{a ? "agent predates migrations" : "not reported"}</span>}</dd>
      </dl>
      <p className="text-xs text-muted">
        Rights come from <code className="font-mono">deploy/agent/opt-in/rbac-storage-migration.yaml</code>, which you bind yourself: <code className="font-mono">patch</code> on{" "}
        <code className="font-mono">customresourcedefinitions/status</code>, and <code className="font-mono">get</code>/<code className="font-mono">list</code>/<code className="font-mono">update</code> on
        the custom resources of the groups you list (cluster-scoped). The agent checks them before each migration and writes nothing without them.
      </p>
    </div>
  );
}
