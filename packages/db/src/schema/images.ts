/**
 * Image watches: an authored chart follows a container image in a registry.
 * When the image moves (a new tag in a SemVer range, or a new digest behind a
 * tracked tag), Charthouse writes it into values.yaml, publishes the next
 * chart version, and optionally pushes it to a chart registry. Nothing is
 * deployed: rollouts stay a separate, reviewed step.
 */
import { sql } from "drizzle-orm";
import { boolean, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { charts, chartVersions, ociRegistries } from "./index";

export const imageWatches = pgTable(
  "image_watches",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chartId: uuid("chart_id")
      .notNull()
      .references(() => charts.id, { onDelete: "cascade" }),
    /** The registry the image lives in (its host and credentials). */
    registryId: uuid("registry_id")
      .notNull()
      .references(() => ociRegistries.id, { onDelete: "cascade" }),
    /** Repository path on that registry, e.g. acme/billing-api. */
    repository: text("repository").notNull(),
    policyKind: text("policy_kind", { enum: ["semver", "track"] }).notNull(),
    /** The SemVer range (semver) or the tag followed (track). */
    policyValue: text("policy_value").notNull(),
    /** Dotted values path the tag is written to. */
    tagPath: text("tag_path").notNull().default("image.tag"),
    digestPath: text("digest_path"),
    /** inline: tagPath = "<tag>@<digest>"; split: tag and digest in their own paths. */
    mode: text("mode", { enum: ["inline", "split"] }).notNull().default("inline"),
    /** Also set Chart.yaml appVersion to the tag. */
    setAppVersion: boolean("set_app_version").notNull().default(true),
    bump: text("bump", { enum: ["patch", "minor"] }).notNull().default("patch"),
    /** Push each new version to this chart registry. */
    publishRegistryId: uuid("publish_registry_id").references(() => ociRegistries.id, { onDelete: "set null" }),
    enabled: boolean("enabled").notNull().default(true),
    intervalMinutes: integer("interval_minutes").notNull().default(15),
    /** sha256 (hex) of the webhook token; the token itself is shown once. */
    webhookTokenSha256: text("webhook_token_sha256"),
    /** A draft this watch opened and hasn't published yet (a crash mid-build): it may reuse it. */
    draftId: uuid("draft_id").references(() => chartVersions.id, { onDelete: "set null" }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastTag: text("last_tag"),
    lastDigest: text("last_digest"),
    lastResult: text("last_result"),
    lastChartVersionId: uuid("last_chart_version_id").references(() => chartVersions.id, { onDelete: "set null" }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  // Two watches writing the same values path of a chart would fight.
  (t) => [uniqueIndex("image_watches_chart_tag_path_key").on(t.chartId, t.tagPath), index("image_watches_due_idx").on(t.enabled, t.lastCheckedAt)],
);

/** What a watch did: a version built, a wait behind a human's draft, a failure. Routine "up to date" checks aren't logged. */
export const imageWatchEvents = pgTable(
  "image_watch_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    watchId: uuid("watch_id")
      .notNull()
      .references(() => imageWatches.id, { onDelete: "cascade" }),
    tag: text("tag"),
    digest: text("digest"),
    chartVersionId: uuid("chart_version_id").references(() => chartVersions.id, { onDelete: "set null" }),
    result: text("result", { enum: ["published", "waiting", "failed"] }).notNull(),
    message: text("message").notNull(),
    /** Who or what triggered the check: a person, "schedule" or "webhook". */
    actor: text("actor").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("image_watch_events_watch_idx").on(t.watchId, t.at),
    // Idempotency: one digest builds at most one chart version per watch.
    uniqueIndex("image_watch_events_published_digest_key").on(t.watchId, t.digest).where(sql`${t.result} = 'published'`),
  ],
);
