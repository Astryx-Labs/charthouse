/**
 * Derivations for the cluster detail page (pure: no DB). getCluster
 * (clusters.ts) loads the rows and calls these:
 *
 * - deliveredBy: whether a Charthouse rollout put a running release there,
 *   the cluster's GitOps controller runs it from a repo Charthouse doesn't
 *   write, or it was installed outside Git.
 * - crdShippedBy: where a live CRD comes from when no tracked release owns it.
 * - clusterAttention: the "Needs attention" items.
 */

import { ownedByCharthouseObject, type ReleaseOrigin } from "@charthouse/core/adoption";

import { releaseKeyOf } from "@charthouse/core/argocd";

export type ManagedBy = "helm" | "flux" | "argocd";
export type DeliveredBy = { kind: "charthouse" | "gitops" | "outside"; rolloutRef?: string };

/** A rollout target on this cluster, as loaded for deliveredBy. */
export type DeliveryTarget = {
  ref: string;
  kind: "upgrade" | "remove" | "adopt" | "rollback";
  chart: string;
  releaseNamespace: string;
  releaseName: string;
  status: "pending" | "delivered" | "held" | "healthy" | "failed" | "skipped";
  createdAt: Date;
};

/**
 * Target statuses that mean the change reached the cluster: the agent reported the release on the target
 * version (healthy) or reported it unhealthy there (failed). `delivered` is only a proposal (an open PR or a
 * queued command), so it doesn't count.
 */
const REACHED = new Set<DeliveryTarget["status"]>(["healthy", "failed"]);

/**
 * How a running release got here. The newest rollout that reached this release (same namespace, name and
 * chart) decides: an upgrade or an adoption means Charthouse delivers it; a removal that reached it means Charthouse took it
 * off, so what runs now came from elsewhere. With no rollout behind it, a release whose live owner is the object
 * Charthouse writes for it (core/adoption ownedByCharthouseObject, from the agent's origin) is Charthouse's too.
 * Otherwise a Flux / Argo CD release is the GitOps repo's, and a plain Helm release was installed outside Git.
 */
export function deliveredBy(release: { namespace: string; name: string; chart: string; managedBy: ManagedBy; origin?: unknown; releaseName?: string | null; releaseNamespace?: string | null }, targets: DeliveryTarget[]): DeliveredBy {
  // Targets name the release by the key Charthouse plans on (release-key.ts: the Helm release for Argo CD).
  const key = releaseKeyOf(release);
  const newest = targets
    .filter((t) => REACHED.has(t.status) && t.releaseNamespace === key.namespace && t.releaseName === key.name && t.chart === release.chart)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (newest?.kind === "upgrade" || newest?.kind === "adopt" || newest?.kind === "rollback") return { kind: "charthouse", rolloutRef: newest.ref };
  if (!newest && release.managedBy !== "helm" && ownedByCharthouseObject(release, (release.origin ?? null) as ReleaseOrigin | null)) return { kind: "charthouse" };
  return release.managedBy === "helm" ? { kind: "outside" } : { kind: "gitops" };
}

// ---------------------------------------------------------------------------
// CRDs

export type CrdShippedBy = { kind: "release" | "catalog" | "running" | "source"; name: string; version: string | null; chartId: string | null };

/** Installers whose CRDs show up on clusters without a Helm chart behind them, by API group suffix. */
const KNOWN_SOURCES: [suffix: string, source: string][] = [
  ["toolkit.fluxcd.io", "Flux"],
  ["argoproj.io", "Argo CD"],
  ["cattle.io", "k3s"],
];

const groupOf = (crdName: string) => crdName.slice(crdName.indexOf(".") + 1);

/**
 * Where an untracked live CRD comes from, best effort:
 * 1. a catalog chart ships a CRD of that name (any version) → that chart;
 * 2. a running release's chart name appears in the API group ("external-secrets" in external-secrets.io,
 *    generators.external-secrets.io) → that chart, not imported;
 * 3. a known installer by group (Flux, Argo CD, k3s);
 * else null ("no running release ships these").
 */
