/**
 * GitHub App manifest flow (Settings → GitOps repos → "Create the Charthouse
 * GitHub App"): one row per started flow, holding only the sha256 of the
 * state value sent to GitHub, who started it and when it expires (10
 * minutes). The state is single-use (`usedAt`). The App's private key that
 * GitHub returns is shown to the owner once and never stored here or
 * anywhere else in the database.
 */
import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { organizationId } from "./tenant";

export const githubAppManifestStates = pgTable(
  "github_app_manifest_states",
  {
    /** sha256 (hex) of the state value; the value itself is never stored. */
    stateHash: text("state_hash").primaryKey(),
    organizationId: organizationId(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The GitHub organization the App is created under; null for the owner's personal account. */
    githubOrg: text("github_org"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [index("github_app_manifest_states_expires_idx").on(t.expiresAt)],
);
