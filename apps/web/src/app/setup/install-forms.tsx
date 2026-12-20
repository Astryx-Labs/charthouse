"use client";

import type { AgentInstallSummary, ArgoClusterSettings, ExistingRelease, InstallSettings } from "@charthouse/contracts";
import Link from "next/link";
import { useActionState, useEffect, useState, useTransition } from "react";

import { Field, inputClass } from "@/components/ui";

import { mintAgentInstall, planAdoptions, saveInstallSettings, type ActionState, type AdoptionResult, type MintState } from "./actions";
import { CodeBlock } from "./client";
import { primaryBtn, secondaryBtn } from "./styles";

type Driver = InstallSettings["driver"];
const DRIVER_TAB: Record<Driver, "flux" | "argocd" | "direct"> = { flux: "flux", argocd: "argocd", helm: "direct", managed: "direct" };

function Toggle({ name, label, hint, defaultChecked, disabled }: { name: string; label: string; hint?: string; defaultChecked: boolean; disabled?: boolean }) {
  return (
    <label className="flex items-start gap-2">
      {!disabled && <input type="hidden" name={`${name}-present`} value="1" />}
      <input type="checkbox" name={name} defaultChecked={defaultChecked} disabled={disabled} className="mt-1" />
      <span>
        {label}
        {hint && <span className="block text-xs text-muted">{hint}</span>}
      </span>
    </label>
  );
}

/**
 * The cluster step's driver-specific settings, as tabs (the cluster's own driver is the tab that saves; the others
 * explain what they would ask). Everything here is a name or a yes/no: never a key or a token.
 */
function argoDestination(d: ArgoClusterSettings["destination"]) {
  return d.kind === "in-cluster" ? "in-cluster (https://kubernetes.default.svc)" : d.kind === "name" ? `cluster named ${d.name}` : d.server;
}

