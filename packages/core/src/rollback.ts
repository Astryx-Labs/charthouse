/**
 * Rollback rules: what rolling a wave back can and can't undo, and when a
 * wave has failed enough to stop. Pure; the domain layer feeds it the stored
 * plan (upgrade paths, waves, targets) and target statuses.
 *
 * Helm never downgrades or deletes CRDs and neither does Charthouse, so a
 * rollback reverts the release and leaves the CRDs it applied. That is fine
 * when the CRD changes were additive; it is a one-way door when the storage
 * version moved, a field was pruned from stored objects, or a version stopped
 * being served.
 */
import { plural } from "./format";
import type { MigrationTarget } from "./paths";
import type { Severity } from "./rollout";
import { migrationRollbackReason } from "./storage-migration";

export type RollbackClass = "reversible" | "crds-stay" | "irreversible";

/** The subset of a plan's upgrade path these rules read (see PlanPath in the domain). */
export type RollbackPath = {
  from: string;
  inCatalog: boolean;
  crds: { name: string; status: "added" | "changed"; changes: { severity: Severity; path: string; message: string }[] }[];
  removedCrds: string[];
  irreversible: string | null;
};

const RANK: Record<RollbackClass, number> = { reversible: 0, "crds-stay": 1, irreversible: 2 };

/** Classify one upgrade path, with the reasons (each names the CRD and the change). */
export function classifyPath(p: RollbackPath): { class: RollbackClass; reasons: string[] } {
  if (!p.inCatalog) return { class: "irreversible", reasons: [`${p.from} isn't in the catalog, so its CRD changes can't be graded: treat it as roll-forward only`] };
  const oneWay: string[] = [];
  const stays: string[] = [];
  if (p.irreversible) oneWay.push(p.irreversible);
  for (const c of p.crds) {
    if (c.status === "added") {
      stays.push(`${c.name} is new and stays installed`);
      continue;
    }
    for (const ch of c.changes) {
      if (ch.path === "storage") continue; // reported through p.irreversible
      if (/prune/i.test(ch.message)) oneWay.push(`${c.name} ${ch.path}: ${ch.message}`);
      else if (/^version \S+ (removed|no longer served)/.test(ch.message)) oneWay.push(`${c.name}: ${ch.message}`);
      else if (/^version \S+ (added|now served)/.test(ch.message)) stays.push(`${c.name}: ${ch.message}, and stays`);
      else if (ch.severity !== "safe") stays.push(`${c.name} ${ch.path}: ${ch.message} (the old release runs against the new schema)`);
    }
  }
  if (oneWay.length) return { class: "irreversible", reasons: oneWay };
  if (stays.length) return { class: "crds-stay", reasons: stays };
  const additive = p.crds.length > 0;
  return { class: "reversible", reasons: [additive ? "only additive CRD changes: the old release works against the wider schema" : "release only: no CRD changes"] };
}

export type RollbackWaveInput = { n: number; name: string; clusterIds: string[] };
/** `migrations`: storage-version migrations the target runs first (core/storage-migration.ts): each is a one-way door. */
export type RollbackTargetInput = { clusterId: string; name: string; wave: number; fromVersion: string | null; driver: "flux" | "argocd" | "helm" | "managed"; migrations?: MigrationTarget[] };

export type RollbackRow = {
  wave: number;
  name: string;
  clusters: string[];
  class: RollbackClass;
  reasons: string[];
  /** What rolling this wave back does, in words. */
  action: string;
};

const isGitOps = (d: string) => d === "flux" || d === "argocd";

/**
 * One row per wave: the worst class over its targets' upgrade paths, and what
 * a rollback does for that wave given its drivers.
 */
