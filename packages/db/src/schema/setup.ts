/**
 * First-run setup (the /setup wizard).
 *
 * - setup_codes: while no user exists, each API replica generates a one-time
 *   setup code at start and logs it once. Only its sha256 is stored here, so
 *   the code works on whichever replica serves the request. The first owner
 *   consumes every code (single use); once a user exists the codes are useless
 *   and are deleted at the next start. Not tenant data: it exists before any
 *   organization does.
 * - setup_progress: per organization, the steps an owner skipped, whether the
 *   wizard was dismissed, bootstrap pull request state per cluster, and the
 *   delivery choices (drivers, team size, chart secrets, authoring) that decide
 *   which steps apply. Every other step state is computed from real data
 *   (repos, clusters, reports).
 * - cluster_install_settings: per cluster, what the generated agent install
 *   includes (Flux source, SOPS decryption secret, namespaces a direct driver
 *   may deploy to, CRD apply / storage migration / Helm history RBAC). Names
 *   only: never a key or a token.
 * - agent_bootstrap_tokens: one-time tokens embedded in a generated agent
 *   install (1 hour, single use, sha256 only). On first contact the agent
 *   exchanges one for its long-lived per-cluster token.
 * - github_app_settings: the GitHub App ID per organization (not a secret;
 *   GITHUB_APP_ID on the API wins when set). The private key is never stored:
 *   it stays in the mounted secret behind GITHUB_APP_PRIVATE_KEY_FILE.
 */
import { boolean, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { organization } from "./auth";
import { clusters } from "./index";
import { organizationId } from "./tenant";

export const setupCodes = pgTable("setup_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** sha256 (hex) of the normalized code; the code itself is only ever logged. */
  codeHash: text("code_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** Set when the first owner was created with it (or with any code: all are consumed together). */
  usedAt: timestamp("used_at", { withTimezone: true }),
});

/** Bootstrap pull request state for one cluster (Flux / Argo CD). */
export type BootstrapState = {
  branch: string;
  prUrl: string | null;
  namespaces: string[];
  openedAt: string;
  openedBy: string;
  mergedAt: string | null;
  /** How merged was learned: the bootstrap file is on the base branch, or a person said so. */
  mergedVia: "repo" | "manual" | null;
  readyAt: string | null;
  readyBy: string | null;
};

export const setupProgress = pgTable("setup_progress", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Step ids skipped on purpose ("git", "repo", …). */
  skipped: jsonb("skipped").$type<string[]>().notNull().default([]),
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  dismissedBy: text("dismissed_by"),
  /** Bootstrap PR per cluster id. */
  bootstrap: jsonb("bootstrap").$type<Record<string, BootstrapState>>().notNull().default({}),
  /** Delivery drivers the organization uses (flux, argocd, helm, managed). Empty: not chosen yet (inferred from clusters). */
  drivers: jsonb("drivers").$type<("flux" | "argocd" | "helm" | "managed")[]>().notNull().default([]),
  /** Who uses it: solo ("just me"), team, organization. Null: not chosen yet. */
  teamSize: text("team_size", { enum: ["solo", "team", "organization"] }),
  /** Charts need secrets (SOPS or External Secrets): the chart secrets step applies. */
  chartSecrets: boolean("chart_secrets").notNull().default(false),
  /** Charts are authored in Charthouse and published to an OCI registry: the publishing step applies. */
  authoring: boolean("authoring").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const githubAppSettings = pgTable("github_app_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** The numeric App ID. Not a secret. */
  appId: text("app_id").notNull(),
  /** The App's slug on GitHub, when known (from the manifest flow): for its install link. */
  slug: text("slug"),
  htmlUrl: text("html_url"),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** What a cluster's generated agent install includes. One row per cluster that has been through the setup's cluster step. */
export const clusterInstallSettings = pgTable("cluster_install_settings", {
  clusterId: uuid("cluster_id")
    .primaryKey()
    .references(() => clusters.id, { onDelete: "cascade" }),
  organizationId: organizationId(),
  /** Flux: the GitRepository that holds Charthouse's folder (default flux-system/flux-system). */
  fluxSourceNamespace: text("flux_source_namespace").notNull().default("flux-system"),
  fluxSourceName: text("flux_source_name").notNull().default("flux-system"),
  /** Flux: the Secret the Kustomization decrypts SOPS documents with (e.g. sops-age). Null: no SOPS. */
  sopsSecret: text("sops_secret"),
  /** Direct drivers: namespaces Charthouse may deploy to (a RoleBinding each). */
  namespaces: jsonb("namespaces").$type<string[]>().notNull().default([]),
  /** Direct drivers: the agent may apply CRDs (cluster-scoped RBAC). Applying still needs the cluster's opt-in. */
  applyCrds: boolean("apply_crds").notNull().default(false),
  /** Read Helm release history (release Secrets, COLLECT_HELM_SECRETS=true). Needed by direct drivers. */
  helmHistory: boolean("helm_history").notNull().default(false),
  /** Storage-version migrations: RBAC to rewrite custom resources and patch CRD status. */
  migrateStorage: boolean("migrate_storage").notNull().default(false),
  /** Direct drivers with SOPS chart secrets: mount the charthouse-sops-age Secret (created in the cluster, never sent to Charthouse). */
  sopsAgeKey: boolean("sops_age_key").notNull().default(false),
  /** The agent reaches the hub on the in-cluster service address (Charthouse runs in this cluster). */
  inClusterHub: boolean("in_cluster_hub").notNull().default(false),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One-time agent bootstrap tokens: minted by an owner/admin, embedded in a generated install, exchanged once. */
export const agentBootstrapTokens = pgTable(
  "agent_bootstrap_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    /** sha256 (hex) of the token; the token itself is shown once (in the install URL) and never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Set when the agent exchanged it for its long-lived token. Never usable again. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_bootstrap_tokens_cluster_idx").on(t.clusterId)],
);