export function ClusterSettingsForm({ settings, chartSecrets, argocd }: { settings: InstallSettings; chartSecrets: boolean; argocd: ArgoClusterSettings | null }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(saveInstallSettings, { error: null });
  const own = DRIVER_TAB[settings.driver];
  const [tab, setTab] = useState<"flux" | "argocd" | "direct">(own);
  const tabs = [
    { id: "flux", label: "Flux" },
    { id: "argocd", label: "Argo CD" },
    { id: "direct", label: "Helm / managed" },
  ] as const;
  return (
    <form action={action} className="grid gap-4">
      <input type="hidden" name="clusterId" value={settings.clusterId} />
      <div role="tablist" aria-label="Driver settings" className="flex flex-wrap gap-1 border-b border-line">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`-mb-px min-h-9 border-b-2 px-3 ${tab === t.id ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {t.label}
            {t.id === own && <span className="ml-1.5 text-xs text-muted">this cluster</span>}
          </button>
        ))}
      </div>
      <div role="tabpanel" className="grid gap-4">
        {tab !== own && <p className="text-sm text-muted">This cluster uses {settings.driver === "argocd" ? "Argo CD" : settings.driver === "flux" ? "Flux" : settings.driver === "helm" ? "Helm" : "agent-managed"} delivery; these settings apply to {tab === "direct" ? "Helm or managed" : tab === "flux" ? "Flux" : "Argo CD"} clusters.</p>}
        {tab === "flux" && (
          <>
            <Field
              label="Flux source for Charthouse's folder"
              htmlFor="fs"
              hint={settings.fluxSourceFrom === "agent" ? "Found by the agent; change it if your apps repo has its own GitRepository." : settings.fluxSourceFrom === "saved" ? "Saved for this cluster." : "The default. Once the agent reports, Charthouse suggests the GitRepository it finds."}
            >
              <input id="fs" name={own === "flux" ? "fluxSource" : undefined} disabled={own !== "flux"} defaultValue={`${settings.fluxSource.namespace}/${settings.fluxSource.name}`} list="fs-found" className={`${inputClass} font-mono`} />
              <datalist id="fs-found">
                {settings.detectedSources.map((s) => (
                  <option key={`${s.namespace}/${s.name}`} value={`${s.namespace}/${s.name}`}>
                    {s.url ?? ""}
                  </option>
                ))}
              </datalist>
            </Field>
            <Field label="SOPS decryption secret (only if you use SOPS)" htmlFor="fd" hint="The Secret the bootstrap Kustomization decrypts with, in flux-system. Empty: none (or sops-age when the organization has age keys).">
              <input id="fd" name={own === "flux" ? "sopsSecret" : undefined} disabled={own !== "flux"} defaultValue={settings.sopsSecret ?? ""} placeholder="sops-age" className={`${inputClass} font-mono`} />
            </Field>
          </>
        )}
        {tab === "argocd" &&
          (argocd ? (
            <div className="grid gap-2 text-sm">
              <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
                <dt className="text-muted">Argo CD namespace</dt>
                <dd className="font-mono text-xs">{argocd.namespace}</dd>
                <dt className="text-muted">AppProject</dt>
                <dd className="font-mono text-xs">{argocd.project}</dd>
                <dt className="text-muted">Destination</dt>
                <dd className="font-mono text-xs">{argoDestination(argocd.destination)}</dd>
                <dt className="text-muted">Sync</dt>
                <dd className="font-mono text-xs">{argocd.sync.automated ? `automated${argocd.sync.prune ? ", prune" : ""}${argocd.sync.selfHeal ? ", self-heal" : ""}` : "a person syncs"}</dd>
              </dl>
              <p className="text-muted">
                Set when the cluster was registered.{" "}
                <Link href={`/fleet/${settings.clusterId}?tab=settings`} className="underline hover:text-fg">
                  Change them in the cluster&apos;s settings
                </Link>
                : the bootstrap pull request and every Application Charthouse writes use them.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted">Argo CD clusters choose Argo CD&apos;s namespace, the AppProject, the destination and the sync policy when they&apos;re registered (and in their settings).</p>
          ))}
        {tab === "direct" && (
          <>
            <Field label="Namespaces Charthouse may deploy to" htmlFor="dn" hint="Comma or space separated. The agent gets admin in each of these, and nowhere else.">
              <input id="dn" name={own === "direct" ? "namespaces" : undefined} disabled={own !== "direct"} defaultValue={settings.namespaces.join(", ")} placeholder="apps, billing" className={`${inputClass} font-mono`} />
            </Field>
            <Toggle name="applyCrds" label="Apply CRDs" hint="Cluster-scoped rights on CustomResourceDefinitions. Applying still needs the cluster's opt-in on its page." defaultChecked={settings.applyCrds} disabled={own !== "direct"} />
            <Toggle name="helmHistory" label="Read Helm release history (needed)" hint="Helm keeps releases in Secrets: the agent lists them cluster-wide. Release values are never sent." defaultChecked={settings.helmHistory} disabled={own !== "direct"} />
            {(chartSecrets || settings.sopsAgeKey) && <Toggle name="sopsAgeKey" label="SOPS age key (only if chart secrets use it)" hint="Mounts the charthouse-sops-age Secret you create in the cluster. Charthouse never sees the key." defaultChecked={settings.sopsAgeKey} disabled={own !== "direct"} />}
          </>
        )}
        <details className="text-sm">
          <summary className="cursor-pointer text-muted hover:text-fg">More: storage migrations, hub address</summary>
          <div className="mt-3 grid gap-3">
            <Toggle name="migrateStorage" label="Storage-version migrations" hint="Rewrite custom resources in their storage version (groups the agent reports) and patch CRD status. Needs the cluster's opt-in too." defaultChecked={settings.migrateStorage} />
            <Toggle name="inClusterHub" label="Charthouse runs in this cluster" hint="The agent reaches Charthouse on its in-cluster service address instead of the public URL." defaultChecked={settings.inClusterHub} />
          </div>
        </details>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending} className={primaryBtn}>
          {pending ? "Saving…" : "Save settings"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && <span className="text-sm text-safe">{state.message}</span>}
      </div>
    </form>
  );
}

function useBlobUrl(text: string | undefined, type: string) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!text) return;
    const u = URL.createObjectURL(new Blob([text], { type }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [text, type]);
  return url;
}

/**
 * The agent step: what the install includes and doesn't, then one command with a one-time token (shown once,
 * valid an hour, single use). Offered again whenever settings change, not only before the first report.
 */
export function AgentInstallPanel({ clusterId, clusterName, summary, reporting }: { clusterId: string; clusterName: string; summary: AgentInstallSummary; reporting: boolean }) {
  const [minted, setMinted] = useState<MintState | null>(null);
  const [pending, start] = useTransition();
  const valuesUrl = useBlobUrl(minted?.valuesYaml, "application/yaml");
  return (
    <div className="grid gap-4">
      <div className="grid gap-2 sm:grid-cols-2">
        <section className="rounded-lg border border-safe/40 bg-safe/5 px-3.5 py-3 text-sm">
          <h3 className="mb-1 font-medium">Included</h3>
          <ul className="list-disc space-y-1 pl-4 text-fg-2">
            {summary.access.included.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </section>
        <section className="rounded-lg border border-line bg-panel-2 px-3.5 py-3 text-sm">
          <h3 className="mb-1 font-medium">Not included</h3>
          {summary.access.excluded.length ? (
            <ul className="list-disc space-y-1 pl-4 text-muted">
              {summary.access.excluded.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">Nothing else: the install grants only what&apos;s listed.</p>
          )}
        </section>
      </div>
      <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted">Hub address</dt>
        <dd className="font-mono text-xs break-all">{summary.hubUrl}</dd>
        <dt className="text-muted">Cluster id</dt>
        <dd className="font-mono text-xs break-all">{clusterId}</dd>
        <dt className="text-muted">Image</dt>
        <dd className="font-mono text-xs break-all">{summary.image}</dd>
        <dt className="text-muted">COMMAND_PUBLIC_KEY</dt>
        <dd className="font-mono text-xs break-all">
          {summary.commandPublicKey ? (
            <>
              {summary.commandPublicKey}
              <span className="block font-sans text-muted">{summary.commandKeyIncluded ? "Filled into the install: the agent verifies every command against it." : "Not needed by this install (no direct delivery or storage migrations)."}</span>
            </>
          ) : (
            <span className="font-sans text-warn">The API has no command-signing key yet{summary.commandKeyIncluded ? ": direct commands stay queued until it does." : "."}</span>
          )}
        </dd>
      </dl>
      {reporting && <p className="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-sm">The agent is running. After changing this cluster&apos;s settings (or when the signing key changes), generate a new install and apply it: the agent then has exactly the access listed here.</p>}
      {!minted?.applyCommand ? (
        <div className="grid gap-2">
          <div>
            <button type="button" disabled={pending} onClick={() => start(async () => setMinted(await mintAgentInstall(clusterId)))} className={primaryBtn}>
              {pending ? "Generating…" : reporting ? "Generate a new install" : "Generate the install command"}
            </button>
          </div>
          <p className="text-xs text-muted">
            One command with a one-time token, valid for an hour. The agent exchanges it for its own credential on first contact; it can&apos;t be reused.
            {summary.pendingUntil ? ` An earlier install is still usable until ${new Date(summary.pendingUntil).toLocaleTimeString()}.` : ""}
          </p>
          {minted?.error && <p className="text-sm text-break">{minted.error}</p>}
        </div>
      ) : (
        <div className="grid gap-3">
          <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2 text-sm">
            <span className="font-semibold text-warn">Shown once.</span> The token works one time, until {new Date(minted.expiresAt!).toLocaleTimeString()}. Charthouse keeps only its hash.
          </div>
          <CodeBlock label={`Install the agent on ${clusterName}`} text={minted.applyCommand} />
          <div className="flex flex-wrap items-center gap-2.5 text-sm">
            {valuesUrl && (
              <a href={valuesUrl} download={`${clusterName}-values.yaml`} className={secondaryBtn}>
                Download Helm values
              </a>
            )}
            <span className="text-xs text-muted">{`Or with Helm: helm install charthouse-agent oci://ghcr.io/astryx-labs/charts/charthouse-agent -n charthouse-agent --create-namespace -f ${clusterName}-values.yaml (same access, same one-time token)`}</span>
          </div>
          <button type="button" onClick={() => setMinted(null)} className={`${secondaryBtn} justify-self-start`}>
            Done
          </button>
        </div>
      )}
    </div>
  );
}

