/**
 * Release removal rules: a remove rollout takes a chart's release off the
 * clusters in a slice, through the same plan → approval → waves → delivery →
 * health flow as upgrades. Pure: the domain layer feeds it what the catalog,
 * the GitOps repo and the spoke agents know.
 */
import type { RollbackRow, RollbackTargetInput, RollbackWaveInput } from "./rollback";
import { requiredApprovals, type Severity } from "./rollout";

export type RolloutKind = "upgrade" | "remove" | "adopt" | "rollback";
export const ROLLOUT_KINDS: RolloutKind[] = ["upgrade", "remove", "adopt", "rollback"];
type Driver = "flux" | "argocd" | "helm" | "managed";

/**
 * A removal deletes the release's workloads, and with them whatever data the
 * chart's own objects held, so it is never "safe": at least "warning".
 */
export const REMOVE_SEVERITY: Severity = "warning";

/**
 * Approvals a removal needs: what the plan's severity asks for, or the
 * environment pipeline's override, but never fewer than one person besides the
 * drafter, even where an environment needs no approval for upgrades.
 */
export function removalApprovals(policyApprovals?: number): number {
  return Math.max(1, policyApprovals ?? requiredApprovals(REMOVE_SEVERITY));
}

/** The note every removal plan shows (and every PR body / command log carries), in order. */
export function removalNotes(input: { chart: string; crds: string[]; drivers: Driver[] }): string[] {
  const drivers = new Set(input.drivers);
  const notes = [
    input.crds.length
      ? `Helm never deletes CRDs, so ${input.chart}'s CRDs stay on the cluster, and with them every custom resource of these kinds: ${input.crds.join(", ")}. Delete them by hand once nothing else uses them (deleting a CRD deletes all its objects).`
      : `Helm never deletes CRDs. ${input.chart} ships none in the versions these clusters run, so nothing CRD-related stays behind.`,
    "PersistentVolumeClaims created from a StatefulSet's volumeClaimTemplates aren't part of the release, so helm uninstall leaves them (and their volumes). Other objects the chart templates, PVCs included, are deleted with the release, along with their data unless the storage class retains it.",
    "Removal can't be undone by Charthouse: installing the chart again later is a fresh release (new revision history, new objects), not a rollback.",
  ];
  if (drivers.has("flux"))
    notes.push(
      "Flux: merging the PR removes <chart>.flux.yaml from the cluster's index. The bootstrap Kustomization (prune: true, as flux bootstrap sets it) then deletes the release's Flux Kustomization, which prunes the HelmRelease (prune: true), and helm-controller runs helm uninstall. The CRDs' Flux Kustomization (<release>-crds) is deleted too, but it has prune: false, so the CRDs stay. If your bootstrap Kustomization has prune: false, nothing is removed from the cluster until you delete the Flux Kustomization by hand.",
    );
  if (drivers.has("argocd"))
    notes.push(
      "Argo CD: merging the PR deletes the cluster's Application file. Argo CD deletes the chart's objects only if the live Application carries the resources-finalizer.argocd.argoproj.io finalizer; the Applications Charthouse generates don't, so by default the Application goes and the workloads keep running unmanaged. Add the finalizer to the live Application before merging if the objects should go, knowing it also deletes the CRDs the Application syncs (and every custom resource with them) unless they carry argocd.argoproj.io/sync-options: Delete=false. Charthouse counts the target as removed once the agent no longer reports the Application.",
    );
  if (drivers.has("helm") || drivers.has("managed"))
    notes.push("Helm and managed: the cluster's agent runs a signed helm-uninstall (helm uninstall <release> -n <namespace> --wait, with a timeout; hooks always run). Only on clusters with direct apply turned on.");
  return notes;
}

/** Why a remove rollout's waves can't be reverted (revertWave refuses with it, the rollback plan shows it). */
export const REMOVAL_NOT_REVERTABLE =
  "A removal can't be reverted: Charthouse can't bring a deleted release back. To run the chart there again, plan an upgrade rollout with \"Install where it isn't running\" (a fresh release).";

/** The rollback plan rows of a remove rollout: every wave irreversible. */
export function removalRollbackRows(waves: RollbackWaveInput[], targets: RollbackTargetInput[]): RollbackRow[] {
  return waves.map((w) => ({
    wave: w.n,
    name: w.name,
    clusters: targets.filter((t) => t.wave === w.n).map((t) => t.name),
    class: "irreversible" as const,
    reasons: targets.filter((t) => t.wave === w.n).map((t) => `${t.name}: release removed${t.fromVersion ? ` (was ${t.fromVersion})` : ""}`),
    action: `Not revertable. ${REMOVAL_NOT_REVERTABLE}`,
  }));
}

