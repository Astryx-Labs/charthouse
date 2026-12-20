/**
 * Blast radius of moving a chart to a target version: which releases move
 * (grouped by environment, with each cluster's delivery driver and health),
 * which CRDs change on the way and how badly, how many custom objects those
 * CRDs hold, and what can't be rolled back afterwards.
 *
 * Pure: the domain layer feeds it the releases the spoke agents report, the
 * CRD comparison of each starting version against the target (domain
 * versions.compareCrdSets, built on core/crd diffCrd), and custom object
 * counts per cluster and CRD.
 *
 * What can't be rolled back (AGENTS.md: plans must say so before an upgrade):
 *   - helm / managed clusters apply CRDs directly; `helm rollback` reverts the
 *     release but never the CRDs, so any CRD change there is one-way
 *   - a storage-version change can't be undone safely once objects are
 *     rewritten, whatever the driver
 *   - a starting version that isn't in the catalog can't be graded at all
 */
import { compareSemVer, parseSemVer } from "./semver";
import { environmentRank, type Severity } from "./rollout";

export type BlastDriver = "flux" | "argocd" | "helm" | "managed";
export type BlastHealth = "healthy" | "progressing" | "degraded" | "unknown";

export type BlastRelease = {
  clusterId: string;
  cluster: string;
  environment: string | null;
  driver: BlastDriver;
  /** How the release is installed (a Helm release, a Flux HelmRelease, an Argo CD Application). */
  managedBy: "helm" | "flux" | "argocd";
  namespace: string;
  name: string;
  version: string;
  health: BlastHealth;
};

/** One starting version against the target. `crds` lists added and changed CRDs (unchanged ones left out). */
export type BlastPath = {
  from: string;
  inCatalog: boolean;
  crds: { name: string; kind: string; status: "added" | "changed"; severity: Severity; changes: { severity: Severity; path: string; message: string }[] }[];
  removed: { name: string; kind: string }[];
};

export type BlastInput = {
  target: string;
  releases: BlastRelease[];
  /** One per starting version that isn't the target (missing ones count as not in the catalog). */
  paths: BlastPath[];
  /** CRDs the target version ships. */
  targetCrds: string[];
  /** Custom objects per cluster and CRD name, as the agents counted them (absent: not counted). */
  objects: { clusterId: string; crd: string; count: number }[];
};

export type BlastMove = "moves" | "already" | "newer";

export type BlastCluster = BlastRelease & { move: BlastMove; direct: boolean };

export type BlastCrd = {
  name: string;
  kind: string;
  status: "added" | "changed" | "removed";
  severity: Severity;
  /** The worst change's message (or why it's listed). */
  summary: string;
  /** Starting versions whose path changes this CRD. */
  fromVersions: string[];
  /** Releases that move through this change. */
  releases: number;
  storageChange: boolean;
  /** Custom objects of this CRD on clusters that move; null when no agent counted them. */
  objects: number | null;
};

export type CantRollBack = {
  kind: "direct-crds" | "storage-version" | "not-graded";
  /** The affected clusters (by id and name). */
  clusters: { clusterId: string; name: string }[];
  crd: string | null;
  message: string;
};

export type BlastRadius = {
  target: string;
  totals: {
    releases: number;
    clusters: number;
    moving: number;
    environments: string[];
    /** Target CRDs that are new or changed for some moving release (out of crdsTotal, the CRDs the target ships). */
    crdsChanged: number;
    crdsTotal: number;
    /** CRDs a moving release has that the target no longer ships (not part of crdsTotal; Helm leaves them on the cluster). */
    crdsRemoved: number;
    worst: Severity | null;
    /** Custom objects of the target's CRDs on clusters that run the chart; null when none were counted. */
    customObjects: number | null;
    /** Of those, objects of CRDs that change. */
    affectedObjects: number | null;
    /** Distinct clusters with something that can't be rolled back. */
    cantRollBack: number;
  };
  versions: { version: string; releases: number; move: BlastMove; inCatalog: boolean }[];
  environments: { name: string | null; clusters: BlastCluster[] }[];
  crds: BlastCrd[];
  unchangedCrds: number;
  cantRollBack: CantRollBack[];
};