type Choice = "leave" | "adopt";

/** Existing releases: per release, leave it or adopt it; "Plan adoptions" creates adoption plans (each still needs its approvals). */
export function ExistingReleasesForm({ releases }: { releases: ExistingRelease[] }) {
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [result, setResult] = useState<AdoptionResult | null>(null);
  const [pending, start] = useTransition();
  const key = (r: ExistingRelease) => `${r.clusterId}|${r.managedBy}|${r.namespace}|${r.name}`;
  const picked = releases.filter((r) => choices[key(r)] === "adopt" && r.adoptable && r.chartId && r.versionInCatalog);
  const automation = releases.filter((r) => r.automation);
  const flux = automation.filter((r) => r.automation === "flux").length;
  const argo = automation.length - flux;
  return (
    <div className="grid gap-4">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] border-collapse text-left text-sm">
          <thead className="text-muted">
            <tr>
              <th scope="col" className="py-1.5 font-medium">
                Release
              </th>
              <th scope="col" className="py-1.5 font-medium">
                Delivered by
              </th>
              <th scope="col" className="py-1.5 font-medium">
                Choice
              </th>
            </tr>
          </thead>
          <tbody>
            {releases.map((r) => {
              const k = key(r);
              const choice = choices[k] ?? "leave";
              const needsImport = !r.chartId || !r.versionInCatalog;
              return (
                <tr key={k} className="border-t border-line/70 align-top">
                  <td className="py-2">
                    <b>{r.name}</b>
                    <span className="block font-mono text-xs text-muted">
                      {r.namespace} · {r.chart} {r.version} · {r.cluster}
                    </span>
                  </td>
                  <td className="py-2 text-fg-2">{r.deliveredBy === "gitops" ? `your repo (${r.managedBy === "argocd" ? "Argo CD" : "Flux"})` : "outside Git (plain Helm)"}</td>
                  <td className="py-2">
                    {!r.adoptable ? (
                      <span className="text-xs text-muted">Leave as is: a {r.managedBy === "helm" ? "plain Helm" : r.managedBy} release can&apos;t be adopted by this cluster&apos;s {r.driver} driver</span>
                    ) : (
                      <div role="radiogroup" aria-label={`Choice for ${r.name}`} className="inline-flex overflow-hidden rounded-md border border-line-strong">
                        <button type="button" role="radio" aria-checked={choice === "leave"} onClick={() => setChoices((c) => ({ ...c, [k]: "leave" }))} className={`px-2.5 py-1 ${choice === "leave" ? "bg-hover font-medium" : "text-muted hover:text-fg"}`}>
                          Leave as is
                        </button>
                        {needsImport ? (
                          <Link href={r.importHref} className="border-l border-line-strong px-2.5 py-1 text-muted hover:text-fg">
                            Import chart, then adopt
                          </Link>
                        ) : (
                          <button type="button" role="radio" aria-checked={choice === "adopt"} onClick={() => setChoices((c) => ({ ...c, [k]: "adopt" }))} className={`border-l border-line-strong px-2.5 py-1 ${choice === "adopt" ? "bg-hover font-medium" : "text-muted hover:text-fg"}`}>
                            Adopt
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-sm text-muted">Adopting keeps each release&apos;s name, namespace, chart and values: a pull request for Flux and Argo CD (two when a prune guard is needed first), recorded ownership for Helm and managed. Nothing restarts.</p>
      {automation.length > 0 && (
        <p className="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-sm">
          {flux > 0 && `${flux} release${flux === 1 ? " uses" : "s use"} Flux image automation. `}
          {argo > 0 && `${argo} release${argo === 1 ? " uses" : "s use"} Argo CD Image Updater. `}
          After adopting, you choose whether Charthouse takes over image updates (keep current) or {flux && argo ? "the automation" : flux ? "Flux" : "Argo CD Image Updater"} keeps doing it.
        </p>
      )}
      {result && (
        <div className="grid gap-1 text-sm">
          {result.planned?.map((p) => (
            <p key={p.ref} className="text-safe">
              {p.release}: planned as{" "}
              <Link href={`/rollouts/${p.ref}`} className="underline">
                {p.ref}
              </Link>{" "}
              (needs its approvals)
            </p>
          ))}
          {result.failed?.map((f) => (
            <p key={f.release} className="text-break">
              {f.release}: {f.message}
            </p>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex-1" />
        <button
          type="button"
          disabled={pending || !picked.length}
          onClick={() =>
            start(async () => {
              const r = await planAdoptions(picked.map((p) => ({ clusterId: p.clusterId, namespace: p.namespace, name: p.name, managedBy: p.managedBy })));
              setResult(r);
              setChoices({});
            })
          }
          className={primaryBtn}
        >
          {pending ? "Planning…" : `Plan adoptions for ${picked.length}`}
        </button>
      </div>
    </div>
  );
}