export function rollbackPlan(waves: RollbackWaveInput[], targets: RollbackTargetInput[], paths: RollbackPath[]): RollbackRow[] {
  const byFrom = new Map(paths.map((p) => [p.from, classifyPath(p)]));
  return waves.map((w) => {
    const mine = targets.filter((t) => t.wave === w.n);
    // A new install has nothing to go back to, and a revert never removes a release (that is a remove
    // rollout). Installs are listed apart; the class comes from the wave's upgrades (or is irreversible when
    // the wave only installs).
    const installs = mine.filter((t) => t.fromVersion === null);
    const upgrades = mine.filter((t) => t.fromVersion !== null);
    let cls: RollbackClass = upgrades.length ? "reversible" : "irreversible";
    // Reasons by class; the row shows the ones behind its (worst) class.
    const reasons: Record<RollbackClass, Set<string>> = { reversible: new Set(), "crds-stay": new Set(), irreversible: new Set() };
    for (const t of upgrades) {
      const c = (t.fromVersion && byFrom.get(t.fromVersion)) || { class: "irreversible" as const, reasons: [`${t.name}: starting version unknown, so the change can't be graded`] };
      if (RANK[c.class] > RANK[cls]) cls = c.class;
      for (const r of c.reasons) reasons[c.class].add(r);
    }
    // A storage-version migration can't be undone, whatever the CRD diff says.
    for (const t of mine) {
      if (!t.migrations?.length) continue;
      cls = "irreversible";
      for (const m of t.migrations) reasons.irreversible.add(migrationRollbackReason(t.name, m));
    }
    const installReasons = installs.map((t) => `${t.name}: new install; a revert never removes a release (plan a remove rollout to take it off)`);
    const gitops = upgrades.some((t) => isGitOps(t.driver));
    const direct = upgrades.some((t) => !isGitOps(t.driver));
    const how = [gitops && "a revert PR restores each cluster's overlay to its last known good version", direct && "the agent runs helm rollback to the last known good revision"].filter(Boolean).join("; ");
    const action = !upgrades.length
      ? "Not revertable: every cluster in this wave is a new install, and a revert never removes a release. To take it off, plan a remove rollout (Remove from clusters… on the chart or cluster page)."
      : (cls === "reversible"
          ? `Fully reversible: ${how}.`
          : cls === "crds-stay"
            ? `Reversible, CRDs stay: ${how}. CRDs this wave applied remain at the new version (never downgraded); safe while the changes are additive.`
            : `Roll forward only: past the point of no return once applied. Reverting the release can leave objects the old version can't read; fix forward with the next patch version instead.`) +
        (installs.length ? ` New installs (${installs.map((t) => t.name).join(", ")}) aren't reverted: take them off with a remove rollout.` : "");
    return { wave: w.n, name: w.name, clusters: mine.map((t) => t.name), class: cls, reasons: [...reasons[cls], ...installReasons], action };
  });
}

// ---------------------------------------------------------------------------
// Rolling back a release after its rollout is done
//
// A done rollout can't revert a wave any more (revertWave is for rollouts still in flight). Rolling a
// release back is then a rollout of its own (kind "rollback"): the version the clusters ran before the
// done rollout, through the same approvals, freezes, policies and waves. The plan says up front what it
// can't undo, because nothing in Helm or Charthouse reverts CRDs.

type Driver = "flux" | "argocd" | "helm" | "managed";

/** A rollout target on the release's cluster, as the cluster page loads them (newest first or not; sorted here). */
export type ReleaseRolloutTarget = {
  ref: string;
  kind: "upgrade" | "remove" | "adopt" | "rollback";
  status: "planned" | "approved" | "running" | "paused" | "done" | "aborted";
  chart: string;
  toVersion: string;
  fromVersion: string | null;
  releaseNamespace: string;
  releaseName: string;
  targetStatus: "pending" | "delivered" | "held" | "healthy" | "failed" | "skipped";
  createdAt: Date | string;
};

export type ReleaseRollback = {
  /** True when "Roll back to <toVersion>" can be planned here. */
  available: boolean;
  /** The done rollout it rolls back (or the rollout that blocks it). */
  rolloutRef: string | null;
  /** The version it goes back to: the one the cluster ran before that rollout. */
  toVersion: string | null;
  /** Why not, or what it does, in words. */
  reason: string;
};

const ms = (d: Date | string) => (typeof d === "string" ? Date.parse(d) : d.getTime());

/**
 * Can this running release be rolled back from Charthouse? Only when the newest Charthouse rollout that
 * reached it (same namespace, name and chart) is a done upgrade that it still runs the version of, and
 * the cluster ran an earlier version before it. Releases Charthouse didn't deliver (repo-delivered or
 * installed outside Git, not adopted) can't be rolled back here.
 */
