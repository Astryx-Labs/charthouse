"use client";

import type { ArgoClusterSettings, Driver } from "@charthouse/contracts";
import { useRouter } from "next/navigation";
import { useActionState, useId, useState, useTransition } from "react";

import { ArgoSettingsFields, argoDefaults, argoSettingsError } from "@/components/argocd-settings";
import { TypeToConfirm, useConfirm } from "@/components/confirm-dialog";
import { DRIVER_LABEL } from "@/components/fleet";
import { Tooltip } from "@/components/tooltip";
import { inputClass } from "@/components/ui";

import { repoAction, type RepoState } from "../../settings/gitops/actions";
import { addFleetLabel, deregisterCluster, updateClusterSettings, type BulkResult } from "../actions";

const btn = "inline-flex min-h-9 items-center rounded-md border border-line-strong px-3 font-medium hover:bg-hover disabled:opacity-60";
const field = `${inputClass} py-1.5`;

function Result({ r }: { r: BulkResult | null }) {
  return (
    <span role="status" className="text-sm">
      {r && <span className={r.ok ? "text-safe" : "text-break"}>{r.message}</span>}
    </span>
  );
}

/** Environment and region (clusters.update). The environment is locked while a rollout targets the cluster. */
export function EditPlacement({ clusterId, environment, region, locked }: { clusterId: string; environment: string | null; region: string | null; locked: string | null }) {
  const id = useId();
  const router = useRouter();
  const [env, setEnv] = useState(environment ?? "");
  const [reg, setReg] = useState(region ?? "");
  const [result, setResult] = useState<BulkResult | null>(null);
  const [pending, start] = useTransition();
  const dirty = env.trim() !== (environment ?? "") || reg.trim() !== (region ?? "");
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const edit = { ...(env.trim() !== (environment ?? "") ? { environment: env.trim() || null } : {}), ...(reg.trim() !== (region ?? "") ? { region: reg.trim() || null } : {}) };
          const r = await updateClusterSettings(clusterId, edit, "Saved");
          setResult(r);
          if (r.ok) router.refresh();
        });
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-env`} className="block space-y-1">
          <span className="block text-sm font-medium">Environment</span>
          <input id={`${id}-env`} value={env} onChange={(e) => setEnv(e.target.value)} disabled={!!locked} placeholder="prod" maxLength={63} className={field} aria-describedby={locked ? `${id}-lock` : undefined} />
        </label>
        <label htmlFor={`${id}-region`} className="block space-y-1">
          <span className="block text-sm font-medium">Region</span>
          <input id={`${id}-region`} value={reg} onChange={(e) => setReg(e.target.value)} placeholder="us-east-1" maxLength={63} className={field} />
        </label>
      </div>
      {locked && (
        <p id={`${id}-lock`} className="text-xs text-muted">
          {locked}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending || !dirty} className={btn}>
          {pending ? "Saving…" : "Save"}
        </button>
        <Result r={result} />
      </div>
    </form>
  );
}

const DRIVERS: Driver[] = ["flux", "argocd", "helm", "managed"];
const isGitops = (d: Driver) => d === "flux" || d === "argocd";

/**
 * Change the delivery driver (clusters.update). GitOps drivers need a repo; direct drivers start with direct
 * apply off, so the explicit opt-in below is still needed. Locked while a rollout targets the cluster.
 */
export function ChangeDriver({
  clusterId,
  name,
  current,
  currentRepoId,
  repos,
  locked,
}: {
  clusterId: string;
  name: string;
  current: Driver;
  currentRepoId: string | null;
  repos: { id: string; name: string; url: string }[];
  locked: string | null;
}) {
  const id = useId();
  const router = useRouter();
  const { ask, dialog } = useConfirm();
  const [to, setTo] = useState<Driver>(current);
  const [repo, setRepo] = useState(currentRepoId ?? repos[0]?.id ?? "");
  const [argo, setArgo] = useState(argoDefaults);
  const [result, setResult] = useState<BulkResult | null>(null);
  const [pending, start] = useTransition();
  const needsRepo = isGitops(to);
  const toArgo = to === "argocd" && to !== current;
  const ready = to !== current && (!needsRepo || !!repo) && (!toArgo || !argoSettingsError(argo));
  const consequence = isGitops(to)
    ? `Rollouts will propose ${name}'s changes as pull requests to ${repos.find((r) => r.id === repo)?.name ?? "the repo"}; merging deploys.${isGitops(current) ? "" : " Direct apply and apply CRDs are turned off and queued commands are cancelled."}`
    : `Rollouts will deliver through the agent in ${name}. Direct apply stays off until an owner or admin turns it on under Direct apply opt-ins; until then deliveries are held.${isGitops(current) ? " The GitOps repo is detached." : " The current opt-ins are turned off."}`;
  return (
    <form
      className="space-y-2"
      onSubmit={async (e) => {
        e.preventDefault();
        // Ask outside the transition: state set inside one waits for it, so the dialog would never show.
        if (!(await ask({ title: `Switch ${name} to ${DRIVER_LABEL[to]}?`, body: consequence, confirmLabel: `Switch to ${DRIVER_LABEL[to]}`, danger: true }))) return;
        start(async () => {
          const r = await updateClusterSettings(clusterId, { driver: to, ...(needsRepo ? { gitopsRepoId: repo } : {}), ...(toArgo ? { argocd: argo } : {}) }, `Switched to ${DRIVER_LABEL[to]}`);
          setResult(r);
          if (r.ok) router.refresh();
        });
      }}
    >
      {dialog}
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${id}-driver`} className="block space-y-1">
          <span className="block text-sm font-medium">Driver</span>
          <select id={`${id}-driver`} value={to} onChange={(e) => setTo(e.target.value as Driver)} disabled={!!locked} className={field} aria-describedby={locked ? `${id}-lock` : undefined}>
            {DRIVERS.map((d) => (
              <option key={d} value={d}>
                {DRIVER_LABEL[d]} ({isGitops(d) ? "GitOps" : "direct"})
              </option>
            ))}
          </select>
        </label>
        {needsRepo && to !== current && (
          <label htmlFor={`${id}-repo`} className="block space-y-1">
            <span className="block text-sm font-medium">GitOps repo</span>
            {repos.length ? (
              <select id={`${id}-repo`} value={repo} onChange={(e) => setRepo(e.target.value)} className={field}>
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="block text-sm text-warn">Connect a GitOps repo first (Settings → GitOps repos).</span>
            )}
          </label>
        )}
      </div>
      {locked && (
        <p id={`${id}-lock`} className="text-xs text-muted">
          {locked}
        </p>
      )}
      {toArgo && !locked && (
        <div className="space-y-2 rounded-md border border-line p-3">
          <h4 className="text-sm font-medium">Argo CD settings</h4>
          <ArgoSettingsFields value={argo} onChange={setArgo} />
        </div>
      )}
      {to !== current && !locked && <p className="text-xs text-muted">{consequence}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending || !ready || !!locked} className={btn}>
          {pending ? "Switching…" : "Change driver"}
        </button>
        <Result r={result} />
      </div>
    </form>
  );
}

/**
 * Argo CD settings (clusters.update argocd): Argo CD's namespace, the AppProject, the destination and the sync policy
 * every later delivery renders. Locked while a rollout targets the cluster (its files were planned with the old ones).
 */
export function ArgoSettingsForm({ clusterId, name, current, locked }: { clusterId: string; name: string; current: ArgoClusterSettings; locked: string | null }) {
  const router = useRouter();
  const [value, setValue] = useState<ArgoClusterSettings>(current);
  const [result, setResult] = useState<BulkResult | null>(null);
  const [pending, start] = useTransition();
  const dirty = JSON.stringify(value) !== JSON.stringify(current);
  const save = (next: ArgoClusterSettings | null, done: string) =>
    start(async () => {
      const r = await updateClusterSettings(clusterId, { argocd: next }, done);
      setResult(r);
      if (r.ok) router.refresh();
    });
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        save(value, `Saved ${name}'s Argo CD settings`);
      }}
    >
      <ArgoSettingsFields value={value} onChange={setValue} disabled={!!locked} />
      {locked && <p className="text-xs text-muted">{locked}</p>}
      <p className="text-xs text-muted">Applies to the next delivery: Applications Charthouse writes from then on use these settings. An adopted Application keeps its own.</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending || !dirty || !!locked || !!argoSettingsError(value)} className={btn}>
          {pending ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          disabled={pending || !!locked}
          onClick={() => {
            setValue(argoDefaults());
            save(null, "Back to the defaults");
          }}
          className={btn}
        >
          Use the defaults
        </button>
        <Result r={result} />
      </div>
    </form>
  );
}

