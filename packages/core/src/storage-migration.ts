/**
 * Storage-version migrations as rollout steps: what a step migrates, the
 * order of a target's steps, the payload the agent gets, and the words every
 * plan shows. Pure; detection is paths.ts (migrationsBeforeUpgrade), the
 * signed command is commands.ts (migrate-storage).
 *
 * A storage-version migration rewrites every object of a CRD in its current
 * storage version (a no-op update the API server re-encodes) and then trims
 * status.storedVersions, so a later CRD can stop serving the old version.
 * It can't be undone safely: helm rollback doesn't revert it, and an older
 * chart version may not read the rewritten objects.
 */
import type { MigrateStoragePayload } from "./commands";
import type { MigrationTarget } from "./paths";

/** One CRD to migrate on one cluster, with what the agent needs to address it. */
export type StorageMigration = MigrationTarget & {
  group: string;
  /** The plural resource name (the CRD name is `<resource>.<group>`). */
  resource: string;
  scope: "Namespaced" | "Cluster";
  /** Objects of the CRD the agent last counted; null when it didn't count. */
  objects: number | null;
};

/** A rollout target held because its migration can't run yet (opt-in off, agent not ready): pages link it to the cluster's Settings tab. */
export const MIGRATION_HOLD_REF = "hold:storage-migration";

/** The versions a migration drops from status.storedVersions. */
export const dropped = (m: Pick<MigrationTarget, "from" | "to">) => m.from.filter((v) => v !== m.to);

/** Every plan with a migration says this, before anything runs. */
export const STORAGE_MIGRATION_WARNING =
  "A storage-version migration can't be undone safely: once objects are rewritten and the old version is dropped from status.storedVersions, helm rollback won't revert it, and older chart versions may not read the rewritten objects.";

/** One line per migration step: "rewrite widgets.example.com objects (12 objects) as v1, then drop v1alpha1 from status.storedVersions". */
export function migrationStepText(m: Pick<MigrationTarget, "crd" | "from" | "to"> & { objects?: number | null }): string {
  const n = m.objects === null || m.objects === undefined ? "" : ` (${m.objects} ${m.objects === 1 ? "object" : "objects"})`;
  return `rewrite ${m.crd} objects${n} as ${m.to}, then drop ${dropped(m).join(", ")} from status.storedVersions`;
}

/** What rolling a wave back can't undo for a target with a migration (core/rollback.ts lists it as a one-way door). */
export function migrationRollbackReason(cluster: string, m: Pick<MigrationTarget, "crd" | "from" | "to">): string {
  return `${cluster}: storage-version migration of ${m.crd} (${dropped(m).join(", ")} → ${m.to}) can't be undone safely; helm rollback won't revert it`;
}

export type TargetStep = { kind: "migrate-storage"; crd: string } | { kind: "apply-crds" } | { kind: "helm-upgrade" } | { kind: "propose" };

/**
 * The order of one target's steps. Migrations come first, one CRD at a time
 * (alphabetical): they need the live CRD's current storage version, which an
 * earlier upgrade's CRD apply set, and they must finish before this upgrade's
 * CRD apply stops serving the old version. Direct drivers then apply CRDs
 * (when the version ships any) and upgrade the release; GitOps drivers
 * propose the change (merging it applies the CRDs and the release).
 */
export function targetSteps(input: { migrations: Pick<MigrationTarget, "crd">[]; crds: number; gitops: boolean }): TargetStep[] {
  const steps: TargetStep[] = [...input.migrations].sort((a, b) => a.crd.localeCompare(b.crd)).map((m) => ({ kind: "migrate-storage" as const, crd: m.crd }));
  if (input.gitops) return [...steps, { kind: "propose" }];
  if (input.crds) steps.push({ kind: "apply-crds" });
  steps.push({ kind: "helm-upgrade" });
  return steps;
}

/** Defaults for rollout migrations: a run stops after 9 minutes (the hub queues a continuation) and writes at most 20 objects a second. */
export const MIGRATION_BUDGET_SECONDS = 540;
export const MIGRATION_RATE_PER_SECOND = 20;
/** A migration that still isn't done after this many runs fails (about 7.5 hours of 9-minute runs). */
export const MAX_MIGRATION_RUNS = 50;

/** The signed payload for one migration step. */
export function migrationPayload(m: StorageMigration, opts: { resumeAfter?: string | null; dryRun?: boolean; budgetSeconds?: number; ratePerSecond?: number } = {}): MigrateStoragePayload {
  return {
    crd: m.crd,
    group: m.group,
    resource: m.resource,
    scope: m.scope,
    storageVersion: m.to,
    dropVersions: dropped(m),
    resumeAfter: opts.resumeAfter ?? null,
    budgetSeconds: opts.budgetSeconds ?? MIGRATION_BUDGET_SECONDS,
    ratePerSecond: opts.ratePerSecond ?? MIGRATION_RATE_PER_SECOND,
    dryRun: opts.dryRun ?? false,
  };
}

/** Where a migration got to (the agent's progress reports and its result). */
export type MigrationProgress = {
  crd: string;
  dryRun: boolean;
  /** Objects seen so far plus what the API server says remains (an estimate until the list is done). */
  total: number;
  /** Rewritten by this and earlier runs (objects up to resumeAfter count as rewritten). */
  migrated: number;
  /** Deleted while the migration ran: nothing left to rewrite. */
  gone: number;
  failed: number;
  /** Every object up to this key is rewritten: the next run resumes after it. */
  cursor: string | null;
  /** Every object rewritten (or, in a dry run, counted). */
  complete: boolean;
  /** status.storedVersions trimmed to the storage version. */
  trimmed: boolean;
};

/** "1,204 of 3,000 objects rewritten" for the progress line. */
export function progressText(p: Pick<MigrationProgress, "migrated" | "total" | "trimmed" | "dryRun">): string {
  const n = (x: number) => x.toLocaleString("en-US");
  if (p.dryRun) return `${n(p.total)} ${p.total === 1 ? "object" : "objects"} counted (dry run)`;
  if (p.trimmed) return `${n(p.migrated)} of ${n(p.total)} objects rewritten; storedVersions trimmed`;
  return `${n(p.migrated)} of ${n(p.total)} objects rewritten`;
}
