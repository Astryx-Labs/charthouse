/**
 * Conflicts and rollbacks for rollouts: what Charthouse last wrote to each
 * GitOps repo path (to detect hand edits and three-way merge them), and the
 * last known good chart version per (cluster, release) (to roll back to).
 */
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { charts, chartVersions, clusters, gitopsRepos, rollouts } from "./index";

/**
 * One row per (repo, path) Charthouse has proposed, replaced on every
 * successful proposal. `content` is the base of the next three-way merge;
 * `baseSha256` is what the base branch held when we wrote it (null: absent),
 * which tells an unmerged proposal apart from a hand edit.
 */
export const gitopsWrittenFiles = pgTable(
  "gitops_written_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => gitopsRepos.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    /** sha256 (hex) of `content`. */
    sha256: text("sha256").notNull(),
    content: text("content").notNull(),
    baseSha256: text("base_sha256"),
    rolloutId: uuid("rollout_id").references(() => rollouts.id, { onDelete: "set null" }),
    branch: text("branch").notNull(),
    writtenAt: timestamp("written_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("gitops_written_files_key").on(t.repoId, t.path)],
);

/**
 * History of healthy states per (cluster, release): the chart version and a
 * digest of the files delivered for it. A row is added when a rollout target
 * turns healthy and differs from the latest one. Rolling back targets the
 * newest row that isn't the version being rolled back.
 */
export const lastKnownGood = pgTable(
  "last_known_good",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    releaseNamespace: text("release_namespace").notNull(),
    releaseName: text("release_name").notNull(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    chartVersionId: uuid("chart_version_id").references(() => chartVersions.id, { onDelete: "set null" }),
    version: text("version").notNull(),
    /** sha256 of the delivered files (path + content, sorted by path). Not the values themselves. */
    valuesDigest: text("values_digest").notNull(),
    /** The Helm release revision the agent reported when it was healthy (helm rollback goes back to it); null when unknown. */
    revision: integer("revision"),
    rolloutId: uuid("rollout_id").references(() => rollouts.id, { onDelete: "set null" }),
    /**
     * Release drift baseline (domain release-drift.ts): the agent's keyed values fingerprint when this state was
     * recorded (core/release-drift valuesFingerprint; null: the agent sends none, or not reported yet). Never values.
     */
    valuesFingerprint: text("values_fingerprint"),
    /** rollout: a healthy Charthouse delivery; accepted: a person accepted the live state as the new baseline. */
    source: text("source", { enum: ["rollout", "accepted"] }).notNull().default("rollout"),
    /** Accepted baselines: why, and who. */
    reason: text("reason"),
    acceptedBy: text("accepted_by"),
    /** GitOps (flux, argocd): files Charthouse wrote for this delivery that the repo no longer matches (paths only), as last checked. */
    gitEditedPaths: jsonb("git_edited_paths").$type<string[]>(),
    /** A hand edit in those files changes the chart version. */
    gitVersionChanged: boolean("git_version_changed").notNull().default(false),
    gitCheckedAt: timestamp("git_checked_at", { withTimezone: true }),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("last_known_good_release_idx").on(t.clusterId, t.releaseNamespace, t.releaseName, t.recordedAt)],
);
