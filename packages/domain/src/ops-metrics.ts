/**
 * Installation-wide counts for the API's Prometheus metrics (apps/api/src/metrics.ts). Aggregates only: no
 * organization, cluster or user identifiers leave this function, so the scrape reveals nothing tenant-specific.
 * Deregistered clusters (scope.ts activeCluster) aren't counted.
 */
import { SILENT_AFTER_MS } from "@charthouse/core/issues";
import type { Db } from "@charthouse/db";
import { sql } from "drizzle-orm";

export type OperationalCounts = {
  rollouts: { state: string; count: number }[];
  scanQueue: { kind: string; count: number }[];
  outbox: { status: string; count: number }[];
  clusters: { agent: string; count: number }[];
};

type Row = Record<string, unknown>;
const rows = async (db: Db, q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Row[];

export async function operationalCounts(db: Db, now = new Date()): Promise<OperationalCounts> {
  const silentBefore = new Date(now.getTime() - SILENT_AFTER_MS).toISOString();
  const [rollouts, chartScans, images, outbox, clusters] = await Promise.all([
    rows(db, sql`select status::text as k, count(*)::int as n from rollouts group by status`),
    rows(db, sql`select count(*)::int as n from chart_version_scans where status in ('queued', 'running')`),
    rows(db, sql`select count(*)::int as n from chart_version_images where status = 'pending'`),
    rows(db, sql`select status as k, count(*)::int as n from notification_deliveries group by status`),
    rows(
      db,
      sql`select case when last_seen_at is null then 'never' when last_seen_at < ${silentBefore}::timestamptz then 'silent' else 'reporting' end as k, count(*)::int as n from clusters where deregistered_at is null group by 1`,
    ),
  ]);
  const pairs = (rs: Row[]) => rs.map((r) => ({ k: String(r.k), count: Number(r.n) }));
  return {
    rollouts: pairs(rollouts).map((r) => ({ state: r.k, count: r.count })),
    scanQueue: [
      { kind: "chart_version", count: Number(chartScans[0]?.n ?? 0) },
      { kind: "image", count: Number(images[0]?.n ?? 0) },
    ],
    outbox: pairs(outbox).map((r) => ({ status: r.k, count: r.count })),
    clusters: pairs(clusters).map((r) => ({ agent: r.k, count: r.count })),
  };
}