export function releaseRollback(release: { namespace: string; name: string; chart: string; version: string; managedBy: "helm" | "flux" | "argocd" }, targets: ReleaseRolloutTarget[]): ReleaseRollback {
  const reached = targets
    .filter((t) => (t.targetStatus === "healthy" || t.targetStatus === "failed") && t.releaseNamespace === release.namespace && t.releaseName === release.name && t.chart === release.chart)
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  const newest = reached[0];
  const no = (reason: string, ref: string | null = null): ReleaseRollback => ({ available: false, rolloutRef: ref, toVersion: null, reason });
  if (!newest) {
    return no(
      release.managedBy === "helm"
        ? "Installed outside Git, not by Charthouse: Charthouse can't roll it back. Adopt it first; later upgrades can then be rolled back here."
        : "Delivered from your GitOps repo, not by Charthouse: roll it back there (revert the commit). Adopt it to manage its versions here.",
    );
  }
  if (newest.kind === "remove") return no(`Charthouse removed this release in ${newest.ref}; what runs now came from elsewhere, so there's nothing to roll back here.`, newest.ref);
  if (newest.kind === "adopt") return no(`Adopted as it ran (${newest.ref}); Charthouse hasn't delivered another version since, so there's nothing to roll back to.`, newest.ref);
  if (newest.kind === "rollback") return no(`Already rolled back by ${newest.ref}. To go forward again, plan an upgrade.`, newest.ref);
  if (newest.status === "running" || newest.status === "paused" || newest.status === "aborted") {
    return no(`${newest.ref} is ${newest.status}: revert its wave from the rollout page instead (Revert wave).`, newest.ref);
  }
  if (newest.status !== "done") return no(`${newest.ref} is ${newest.status}.`, newest.ref);
  if (newest.fromVersion === null) return no(`${newest.ref} installed it: there's no earlier version to go back to. To take it off, plan a remove rollout.`, newest.ref);
  if (release.version !== newest.toVersion) return no(`Runs ${release.version}, not ${newest.ref}'s ${newest.toVersion}: it changed outside Charthouse since.`, newest.ref);
  if (newest.fromVersion === newest.toVersion) return no(`${newest.ref} didn't change the version.`, newest.ref);
  return { available: true, rolloutRef: newest.ref, toVersion: newest.fromVersion, reason: `Roll back to ${newest.fromVersion}, the version it ran before ${newest.ref}` };
}

export type RollbackTarget = {
  name: string;
  driver: Driver;
  /** Flux / Argo CD: the files Charthouse delivered when it last ran the older version healthy are on record (restored as they were). */
  exactFiles: boolean;
  /** helm / managed: the Helm revision that ran the older version healthy, when the agent reported it. */
  helmRevision: number | null;
};

export type RollbackReleasePlan = {
  severity: Severity;
  /** What rolling back can't undo, each naming the CRD, migration or value. Empty: a clean rollback. */
  irreversible: string[];
  /** One line per target: what its driver does. */
  actions: { name: string; driver: Driver; action: string }[];
  notes: string[];
};

/**
 * The plan for rolling `fromVersion` (running now) back to `toVersion`. `path` is the upgrade path the
 * other way (toVersion → fromVersion): its CRD changes are what the rollback leaves in place. CRDs are
 * never downgraded by any driver (Helm doesn't revert or delete CRDs; Charthouse doesn't either), a
 * storage-version migration can't be undone safely, and values only the newer version knows stop
 * applying. Severity: breaking when something is one-way (needs an acknowledgement and two approvals),
 * warning when CRDs or values stay behind, safe otherwise.
 */