/** The × on a label badge: removes the label (clusters.update) after an in-page confirm. */
export function RemoveLabel({ clusterId, name, labelKey, value }: { clusterId: string; name: string; labelKey: string; value: string }) {
  const router = useRouter();
  const { ask, dialog } = useConfirm();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      {dialog}
      <Tooltip label={`Remove label ${labelKey}`} side="top">
        <button
          type="button"
          aria-label={`Remove label ${labelKey}=${value}`}
          disabled={pending}
          onClick={async () => {
            if (!(await ask({ title: `Remove ${labelKey}=${value} from ${name}?`, body: "Rollout slices and values layers that match on this label stop matching this cluster.", confirmLabel: "Remove label", danger: true }))) return;
            start(async () => {
              const r = await updateClusterSettings(clusterId, { removeLabels: [labelKey] }, `Removed ${labelKey}`);
              if (r.ok) router.refresh();
              else setError(r.message);
            });
          }}
          className="-my-0.5 -mr-1 ml-1 inline-flex size-4 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </Tooltip>
      {error && (
        <span role="alert" className="ml-1 text-break">
          {error}
        </span>
      )}
    </>
  );
}

/** Danger zone: deregister the cluster after typing its name (clusters.deregister), then back to the fleet. */
export function DeregisterCluster({ clusterId, name, locked }: { clusterId: string; name: string; locked: string | null }) {
  const router = useRouter();
  return (
    <div className="space-y-2">
      <p className="text-muted">
        Removes {name} from the fleet: the agent token stops working right away, what the agent reported is cleared, and the cluster leaves lists, rollout slices and pages. Rollout history and the audit log keep it. Nothing in the cluster itself changes; uninstall the agent there yourself.
      </p>
      {locked && <p className="text-sm text-warn">{locked}</p>}
      <TypeToConfirm
        name={name}
        title={`Deregister ${name}?`}
        body="The agent token is revoked immediately. You can register a cluster with this name again later; it starts fresh."
        confirmLabel="Deregister cluster"
        trigger="Deregister cluster"
        disabled={!!locked}
        triggerClassName="inline-flex min-h-10 items-center rounded-md border border-break/50 bg-break/10 px-3.5 font-medium text-break hover:bg-break/20 disabled:opacity-50"
        onConfirm={async () => {
          const r = await deregisterCluster(clusterId, name);
          if (!r.ok) return r.message;
          router.push("/fleet");
          return null;
        }}
      />
    </div>
  );
}

