/**
 * Direct delivery (helm and managed drivers) through the spoke agent:
 * per-cluster opt-ins, what the agent says it can do, the signed command
 * queue, and its audit trail. See AGENTS.md: explicit opt-in, approved plan,
 * Ed25519-signed single-use commands, an audit log entry for each.
 */
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { organization } from "./auth";
import { clusters, rollouts, rolloutTargets } from "./index";
import { organizationId } from "./tenant";

/**
 * Per-organization direct-delivery settings. Single-operator mode: in an organization with exactly one member
 * (its owner), the owner may approve their own helm/managed plans, each time re-entering their password and
 * typing the cluster names (packages/domain/src/single-operator.ts). Off by default; owner only; turned off
 * (with `offReason`) as soon as someone is invited or joins.
 */
export const orgDirectSettings = pgTable("org_direct_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  singleOperator: boolean("single_operator").notNull().default(false),
  singleOperatorBy: text("single_operator_by"),
  singleOperatorAt: timestamp("single_operator_at", { withTimezone: true }),
  /** Why it was last turned off by Charthouse (an invitation, a second member), for the notice in Settings. Null when a person turned it off. */
  offReason: text("off_reason"),
});

/** What the agent reports it can do (SelfSubjectAccessReviews, its helm binary, its verification key). */
export type AgentRights = {
  /** The agent has a command verification key (COMMAND_PUBLIC_KEY) and polls for commands. */
  commandsEnabled: boolean;
  helm: { available: boolean; version: string | null };
  /** patch customresourcedefinitions (cluster-scoped). Null when it couldn't ask. */
  applyCrds: boolean | null;
  /** What Helm needs to manage a release: create secrets and patch deployments, in all namespaces and per namespace it checked. */
  releases: { allNamespaces: boolean | null; namespaces: Record<string, boolean> };
  /** Chart secrets: an age key is mounted (never the key), and RBAC on ExternalSecrets. Absent from agents older than secrets delivery. */
  secrets?: { sopsKey: boolean; externalSecrets: { allNamespaces: boolean | null; namespaces: Record<string, boolean> } };
  /** Storage-version migrations: patch customresourcedefinitions/status. Absent from agents older than migrations. */
  migrateStorage?: { crdStatus: boolean | null };
  /** For the Go agent: it re-verifies image signatures before helm-upgrade (payload `signatures`). */
  signatures?: { verify: boolean };
  /** For the Go agent: it applies apply-admission-policy commands (RBAC on the engine's cluster-scoped policy kind). */
  admissionPolicies?: { apply: boolean };
};

/** Where a migrate-storage command got to (packages/core/src/storage-migration.ts MigrationProgress). */
export type CommandProgress = {
  crd: string;
  dryRun: boolean;
  total: number;
  migrated: number;
  gone: number;
  failed: number;
  cursor: string | null;
  complete: boolean;
  trimmed: boolean;
};

/** One row per cluster that has ever had a direct-delivery setting or an agent capability report. */
export const clusterDirectSettings = pgTable("cluster_direct_settings", {
  clusterId: uuid("cluster_id")
    .primaryKey()
    .references(() => clusters.id, { onDelete: "cascade" }),
  /** Direct apply (helm/managed drivers only): Charthouse may send this cluster's agent signed helm commands. Off by default. */
  directApply: boolean("direct_apply").notNull().default(false),
  directApplyBy: text("direct_apply_by"),
  directApplyAt: timestamp("direct_apply_at", { withTimezone: true }),
  /** Apply CRDs: the agent may server-side apply CustomResourceDefinitions (cluster-scoped rights). Separate opt-in, off by default. */
  applyCrds: boolean("apply_crds").notNull().default(false),
  applyCrdsBy: text("apply_crds_by"),
  applyCrdsAt: timestamp("apply_crds_at", { withTimezone: true }),
  /**
   * Storage-version migrations (any driver): the agent may rewrite a CRD's objects in its storage version and trim
   * status.storedVersions, for approved rollouts. Separate opt-in, off by default.
   */
  migrateStorage: boolean("migrate_storage").notNull().default(false),
  migrateStorageBy: text("migrate_storage_by"),
  migrateStorageAt: timestamp("migrate_storage_at", { withTimezone: true }),
  /**
   * Admission policies (helm/managed drivers only): the agent may apply the generated signature admission policy
   * (apply-admission-policy, a ClusterImagePolicy or Kyverno ClusterPolicy; needs the newer Go agent). Off by default.
   */
  admissionPolicies: boolean("admission_policies").notNull().default(false),
  admissionPoliciesBy: text("admission_policies_by"),
  admissionPoliciesAt: timestamp("admission_policies_at", { withTimezone: true }),
  agentRights: jsonb("agent_rights").$type<AgentRights>(),
  rightsReportedAt: timestamp("rights_reported_at", { withTimezone: true }),
});