export function crdShippedBy(
  crd: { name: string; group?: string },
  catalogShippers: { chart: string; chartId: string }[],
  running: { chart: string; version: string; inCatalog: boolean }[],
): CrdShippedBy | null {
  const fromCatalog = catalogShippers[0];
  if (fromCatalog) return { kind: "catalog", name: fromCatalog.chart, version: null, chartId: fromCatalog.chartId };
  const group = (crd.group || groupOf(crd.name)).toLowerCase();
  const labels = group.split(".");
  // Longest chart name first, so "external-secrets-operator" wins over "external-secrets".
  const hit = [...running]
    .filter((r) => !r.inCatalog && r.chart.length >= 3)
    .sort((a, b) => b.chart.length - a.chart.length)
    .find((r) => {
      const name = r.chart.toLowerCase();
      return labels.includes(name) || labels.includes(name.replace(/^fips-/, ""));
    });
  if (hit) return { kind: "running", name: hit.chart, version: hit.version, chartId: null };
  const source = KNOWN_SOURCES.find(([suffix]) => group === suffix || group.endsWith(`.${suffix}`));
  return source ? { kind: "source", name: source[1], version: null, chartId: null } : null;
}

// ---------------------------------------------------------------------------
// Needs attention

export type AttentionItem = {
  kind: "coverage" | "stability" | "security" | "drift" | "agent";
  tone: "breaking" | "warning" | "info";
  message: string;
  release?: { namespace: string; name: string; managedBy: ManagedBy };
  charts?: string[];
};

/** Restarts at or above this make a release worth a look. */
export const RESTARTS_ATTENTION = 5;
/** An agent silent this long is stale (as on the fleet page). */
export const AGENT_STALE_MS = 60 * 60 * 1000;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function clusterAttention(
  input: {
    lastSeenAt: Date | null;
    releases: { namespace: string; name: string; chart: string; managedBy: ManagedBy; inCatalog: boolean; health: { workloads: number; restarts: number; crashLooping: number } | null }[];
    drift: { behind: number; ahead: number; modified: number };
    vulnerabilities: { critical: number; kev: number } | null;
  },
  now = new Date(),
): AttentionItem[] {
  const out: AttentionItem[] = [];
  if (!input.lastSeenAt) {
    out.push({ kind: "agent", tone: "warning", message: "The agent hasn't reported yet: releases, CRDs and drift show up after its first report" });
  } else if (now.getTime() - input.lastSeenAt.getTime() > AGENT_STALE_MS) {
    const h = Math.round((now.getTime() - input.lastSeenAt.getTime()) / 3_600_000);
    out.push({ kind: "agent", tone: "warning", message: `The agent last reported ${h < 48 ? plural(h, "hour") : plural(Math.round(h / 24), "day")} ago: what's shown here may be out of date` });
  }

  if (input.vulnerabilities && (input.vulnerabilities.kev > 0 || input.vulnerabilities.critical > 0)) {
    const v = input.vulnerabilities;
    const parts = [v.kev > 0 && `${plural(v.kev, "known-exploited CVE")}`, v.critical > 0 && `${plural(v.critical, "critical CVE")}`].filter(Boolean).join(" and ");
    out.push({ kind: "security", tone: "breaking", message: `${parts} in running images (from the latest scans)` });
  }

  const driftParts = [input.drift.ahead && `${input.drift.ahead} ahead`, input.drift.modified && `${input.drift.modified} modified`, input.drift.behind && `${input.drift.behind} behind`].filter(Boolean);
  if (driftParts.length) {
    out.push({ kind: "drift", tone: input.drift.ahead || input.drift.modified ? "breaking" : "warning", message: `CRDs drifted from what the running charts ship: ${driftParts.join(", ")}` });
  }

  for (const r of input.releases) {
    const h = r.health;
    if (!h) continue;
    if (h.crashLooping > 0) {
      out.push({ kind: "stability", tone: "breaking", message: `${r.name} is crash-looping (${plural(h.crashLooping, "pod")}, ${plural(h.restarts, "restart")}) in ${r.namespace}`, release: { namespace: r.namespace, name: r.name, managedBy: r.managedBy } });
    } else if (h.restarts >= RESTARTS_ATTENTION) {
      out.push({ kind: "stability", tone: "warning", message: `${r.name} restarted ${h.restarts} times (${r.namespace})`, release: { namespace: r.namespace, name: r.name, managedBy: r.managedBy } });
    }
  }

  const missing = input.releases.filter((r) => !r.inCatalog);
  if (missing.length) {
    const charts = [...new Set(missing.map((r) => r.chart))].sort();
    out.push({
      kind: "coverage",
      tone: "info",
      message: `${plural(missing.length, "release")} ${missing.length === 1 ? "runs a chart" : "run charts"} Charthouse doesn't have: no upgrade path, CRD diff or scan for ${missing.length === 1 ? "it" : "them"}`,
      charts,
    });
  }
  return out;
}