const RANK: Record<Severity, number> = { safe: 0, warning: 1, breaking: 2 };
const worse = (a: Severity, b: Severity): Severity => (RANK[b] > RANK[a] ? b : a);
export const isDirectDriver = (d: BlastDriver) => d === "helm" || d === "managed";

function moveOf(version: string, target: string): BlastMove {
  if (version === target) return "already";
  const a = parseSemVer(version);
  const b = parseSemVer(target);
  return a && b && compareSemVer(a, b) > 0 ? "newer" : "moves";
}

/** Version strings newest first by SemVer; others last, alphabetically. */
function byVersionDesc(a: string, b: string): number {
  const va = parseSemVer(a);
  const vb = parseSemVer(b);
  if (va && vb) return compareSemVer(vb, va);
  if (va) return -1;
  if (vb) return 1;
  return a.localeCompare(b);
}

export function blastRadius(input: BlastInput): BlastRadius {
  const { target } = input;
  const pathOf = new Map(input.paths.map((p) => [p.from, p]));
  const clusters: BlastCluster[] = input.releases.map((r) => ({ ...r, move: moveOf(r.version, target), direct: isDirectDriver(r.driver) }));
  const moving = clusters.filter((c) => c.move === "moves");

  // Versions now, newest first.
  const versionCounts = new Map<string, number>();
  for (const c of clusters) versionCounts.set(c.version, (versionCounts.get(c.version) ?? 0) + 1);
  const versions = [...versionCounts]
    .map(([version, releases]) => ({ version, releases, move: moveOf(version, target), inCatalog: version === target || pathOf.get(version)?.inCatalog === true }))
    .sort((a, b) => byVersionDesc(a.version, b.version));

  // Environments, least critical first; clusters by name.
  const envs = new Map<string | null, BlastCluster[]>();
  for (const c of clusters) envs.set(c.environment, [...(envs.get(c.environment) ?? []), c]);
  const environments = [...envs]
    .map(([name, list]) => ({ name, clusters: list.sort((a, b) => a.cluster.localeCompare(b.cluster) || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)) }))
    .sort((a, b) => environmentRank(a.name) - environmentRank(b.name) || (a.name ?? "").localeCompare(b.name ?? ""));

  // Custom objects per CRD over moving clusters, and over every cluster running the chart.
  const movingIds = new Set(moving.map((c) => c.clusterId));
  const runningIds = new Set(clusters.map((c) => c.clusterId));
  const objectsOn = (crd: string, ids: Set<string>): number | null => {
    const counted = input.objects.filter((o) => o.crd === crd && ids.has(o.clusterId));
    return counted.length ? counted.reduce((n, o) => n + o.count, 0) : null;
  };

  // CRDs that change, merged across starting versions (worst severity wins).
  const crdMap = new Map<string, BlastCrd>();
  const releasesThrough = new Map<string, Set<string>>();
  for (const c of moving) {
    const p = pathOf.get(c.version);
    if (!p?.inCatalog) continue;
    const key = `${c.clusterId}/${c.namespace}/${c.name}`;
    for (const x of p.crds) {
      const worst = x.changes.reduce<{ severity: Severity; message: string } | null>((w, ch) => (!w || RANK[ch.severity] > RANK[w.severity] ? { severity: ch.severity, message: ch.message } : w), null);
      const storageChange = x.changes.some((ch) => ch.path === "storage");
      const summary = x.status === "added" ? "new CRD, stays installed" : (worst?.message ?? "changed");
      const prev = crdMap.get(x.name);
      if (!prev) {
        crdMap.set(x.name, { name: x.name, kind: x.kind, status: x.status, severity: x.severity, summary, fromVersions: [p.from], releases: 0, storageChange, objects: null });
      } else {
        if (RANK[x.severity] > RANK[prev.severity]) prev.summary = summary;
        prev.severity = worse(prev.severity, x.severity);
        if (x.status === "changed") prev.status = "changed";
        prev.storageChange ||= storageChange;
        if (!prev.fromVersions.includes(p.from)) prev.fromVersions.push(p.from);
      }
      releasesThrough.set(x.name, (releasesThrough.get(x.name) ?? new Set()).add(key));
    }
    for (const r of p.removed) {
      const prev = crdMap.get(r.name);
      if (!prev) {
        crdMap.set(r.name, {
          name: r.name,
          kind: r.kind,
          status: "removed",
          severity: "warning",
          summary: "dropped by the target version; Helm never deletes CRDs, so it stays on the cluster",
          fromVersions: [p.from],
          releases: 0,
          storageChange: false,
          objects: null,
        });
      } else if (!prev.fromVersions.includes(p.from)) prev.fromVersions.push(p.from);
      releasesThrough.set(r.name, (releasesThrough.get(r.name) ?? new Set()).add(key));
    }
  }
  const crds = [...crdMap.values()]
    .map((x) => ({ ...x, releases: releasesThrough.get(x.name)?.size ?? 0, objects: objectsOn(x.name, movingIds), fromVersions: x.fromVersions.sort(byVersionDesc) }))
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.name.localeCompare(b.name));
  const changedTargetCrds = new Set(crds.filter((x) => x.status !== "removed").map((x) => x.name));
  const unchangedCrds = input.targetCrds.filter((n) => !changedTargetCrds.has(n)).length;

  // What can't be rolled back.
  const cantRollBack: CantRollBack[] = [];
  const ref = (c: BlastCluster) => ({ clusterId: c.clusterId, name: c.cluster });
  const uniq = (list: { clusterId: string; name: string }[]) => [...new Map(list.map((x) => [x.clusterId, x])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const directWithCrds = moving.filter((c) => {
    const p = pathOf.get(c.version);
    return c.direct && p?.inCatalog && (p.crds.length > 0 || p.removed.length > 0);
  });
  if (directWithCrds.length) {
    const drivers = [...new Set(directWithCrds.map((c) => (c.driver === "helm" ? "Helm" : "Managed")))].join("/");
    cantRollBack.push({
      kind: "direct-crds",
      clusters: uniq(directWithCrds.map(ref)),
      crd: null,
      message: `${drivers} clusters apply CRDs directly: helm rollback reverts the release but not the CRDs`,
    });
  }
  for (const x of crds.filter((c) => c.storageChange)) {
    const affected = moving.filter((c) => {
      const p = pathOf.get(c.version);
      return p?.inCatalog && p.crds.some((y) => y.name === x.name && y.changes.some((ch) => ch.path === "storage"));
    });
    cantRollBack.push({
      kind: "storage-version",
      clusters: uniq(affected.map(ref)),
      crd: x.name,
      message: `${x.name} changes storage version: once objects are rewritten, the old version can't read them, and a storage-version migration can't be undone safely`,
    });
  }
  const ungraded = moving.filter((c) => !pathOf.get(c.version)?.inCatalog);
  if (ungraded.length) {
    const from = [...new Set(ungraded.map((c) => c.version))].sort(byVersionDesc);
    cantRollBack.push({
      kind: "not-graded",
      clusters: uniq(ungraded.map(ref)),
      crd: null,
      message: `${from.join(", ")} ${from.length === 1 ? "isn't" : "aren't"} in the catalog, so CRD changes from there can't be graded: treat as roll-forward only`,
    });
  }

  const targetObjects = input.targetCrds.map((n) => objectsOn(n, runningIds)).filter((n): n is number => n !== null);
  const affected = crds.filter((x) => x.status !== "removed").map((x) => x.objects).filter((n): n is number => n !== null);
  return {
    target,
    totals: {
      releases: clusters.length,
      clusters: runningIds.size,
      moving: moving.length,
      environments: environments.map((e) => e.name).filter((n): n is string => n !== null),
      crdsChanged: changedTargetCrds.size,
      crdsTotal: input.targetCrds.length,
      crdsRemoved: crds.length - changedTargetCrds.size,
      worst: crds.length ? crds.reduce<Severity>((w, x) => worse(w, x.severity), "safe") : null,
      customObjects: targetObjects.length ? targetObjects.reduce((a, b) => a + b, 0) : null,
      affectedObjects: affected.length ? affected.reduce((a, b) => a + b, 0) : null,
      cantRollBack: new Set(cantRollBack.flatMap((x) => x.clusters.map((c) => c.clusterId))).size,
    },
    versions,
    environments,
    crds,
    unchangedCrds,
    cantRollBack,
  };
}