// ---------------------------------------------------------------------------
// Completion

/**
 * How long after a direct uninstall reported success the agent may still
 * report the release before the target fails: one report interval plus the
 * helm timeout, with room to spare.
 */
export const REMOVAL_TIMEOUT_MS = 15 * 60 * 1000;

export type RemovalState = "removed" | "waiting" | "stuck";

/**
 * Where a delivered remove target stands, from the agent's reports:
 * - removed: the agent no longer reports the release (namespace/name of this chart);
 * - stuck: a direct uninstall succeeded `timeoutMs` ago and the agent still
 *   reports the release in a report newer than that (GitOps targets never get
 *   stuck from here: when the PR is merged is up to people);
 * - waiting: otherwise.
 */
export function removalState(input: { present: boolean; observedAt: Date | null; deliveredAt: Date; direct: boolean; now?: Date; timeoutMs?: number }): RemovalState {
  if (!input.present) return "removed";
  if (!input.direct) return "waiting";
  const timeout = input.timeoutMs ?? REMOVAL_TIMEOUT_MS;
  const now = (input.now ?? new Date()).getTime();
  const deadline = input.deliveredAt.getTime() + timeout;
  return now >= deadline && (input.observedAt?.getTime() ?? 0) >= deadline ? "stuck" : "waiting";
}

// ---------------------------------------------------------------------------
// GitOps: what a removal deletes, what it keeps

const slug = (s: string) => s.replace(/[^a-z0-9.-]+/gi, "-").toLowerCase();
const join = (...parts: string[]) => parts.filter(Boolean).join("/").replace(/\/+/g, "/");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The files and directories that are one cluster's own for a chart (as renderDelivery lays them out), under the repo prefix. */
export function clusterChartPaths(input: { prefix: string; cluster: string; chart: string }) {
  const prefix = input.prefix.replace(/^\/+|\/+$/g, "");
  const dir = join(prefix, `clusters/${slug(input.cluster)}`);
  return {
    /** The cluster's directory (holds the Flux index). */
    clusterDir: dir,
    /** Flux: the overlay (kustomization.yaml, values-patch.yaml, secret files). */
    overlayDir: `${dir}/${input.chart}`,
    /** Flux: the Flux Kustomizations, listed in the cluster's index. */
    fluxFile: `${dir}/${input.chart}.flux.yaml`,
    /** Flux: the index entry for fluxFile. */
    fluxEntry: `${input.chart}.flux.yaml`,
    /** Argo CD: the Application, and the per-cluster secret files it may point at. */
    applicationFile: `${dir}/${input.chart}.application.yaml`,
    argoSecretNames: `${dir}/${input.chart}.secret-names.yaml`,
    argoSecretsDir: `${dir}/${input.chart}-secrets`,
    argoSecretValuesDir: `${dir}/${input.chart}-secret-values`,
  };
}

/**
 * The shared, per-chart locations a cluster's own files point at, as paths
 * relative to the repo prefix: version bases (`apps/<chart>/<version>`, for a
 * Flux overlay or a CRDs directory) and layer value files
 * (`apps/<chart>/values/<layer>.yaml`, for an Argo CD Application). Read from
 * file contents, so it works for whatever version a cluster is on in the repo.
 */
export function sharedReferences(content: string, chart: string): string[] {
  const c = escape(chart);
  const out = new Set<string>();
  for (const m of content.matchAll(new RegExp(`apps/${c}/values/[A-Za-z0-9._-]+\\.yaml`, "g"))) out.add(m[0]);
  for (const m of content.matchAll(new RegExp(`apps/${c}/([A-Za-z0-9._+-]+)/`, "g"))) if (m[1] !== "values") out.add(`apps/${chart}/${m[1]}`);
  return [...out].sort();
}

/**
 * Of the shared locations the removed clusters used, the ones no remaining
 * file references any more (safe to delete). `remaining` is the content of
 * every other cluster's files for the chart that stay in the repo.
 */
export function unreferenced(candidates: string[], remaining: string[], chart: string): string[] {
  const still = new Set(remaining.flatMap((c) => sharedReferences(c, chart)));
  return [...new Set(candidates)].filter((p) => !still.has(p)).sort();
}
