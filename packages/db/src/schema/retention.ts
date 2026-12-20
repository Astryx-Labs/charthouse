/**
 * Data retention (packages/domain/src/retention.ts).
 *
 *   blob_gc_candidates   blobs the retention job found unreferenced (no chart version points at the digest),
 *                        and since when. A blob is only deleted after it has stayed unreferenced for 7 days
 *                        (and was stored over 7 days ago); a digest that is referenced again leaves the table.
 *                        Global: blobs are content-addressed and shared across organizations.
 */
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const blobGcCandidates = pgTable("blob_gc_candidates", {
  digest: text("digest").primaryKey(),
  unreferencedSince: timestamp("unreferenced_since", { withTimezone: true }).notNull().defaultNow(),
});