export function rollbackReleasePlan(input: { chart: string; fromVersion: string; toVersion: string; path: RollbackPath; removedValues: string[]; targets: RollbackTarget[] }): RollbackReleasePlan {
  const { fromVersion: from, toVersion: to, path } = input;
  const graded = classifyPath(path);
  const irreversible: string[] = [];
  if (!path.inCatalog) irreversible.push(...graded.reasons);
  for (const c of path.crds) {
    if (c.status === "added") {
      irreversible.push(`${c.name}: added by ${from}; it stays installed with its custom resources (Helm never removes CRDs)`);
      continue;
    }
    const risky = c.changes.filter((ch) => ch.path !== "storage" && ch.severity !== "safe");
    const additive = c.changes.filter((ch) => ch.path !== "storage" && ch.severity === "safe");
    for (const ch of risky) irreversible.push(`${c.name} ${ch.path}: ${ch.message}; stays at ${from}'s schema (CRDs are never downgraded), so ${to} runs against it`);
    if (additive.length) irreversible.push(`${c.name}: ${plural(additive.length, "additive change")} from ${from} stay${additive.length === 1 ? "s" : ""} (CRDs are never downgraded; ${to} ignores what it doesn't know)`);
  }
  if (path.irreversible) irreversible.push(`${path.irreversible}. A storage-version migration can't be undone safely: objects already rewritten stay in the new storage version`);
  if (input.removedValues.length) {
    const shown = input.removedValues.slice(0, 8);
    irreversible.push(`Values ${to} doesn't have stop applying: ${shown.join(", ")}${input.removedValues.length > shown.length ? ` and ${input.removedValues.length - shown.length} more` : ""}`);
  }

  const crdsStay = path.crds.length > 0;
  const actions = input.targets.map((t) => {
    if (t.driver === "flux" || t.driver === "argocd") {
      const files = t.exactFiles ? `restores the files Charthouse delivered when ${t.name} last ran ${to} healthy` : `re-renders ${to} with today's values layers (no healthy delivery of ${to} on record)`;
      return { name: t.name, driver: t.driver, action: `Pull request ${files}${crdsStay ? `; its CRDs keep pointing at ${from}'s` : ""}. Merging it deploys the rollback.` };
    }
    const how = t.helmRevision
      ? `signed helm rollback to revision ${t.helmRevision} (the revision that ran ${to}; restores its values as they were)`
      : `signed helm upgrade to ${to} with today's values layers, --skip-crds (no Helm revision on record for ${to})`;
    return { name: t.name, driver: t.driver, action: `The agent runs a ${how}. helm rollback doesn't revert CRDs.` };
  });

  const notes = [
    `Rolls ${input.chart} back from ${from} to ${to}. CRDs stay as ${from} left them on every driver: Helm never reverts or deletes CRDs, and Charthouse never downgrades them.`,
    "Data the application itself migrated (database schemas, stored formats) isn't reverted by any driver: check the release notes of the versions in between.",
  ];
  if (path.irreversible) notes.push("A storage-version change can't be undone safely: the older release has to read objects stored in the newer version.");

  let severity: Severity = "safe";
  if (graded.class === "irreversible") severity = "breaking";
  else if (graded.class === "crds-stay" || irreversible.length) severity = "warning";
  return { severity, irreversible, actions, notes };
}

/** The rollback plan rows of a rollback rollout: a rollback isn't reverted; going forward again is an upgrade. */
export function rollbackRolloutRows(waves: RollbackWaveInput[], targets: RollbackTargetInput[]): RollbackRow[] {
  return waves.map((w) => {
    const mine = targets.filter((t) => t.wave === w.n);
    return {
      wave: w.n,
      name: w.name,
      clusters: mine.map((t) => t.name),
      class: "irreversible" as const,
      reasons: mine.map((t) => `${t.name}: rolled back${t.fromVersion ? ` from ${t.fromVersion}` : ""}`),
      action: "Not revertable: this rollout is itself a rollback. To go forward again, plan an upgrade (it goes through approval like any rollout).",
    };
  });
}

// ---------------------------------------------------------------------------
// Failure budget

const PROD = new Set(["prod", "production"]);

/**
 * Should a wave pause? Any failed target in an environment named prod or
 * production, or at least 10% of the wave failed. Returns the rule that
 * fired, in words, or null.
 */
export function failureBudget(targets: { name: string; environment: string | null; status: string }[], threshold = 0.1): string | null {
  if (!targets.length) return null;
  const failed = targets.filter((t) => t.status === "failed");
  if (!failed.length) return null;
  const prod = failed.filter((t) => t.environment && PROD.has(t.environment.toLowerCase()));
  if (prod.length) return `failure budget: any failure in production (${prod.map((t) => t.name).join(", ")} failed)`;
  if (failed.length / targets.length >= threshold) {
    return `failure budget: ${failed.length} of ${plural(targets.length, "cluster")} in the wave failed (${Math.round((failed.length / targets.length) * 100)}%, limit ${Math.round(threshold * 100)}%)`;
  }
  return null;
}
