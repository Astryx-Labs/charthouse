/**
 * The tenant a row belongs to (Better Auth's organization). Tenant roots carry
 * it; their children (versions, targets, layers, watches…) are scoped through
 * their parent. Every domain read and write filters on it.
 */
import { text } from "drizzle-orm/pg-core";

import { organization } from "./auth";

export const organizationId = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
