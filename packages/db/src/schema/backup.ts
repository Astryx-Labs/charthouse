/**
 * Git backup mirror and chart secrets.
 *
 * Backup: per organization, a GitOps repo + path prefix + interval. A job
 * writes a deterministic snapshot (authored chart sources, values layers,
 * chart secret references and SOPS ciphertext, rollout history, policies,
 * config without credentials) as one commit on the repo's `charthouse/backup`
 * branch, never the base branch (packages/domain/src/backup.ts).
 *
 * Secrets (packages/core/src/secrets.ts): every value stored here is either a
 * reference (External Secrets Operator) or SOPS ciphertext encrypted in the
 * browser to age public keys. No plaintext secret and no private key, ever.
 */
import { sql } from "drizzle-orm";
import { boolean, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { charts, clusters, gitopsRepos } from "./index";
import { organizationId } from "./tenant";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => sql`now()`);

// ---------------------------------------------------------------------------
// Backup

export const backupTargets = pgTable("backup_targets", {
  organizationId: organizationId().primaryKey(),
  repoId: uuid("repo_id")
    .notNull()
    .references(() => gitopsRepos.id, { onDelete: "cascade" }),
  /** Inside the backup branch, e.g. "charthouse". Empty for the root. */
  pathPrefix: text("path_prefix").notNull().default(""),
  intervalMinutes: integer("interval_minutes").notNull().default(1440),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastStatus: text("last_status", { enum: ["ok", "failed"] }),
  /** Did the last successful run make a commit (false: nothing changed). */
  lastChanged: boolean("last_changed"),
  lastCommit: text("last_commit"),
  lastFiles: integer("last_files"),
  lastMessage: text("last_message"),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// Secrets: keys, stores, per-cluster opt-ins

/** An age PUBLIC key (age1…) that SOPS documents are encrypted to: per environment (default) or per cluster. */
export const ageKeys = pgTable(
  "age_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    scopeKind: text("scope_kind", { enum: ["environment", "cluster"] }).notNull(),
    /** Environment name, or cluster id. */
    scopeValue: text("scope_value").notNull(),
    name: text("name").notNull(),
    recipient: text("recipient").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("age_keys_key").on(t.organizationId, t.scopeKind, t.scopeValue, t.recipient)],
);

/**
 * The External Secrets store a cluster's ExternalSecrets reference, per
 * cluster or environment (a cluster's own wins). Charthouse never creates
 * stores: kind + name template (`{namespace}-secret-store` → `billing-secret-store`).
 */
export const secretStores = pgTable(
  "secret_stores",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    kind: text("kind", { enum: ["SecretStore", "ClusterSecretStore"] }).notNull().default("SecretStore"),
    /** Store name, with {namespace} / {environment} / {release} / {chart} variables. */
    nameTemplate: text("name_template").notNull().default("{namespace}-secret-store"),
    provider: text("provider", { enum: ["aws-secrets-manager", "azure-keyvault", "vault", "gcp-secret-manager"] }).notNull(),
    scopeKind: text("scope_kind", { enum: ["environment", "cluster"] }).notNull(),
    scopeValue: text("scope_value").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_stores_scope_key").on(t.organizationId, t.scopeKind, t.scopeValue)],
);

/** Per-cluster secret opt-ins (no row: all off). */
export const clusterSecretSettings = pgTable("cluster_secret_settings", {
  clusterId: uuid("cluster_id")
    .primaryKey()
    .references(() => clusters.id, { onDelete: "cascade" }),
  /** The spoke agent decrypts SOPS in-cluster with its charthouse-sops-age Secret and writes Secrets (argocd without plugin, helm, managed). */
  decryptInCluster: boolean("decrypt_in_cluster").notNull().default(false),
  /** The spoke agent may read Secrets in release namespaces (values mode on helm / managed). */
  readSecretsInCluster: boolean("read_secrets_in_cluster").notNull().default(false),
  /** Argo CD has KSOPS / helm-secrets: it decrypts SOPS documents itself. */
  argocdSopsPlugin: boolean("argocd_sops_plugin").notNull().default(false),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

// ---------------------------------------------------------------------------
// Chart secrets

/** A chart's secret keys (dotted value paths, how the chart consumes each) and its editors' age public keys. */
export const chartSecretSettings = pgTable("chart_secret_settings", {
  chartId: uuid("chart_id")
    .primaryKey()
    .references(() => charts.id, { onDelete: "cascade" }),
  keys: jsonb("keys").$type<{ key: string; mode: "values" | "secret"; valuePath?: string | null }[]>().notNull().default([]),
  editors: jsonb("editors").$type<{ name: string; recipient: string }[]>().notNull().default([]),
  updatedBy: text("updated_by"),
  updatedAt: updatedAt(),
});

/** One scope's secrets for a chart: ESO references and/or one SOPS-encrypted Secret manifest. */
export const chartSecrets = pgTable(
  "chart_secrets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    scopeKind: text("scope_kind", { enum: ["environment", "label", "cluster"] }).notNull(),
    scopeValue: text("scope_value").notNull(),
    /** External Secrets: KEY names and naming templates (core/secrets ExternalScope), never values. */
    external: jsonb("external").$type<{
      keys: string[];
      prefixTemplate?: string | null;
      nameTemplate?: string | null;
      overrides?: Record<string, { remoteKey?: string | null; property?: string | null; version?: string | null }>;
    }>(),
    /** SOPS-encrypted v1 Secret manifest (stringData encrypted), as the browser produced it. */
    sopsDocument: text("sops_document"),
    /** SOPS-encrypted values file of the scope's values-mode keys (helm-secrets on Argo CD). */
    sopsValuesDocument: text("sops_values_document"),
    sopsName: text("sops_name"),
    sopsNamespace: text("sops_namespace"),
    sopsKeys: jsonb("sops_keys").$type<string[]>().notNull().default([]),
    /** age recipients the document is encrypted to (read from its sops block). */
    recipients: jsonb("recipients").$type<string[]>().notNull().default([]),
    /** sha256 of the sorted recipients, to spot documents needing re-encryption. */
    recipientsFingerprint: text("recipients_fingerprint"),
    updatedBy: text("updated_by"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("chart_secrets_scope_key").on(t.chartId, t.scopeKind, t.scopeValue)],
);
