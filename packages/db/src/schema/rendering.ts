/**
 * Rendering (the sandboxed renderer, apps/renderer):
 *
 *   render_cache            one successful `helm template`, keyed by (chart digest, release, values digest,
 *                           Capabilities digest). Objects are kept parsed with Secret data replaced by
 *                           digests; the rendered YAML itself is not kept.
 *   rendered_releases       the last render Charthouse made for a release on a cluster, per chart version
 *                           (ownership conflicts compare against these).
 *   cluster_api_resources   the group/versions a cluster serves, as its agent reported (optional; newer agents).
 */
import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { chartVersions, clusters } from "./index";
import { organizationId } from "./tenant";

export const renderCache = pgTable(
  "render_cache",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** sha256 of the packaged chart rendered. */
    chartDigest: text("chart_digest").notNull(),
    releaseName: text("release_name").notNull(),
    releaseNamespace: text("release_namespace").notNull(),
    /** sha256 of the merged values (canonical JSON). */
    valuesDigest: text("values_digest").notNull(),
    /** sha256 of kube version + sorted API versions. */
    capabilitiesDigest: text("capabilities_digest").notNull(),
    /** [{ apiVersion, kind, name, namespace }] */
    manifests: jsonb("manifests").$type<{ apiVersion: string; kind: string; name: string; namespace: string | null }[]>().notNull(),
    /** The parsed objects, Secret data/stringData values replaced by digests; null when too large to keep. */
    objects: jsonb("objects").$type<unknown[]>(),
    renderedAt: timestamp("rendered_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("render_cache_key").on(t.organizationId, t.chartDigest, t.releaseNamespace, t.releaseName, t.valuesDigest, t.capabilitiesDigest)],
);

export const renderedReleases = pgTable(
  "rendered_releases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clusterId: uuid("cluster_id")
      .notNull()
      .references(() => clusters.id, { onDelete: "cascade" }),
    namespace: text("namespace").notNull(),
    name: text("name").notNull(),
    chartVersionId: uuid("chart_version_id")
      .notNull()
      .references(() => chartVersions.id, { onDelete: "cascade" }),
    renderId: uuid("render_id")
      .notNull()
      .references(() => renderCache.id, { onDelete: "cascade" }),
    renderedAt: timestamp("rendered_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("rendered_releases_key").on(t.clusterId, t.namespace, t.name, t.chartVersionId), index("rendered_releases_cluster_idx").on(t.clusterId)],
);

export const clusterApiResources = pgTable("cluster_api_resources", {
  clusterId: uuid("cluster_id")
    .primaryKey()
    .references(() => clusters.id, { onDelete: "cascade" }),
  /** ["v1", "apps/v1", "cert-manager.io/v1", …] */
  groupVersions: jsonb("group_versions").$type<string[]>().notNull(),
  reportedAt: timestamp("reported_at", { withTimezone: true }).notNull().defaultNow(),
});