/** Check that Charthouse can push branches and open PRs on the cluster's GitOps repo (gitops.check). */
export function CheckRepoAccess({ repoId }: { repoId: string }) {
  const [state, action, pending] = useActionState<RepoState, FormData>(repoAction, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="id" value={repoId} />
      <button type="submit" name="action" value="check" disabled={pending} className={btn}>
        {pending ? "Checking…" : "Check repo access"}
      </button>
      <span role="status" className="text-sm">
        {state.error && <span className="text-break">{state.error}</span>}
        {state.message && !state.error && <span className="text-safe">{state.message}</span>}
      </span>
    </form>
  );
}

/** Set a key=value label on this cluster (fleet.addLabel; an existing key is overwritten). */
export function AddLabel({ clusterId }: { clusterId: string }) {
  const id = useId();
  const router = useRouter();
  const [value, setValue] = useState("");
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await addFleetLabel({ ids: [clusterId] }, value);
          setResult(r);
          if (r.ok) {
            setValue("");
            router.refresh();
          }
        });
      }}
    >
      <label htmlFor={`${id}-label`} className="sr-only">
        Label (key=value)
      </label>
      <input id={`${id}-label`} value={value} onChange={(e) => setValue(e.target.value)} placeholder="team=payments" className={`${inputClass.replace("w-full", "w-56")} py-1.5`} />
      <button type="submit" disabled={pending || !value.trim()} className={btn}>
        {pending ? "Adding…" : "Add label"}
      </button>
      <span role="status" className="text-sm">
        {result && <span className={result.ok ? "text-safe" : "text-break"}>{result.message}</span>}
      </span>
    </form>
  );
}