export type CommandResult = {
  /** succeeded / failed as the agent ran it; rejected when it refused to run it (signature, expiry, replay, payload). */
  outcome: "succeeded" | "failed" | "rejected";
  exitCode: number | null;
  message: string | null;
  stdoutTail: string;
  stderrTail: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  /** migrate-storage only: how far it got. */
  migration?: CommandProgress;
};

/**
 * Commands for a cluster's agent. queued → leased (signed and handed to the
 * agent) → succeeded | failed; expired when not leased in time or leased and
 * never answered; cancelled when a command it depends on failed, or its
 * rollout was aborted or re-delivered. Never leased twice.
 */
export const agentCommands = pgTable(
  "agent_commands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    rolloutId: uuid("rollout_id").references(() => rollouts.id, { onDelete: "set null" }),
    targetId: uuid("target_id").references(() => rolloutTargets.id, { onDelete: "set null" }),
    /** deliver: a wave's change (only leased while its rollout runs). revert: a wave revert (leased whatever the rollout's state). */
    purpose: text("purpose", { enum: ["deliver", "revert"] }).notNull(),
    kind: text("kind", { enum: ["apply-crds", "helm-upgrade", "helm-rollback", "helm-uninstall", "migrate-storage", "apply-admission-policy"] }).notNull(),
    /** What the agent runs; for archive charts the download path is added when it's leased. */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    /** Run only after this command succeeded (helm-upgrade after apply-crds). */
    dependsOn: uuid("depends_on"),
    status: text("status", { enum: ["queued", "leased", "succeeded", "failed", "expired", "cancelled"] }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    /** The signed envelope as handed to the agent ({ envelope, signature, keyId }). */
    signed: jsonb("signed").$type<Record<string, unknown>>(),
    payloadSha256: text("payload_sha256"),
    leasedAt: timestamp("leased_at", { withTimezone: true }),
    /** No result by then: expired (the envelope itself expires 15 min after issue). */
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    result: jsonb("result").$type<CommandResult>(),
    /** migrate-storage: the agent's latest progress report while it runs (and its final count). */
    progress: jsonb("progress").$type<CommandProgress>(),
    /** One line for lists: what it does ("helm upgrade billing-api 0.2.0", "apply 2 CRDs"). */
    summary: text("summary").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_commands_cluster_status_idx").on(t.clusterId, t.status), index("agent_commands_rollout_idx").on(t.rolloutId), index("agent_commands_target_idx").on(t.targetId)],
);

/** Append-only: opt-in changes, and every command's queueing, lease and result. */
export const commandAudit = pgTable(
  "command_audit",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    commandId: uuid("command_id"),
    rolloutId: uuid("rollout_id"),
    actor: text("actor").notNull(),
    action: text("action", { enum: ["opt_in", "opt_out", "queued", "leased", "succeeded", "failed", "rejected", "expired", "cancelled", "solo_approved"] }).notNull(),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("command_audit_cluster_idx").on(t.clusterId, t.createdAt)],
);
