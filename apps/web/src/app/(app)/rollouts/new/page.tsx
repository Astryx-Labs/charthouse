import { plural } from "@charthouse/core/format";
import type { ChartDetail, RolloutPlan } from "@charthouse/contracts";
import type { Metadata } from "next";

import { Badge, ErrorNotice, PageHeader, Panel, SeverityBadge, inputClass } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";
import { PlanSignaturesSection } from "@/components/signatures";

import { CreateRemovalButton, CreateRolloutButton } from "../action-buttons";
import { DriverCounts, KindBadge, PlanNotes, UpgradePaths, WavesView } from "../plan-view";
import { RenderedChecksPanel } from "../rendered-view";
import { MigrationSteps } from "../migration-steps";

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  return { title: (await searchParams).kind === "remove" ? "Plan a removal" : "Plan a rollout" };
}
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ kind?: string; chart?: string; to?: string; environment?: string; env?: string | string[]; cluster?: string | string[]; driver?: string; label?: string; waves?: string; install?: string; ns?: string; release?: string }> };
const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;
const WAVES = [
  { value: "environments", label: "By environment (canary, then dev → staging → prod)" },
  { value: "canary", label: "Canary, then everything else" },
  { value: "single", label: "All at once (one wave)" },
  { value: "each", label: "One cluster at a time" },
] as const;
const list = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean);
const select = `${inputClass.replace("w-full", "w-auto")} py-1.5`;
// Kubernetes names (the API validates them too): a DNS-1123 label; Helm release names are at most 53.
const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export default async function NewRolloutPage({ searchParams }: Props) {
  const q = await searchParams;
  // kind=remove: take the chart's release off the slice's clusters instead of moving them to a version.
  const removal = q.kind === "remove";
  const client = api();
  const viewer = await getViewer();
  const [charts, clusters] = await Promise.all([client.charts.list({ includeArchived: false }), client.clusters.list()]);
  const deployable = charts.filter((c) => c.versionCount > 0 && c.type !== "library");
  const chartId = q.chart && deployable.some((c) => c.id === q.chart) ? q.chart : undefined;

  let chart: ChartDetail | null = null;
  if (chartId) chart = await client.charts.get({ id: chartId });
  const versions = chart?.versions.filter((v) => v.status !== "draft") ?? [];
  const toVersionId = versions.some((v) => v.id === q.to) ? q.to! : versions[0]?.id;

  const driver = DRIVERS.find((d) => d === q.driver);
  const pickedEnvs = [...new Set([...list(q.env), ...(q.environment ? [q.environment] : [])])];
  const pickedClusters = list(q.cluster).filter((id) => clusters.some((c) => c.id === id));
  const waves = WAVES.find((w) => w.value === q.waves)?.value;
  const slice = {
    environments: pickedEnvs.length ? pickedEnvs : undefined,
    clusterIds: pickedClusters.length ? pickedClusters : undefined,
    driver,
    label: q.label?.trim() || undefined,
    waves,
  };
  // First install where the chart isn't running: ticked, with a namespace and a release name (default: the chart's name).
  const installAsked = !removal && q.install === "on";
  const installNs = q.ns?.trim() ?? "";
  const installRelease = q.release?.trim() || chart?.name || "";
  const installError = !installAsked
    ? null
    : !installNs
      ? "Enter the namespace to install into."
      : installNs.length > 63 || !NAME.test(installNs)
        ? `"${installNs}" isn't a Kubernetes namespace (lowercase letters, digits and dashes, at most 63).`
        : installRelease.length > 53 || !NAME.test(installRelease)
          ? `"${installRelease}" isn't a Helm release name (lowercase letters, digits and dashes, at most 53).`
          : null;
  const install = installAsked && !installError ? { namespace: installNs, releaseName: installRelease } : undefined;
  let plan: RolloutPlan | null = null;
  let error: string | null = null;
  if (removal && chartId) {
    try {
      plan = await client.rollouts.planRemove({ chartId, slice });
    } catch (err) {
      error = errorMessage(err);
    }
  } else if (chartId && toVersionId) {
    try {
      plan = await client.rollouts.plan({ chartId, toVersionId, slice, ...(install ? { install } : {}) });
    } catch (err) {
      error = errorMessage(err);
    }
  }
  const environments = [...new Set(clusters.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  const labels = [...new Set(clusters.flatMap((c) => Object.entries(c.labels).map(([k, v]) => `${k}=${v}`)))].sort();

  return (
    <div className="space-y-6">
      {removal ? (
        <PageHeader
          crumbs={[
            { href: "/rollouts", label: "Rollouts" },
            { href: "/rollouts/new?kind=remove", label: "Plan a removal" },
          ]}
          title="Remove a chart from clusters"
          subtitle="Pick a chart and a slice of the fleet. Every cluster in it where the agent reports a release of the chart loses that release, wave by wave, once the plan is approved. It can't be undone."
        />
      ) : (
        <PageHeader
          crumbs={[
            { href: "/rollouts", label: "Rollouts" },
            { href: "/rollouts/new", label: "Plan" },
          ]}
          title="Plan a rollout"
          subtitle="Pick a chart version and a slice of the fleet. The plan shows every upgrade path, what each cluster's values become, who's held back, and the waves."
        />
      )}

      <Panel title="What and where">
        <form method="get" className="flex flex-wrap items-end gap-3">
          {removal && <input type="hidden" name="kind" value="remove" />}
          <label className="space-y-1">
            <span className="block text-xs text-muted">Chart</span>
            <select name="chart" defaultValue={chartId ?? ""} className={select}>
              <option value="" disabled>
                pick a chart
              </option>
              {deployable.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          {chart && !removal && (
            <label className="space-y-1">
              <span className="block text-xs text-muted">To version</span>
              <select name="to" defaultValue={toVersionId} className={`${select} font-mono`}>
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.version}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="space-y-1">
            <span className="block text-xs text-muted">Driver</span>
            <select name="driver" defaultValue={driver ?? ""} className={select}>
              <option value="">any</option>
              {DRIVERS.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-xs text-muted">Label</span>
            <input name="label" list="slice-labels" defaultValue={slice.label} placeholder="tier=edge" className={`${select} w-40 font-mono`} />
            <datalist id="slice-labels">
              {labels.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
          </label>
          <label className="space-y-1">
            <span className="block text-xs text-muted">Waves</span>
            <select name="waves" defaultValue={waves ?? "environments"} className={select}>
              {WAVES.map((w) => (
                <option key={w.value} value={w.value}>
                  {w.label}
                </option>
              ))}
            </select>
          </label>
          <fieldset className="basis-full space-y-1">
            <legend className="text-xs text-muted">Environments (none ticked: all)</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {environments.map((e) => (
                <label key={e} className="flex items-center gap-1.5">
                  <input type="checkbox" name="env" value={e} defaultChecked={pickedEnvs.includes(e)} />
                  {e}
                </label>
              ))}
            </div>
          </fieldset>
          <details className="basis-full rounded-md border border-line" open={pickedClusters.length > 0}>
            <summary className="cursor-pointer px-3 py-2 text-sm">
              Specific clusters {pickedClusters.length ? <span className="text-brass">({pickedClusters.length} picked)</span> : <span className="text-muted">(optional: only these clusters)</span>}
            </summary>
            <div className="grid max-h-72 gap-x-6 gap-y-1 overflow-y-auto border-t border-line px-3 py-2 sm:grid-cols-2 lg:grid-cols-3">
              {[...clusters]
                .sort((a, b) => (a.environment ?? "").localeCompare(b.environment ?? "") || a.name.localeCompare(b.name))
                .map((c) => (
                  <label key={c.id} className="flex items-center gap-1.5">
                    <input type="checkbox" name="cluster" value={c.id} defaultChecked={pickedClusters.includes(c.id)} />
                    <span className="font-medium">{c.name}</span>
                    <span className="text-xs text-muted">
                      {c.environment ?? "no env"} · {c.driver}
                    </span>
                  </label>
                ))}
            </div>
          </details>
          {chart && !removal && (installAsked || (plan?.notRunning ?? 0) > 0) && (
            <fieldset className="basis-full space-y-2 rounded-md border border-line px-3 py-2">
              <label className="flex items-center gap-1.5">
                <input type="checkbox" name="install" defaultChecked={installAsked} />
                <span className="font-medium">Install where it isn&apos;t running</span>
                {plan && plan.notRunning > 0 && (
                  <span className="text-xs text-muted">
                    ({plan.notRunning} {plan.notRunning === 1 ? "cluster" : "clusters"} in the slice don&apos;t run {chart.name})
                  </span>
                )}
              </label>
              <div className="flex flex-wrap items-end gap-3">
                <label className="space-y-1">
                  <span className="block text-xs text-muted">Namespace (must already exist)</span>
                  <input name="ns" defaultValue={installNs} placeholder="apps" maxLength={63} pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" className={`${select} w-48 font-mono`} />
                </label>
                <label className="space-y-1">
                  <span className="block text-xs text-muted">Release name</span>
                  <input name="release" defaultValue={installRelease} maxLength={53} pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" className={`${select} w-48 font-mono`} />
                </label>
              </div>
              <p className="text-xs text-muted">
                Charthouse creates the release, not the namespace: namespaces are platform-owned. New installs aren&apos;t revertable; to take one off later, plan a removal.
              </p>
              {installError && <p className="text-sm text-break">{installError}</p>}
            </fieldset>
          )}
          <button type="submit" className="min-h-9 rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
            {chart ? "Preview plan" : "Next"}
          </button>
        </form>
      </Panel>

      {error && <ErrorNotice>{error}</ErrorNotice>}

      {plan && removal && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-break/40 bg-panel px-4 py-3.5">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2 text-lg font-semibold">
                <KindBadge kind="remove" />
                <span>
                  {plan.chart.name} from {plan.targets.length} of {plural(plan.inSlice, "cluster")}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-muted">
                <SeverityBadge severity={plan.severity} />
                <span>
                  {plural(plan.waves.length, "wave")} · needs {plan.approvalsRequired} {plan.approvalsRequired === 1 ? "approval" : "approvals"} (not the drafter) · can&apos;t be undone
                </span>
              </div>
              {plan.notRunning > 0 && (
                <p className="text-sm text-muted">
                  {plan.notRunning} {plan.notRunning === 1 ? "cluster" : "clusters"} in the slice don&apos;t run {plan.chart.name}: nothing to remove there.
                </p>
              )}
              <DriverCounts targets={plan.targets} />
            </div>
            {viewer.can.plan.allowed ? (
              <CreateRemovalButton chartId={plan.chart.id} chart={plan.chart.name} slice={slice} clusters={plan.targets.length} disabled={!plan.targets.length || plan.blockedBy.length > 0} />
            ) : (
              <span className="text-sm text-muted">{viewer.can.plan.reason}</span>
            )}
          </div>
          {plan.blockedBy.length > 0 && (
            <section className="rounded-lg border border-break/40 bg-break/5 px-4 py-3.5">
              <h2 className="font-semibold text-break">Blocked by policy</h2>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-fg-2">
                {plan.blockedBy.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            </section>
          )}
          <PlanNotes notes={plan.notes} kind="remove" />
          {plan.waves.length > 0 ? (
            <WavesView waves={plan.waves} targets={plan.targets} kind="remove" />
          ) : (
            <Panel title="Waves">
              <p className="text-muted">No cluster in this slice runs {plan.chart.name}: nothing to remove.</p>
            </Panel>
          )}
        </>
      )}

      {plan && !removal && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-line bg-panel px-4 py-3.5">
            <div className="space-y-1.5">
              <div className="text-lg font-semibold">
                {plan.chart.name} → <span className="font-mono">{plan.toVersion.version}</span> on {plan.targets.length} of {plural(plan.inSlice, "cluster")}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-muted">
                <SeverityBadge severity={plan.severity} />
                <span>
                  {plural(plan.waves.length, "wave")} · needs {plan.approvalsRequired} {plan.approvalsRequired === 1 ? "approval" : "approvals"} (not the drafter)
                  {plan.severity === "breaking" && " and an acknowledgement of the breaking changes"}
                </span>
                {plan.excluded.filter((e) => e.blocked).length > 0 && <Badge tone="breaking">{plan.excluded.filter((e) => e.blocked).length} held back</Badge>}
              </div>
              <DriverCounts targets={plan.targets} />
            </div>
            {viewer.can.plan.allowed ? (
              <CreateRolloutButton chartId={plan.chart.id} toVersionId={plan.toVersion.id} slice={slice} install={install} disabled={!plan.targets.length || plan.blockedBy.length > 0} />
            ) : (
              <span className="text-sm text-muted">{viewer.can.plan.reason}</span>
            )}
          </div>
          {plan.blockedBy.length > 0 && (
            <section className="rounded-lg border border-break/40 bg-break/5 px-4 py-3.5">
              <h2 className="font-semibold text-break">Blocked by policy</h2>
              <ul className="mt-1.5 list-disc space-y-1 pl-5 text-fg-2">
                {plan.blockedBy.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
              <p className="mt-2 text-sm text-muted">
                Change the slice or waves (for example, roll out to the earlier environment first), or adjust the pipeline under Settings → Environments.
              </p>
            </section>
          )}
          <PlanNotes notes={plan.notes} />
          <UpgradePaths paths={plan.paths} excluded={plan.excluded} notRunning={plan.notRunning} toVersion={plan.toVersion.version} install={plan.install} />
          <RenderedChecksPanel checks={plan.renderedChecks} />
          <PlanSignaturesSection section={plan.signatures} />
          <MigrationSteps targets={plan.targets} />
          {plan.waves.length > 0 && <WavesView waves={plan.waves} targets={plan.targets} />}
        </>
      )}
    </div>
  );
}
