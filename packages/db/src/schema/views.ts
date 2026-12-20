/**
 * Saved list views (the filter bar's "Views" menu, every list page): a name and the page's canonical filter
 * query string. Per person by default; owners/admins can share one with the organization. Each person picks
 * at most one default view per page (one of theirs or a shared one), applied visibly (URL and chips) when
 * they open the page with no filters.
 */
import { boolean, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { user } from "./auth";
import { organizationId } from "./tenant";

export const savedViews = pgTable(
  "saved_views",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: organizationId(),
    /** The list page (core/list-pages ids: vulnerabilities, issues, fleet…). */
    page: text("page").notNull(),
    name: text("name").notNull(),
    /** The page's filter as a canonical query string (no leading "?"). */
    query: text("query").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Visible to every member of the organization (shared by an owner or admin). */
    shared: boolean("shared").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("saved_views_org_page_idx").on(t.organizationId, t.page, t.userId), uniqueIndex("saved_views_owner_name_key").on(t.organizationId, t.page, t.userId, t.name)],
);

/** A person's default view per page. */
export const savedViewDefaults = pgTable(
  "saved_view_defaults",
  {
    organizationId: organizationId(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    page: text("page").notNull(),
    viewId: uuid("view_id")
      .notNull()
      .references(() => savedViews.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId, t.page] })],
);
