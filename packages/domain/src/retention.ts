/**
 * Data retention: the daily `retention` job (apps/api automation-jobs.ts).
 * Installation-wide (every organization), windows from the API's environment:
 *
 *   rollout history   RETENTION_ROLLOUT_DAYS (180)   events and finished agent commands (with their results) of
 *                                                    rollouts that ended (done/aborted) over N days ago; commands
 *                                                    with no rollout once finished N days ago. The rollout row,
 *                                                    its targets and approvals stay.
 *   scans             RETENTION_SCAN_DAYS (90)       image scans (and findings) scanned over N days ago that no
 *                                                    chart version points at any more and no release on a registered cluster runs (the
 *                                                    digest moved on: superseded by the new image's scan).
 *   issue snapshots   RETENTION_ISSUE_SNAPSHOT_DAYS (90)   the Overview's daily trend rows.
 *   audit             RETENTION_AUDIT_DAYS (unset: kept forever)   audit_events and command_audit.
 *   blobs             RETENTION_BLOB_GC (dry-run)    blobs (original chart archives) no chart version references:
 *                                                    "dry-run" logs what would go, "delete" deletes, "off" skips.
 *                                                    A blob goes only after it stayed unreferenced for 7 days
 *                                                    (tracked in blob_gc_candidates) and was stored over 7 days ago,
 *                                                    and its reference is checked again right before deleting.
 *
 * A window of 0 keeps that data forever. Never deleted: anything of a rollout
 * that is still planned, approved, running or paused; a command that a queued
 * or leased command depends on; the scan of an image some release runs now or
 * a chart version deploys. Deletes run in batches so no statement holds locks
 * for long.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq, inArray, sql } from "drizzle-orm";

import type { BlobStore } from "./blobs";

const DAY = 86_400_000;
const BATCH = 5000;
/** A blob must stay unreferenced (and be stored) this long before it is deleted. */
export const BLOB_GRACE_DAYS = 7;

export type BlobGcMode = "off" | "dry-run" | "delete";

export type RetentionConfig = {
  rolloutDays: number;
  scanDays: number;
  issueSnapshotDays: number;
  /** null: keep the audit log forever. */
  auditDays: number | null;
  blobGc: BlobGcMode;
};

export const DEFAULT_RETENTION: RetentionConfig = { rolloutDays: 180, scanDays: 90, issueSnapshotDays: 90, auditDays: null, blobGc: "dry-run" };

export type RetentionOutcome = {
  rolloutEvents: number;
  commands: number;
  scans: number;
  issueSnapshots: number;
  auditEvents: number;
  commandAudit: number;
  blobs: { mode: BlobGcMode; stored: number; unreferenced: number; eligible: number; deleted: number; wouldDelete: string[] };
};

const cutoff = (now: Date, days: number) => new Date(now.getTime() - days * DAY);
/** A timestamp parameter for raw SQL (postgres.js won't bind a Date there). */
const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/** Run `step` (one batched delete returning the rows it removed) until a batch comes back short. */
async function batched(step: () => Promise<number>): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await step();
    total += n;
    if (n < BATCH) return total;
  }
}

const count = (rows: unknown) => (rows as unknown[]).length;

export async function pruneRolloutHistory(db: Db, days: number, now = new Date()): Promise<{ rolloutEvents: number; commands: number }> {
  if (days <= 0) return { rolloutEvents: 0, commands: 0 };
  const before = ts(cutoff(now, days));
  const rolloutEvents = await batched(async () =>
    count(
      await db.execute(sql`
        delete from rollout_events where id in (
          select e.id from rollout_events e join rollouts r on r.id = e.rollout_id
          where r.status in ('done', 'aborted') and r.updated_at < ${before} and e.created_at < ${before}
          limit ${BATCH}
        ) returning id`),
    ),
  );
  const commands = await batched(async () =>
    count(
      await db.execute(sql`
        delete from agent_commands where id in (
          select c.id from agent_commands c left join rollouts r on r.id = c.rollout_id
          where c.status in ('succeeded', 'failed', 'expired', 'cancelled')
            and coalesce(c.finished_at, c.created_at) < ${before}
            and (c.rollout_id is null or (r.status in ('done', 'aborted') and r.updated_at < ${before}))
            and not exists (select 1 from agent_commands d where d.depends_on = c.id and d.status in ('queued', 'leased'))
          limit ${BATCH}
        ) returning id`),
    ),
  );
  return { rolloutEvents, commands };
}

export async function pruneScans(db: Db, days: number, now = new Date()): Promise<number> {
  if (days <= 0) return 0;
  const before = ts(cutoff(now, days));
  // Findings go with their scan (on delete cascade).
  return batched(async () =>
    count(
      await db.execute(sql`
        delete from image_scans where id in (
          select s.id from image_scans s
          where s.scanned_at < ${before}
            and not exists (select 1 from chart_version_images i where i.scan_id = s.id)
            and not exists (select 1 from observed_release_images o join clusters c on c.id = o.cluster_id where o.digest = s.digest and c.deregistered_at is null)
          limit ${BATCH}
        ) returning id`),
    ),
  );
}

export async function pruneIssueSnapshots(db: Db, days: number, now = new Date()): Promise<number> {
  if (days <= 0) return 0;
  const day = cutoff(now, days).toISOString().slice(0, 10);
  return count(await db.execute(sql`delete from issue_snapshots where day < ${day}::date returning id`));
}

export async function pruneAudit(db: Db, days: number | null, now = new Date()): Promise<{ auditEvents: number; commandAudit: number }> {
  if (days === null || days <= 0) return { auditEvents: 0, commandAudit: 0 };
  const before = ts(cutoff(now, days));
  const auditEvents = await batched(async () =>
    count(await db.execute(sql`delete from audit_events where id in (select id from audit_events where occurred_at < ${before} limit ${BATCH}) returning id`)),
  );
  const commandAudit = await batched(async () =>
    count(await db.execute(sql`delete from command_audit where id in (select id from command_audit where created_at < ${before} limit ${BATCH}) returning id`)),
  );
  return { auditEvents, commandAudit };
}

/** Digests some chart version still points at. */
async function referencedDigests(db: Db): Promise<Set<string>> {
  const rows = await db.selectDistinct({ digest: schema.chartVersions.digest }).from(schema.chartVersions).where(sql`${schema.chartVersions.digest} is not null`);
  return new Set(rows.map((r) => r.digest!));
}

async function isReferenced(db: Db, digest: string): Promise<boolean> {
  const [row] = await db.select({ id: schema.chartVersions.id }).from(schema.chartVersions).where(eq(schema.chartVersions.digest, digest)).limit(1);
  return !!row;
}

/**
 * Blob GC. Each run: every stored blob nothing references becomes (or stays) a candidate, a referenced one stops
 * being one; candidates unreferenced and stored for over 7 days are deleted ("delete") or listed ("dry-run").
 */
export async function collectBlobs(db: Db, blobs: BlobStore, mode: BlobGcMode, now = new Date(), log: Pick<Console, "log"> = console): Promise<RetentionOutcome["blobs"]> {
  const out: RetentionOutcome["blobs"] = { mode, stored: 0, unreferenced: 0, eligible: 0, deleted: 0, wouldDelete: [] };
  if (mode === "off") return out;
  const { blobGcCandidates } = schema;
  const referenced = await referencedDigests(db);
  const candidates = new Map((await db.select().from(blobGcCandidates)).map((c) => [c.digest, c.unreferencedSince]));
  const grace = cutoff(now, BLOB_GRACE_DAYS);
  const seen = new Set<string>();
  const fresh: string[] = [];
  const eligible: string[] = [];
  for await (const b of blobs.list()) {
    out.stored++;
    seen.add(b.digest);
    if (referenced.has(b.digest)) continue;
    out.unreferenced++;
    const since = candidates.get(b.digest);
    if (!since) fresh.push(b.digest);
    else if (since <= grace && b.storedAt <= grace) eligible.push(b.digest);
  }
  if (fresh.length) {
    for (let i = 0; i < fresh.length; i += 1000) {
      await db
        .insert(blobGcCandidates)
        .values(fresh.slice(i, i + 1000).map((digest) => ({ digest, unreferencedSince: now })))
        .onConflictDoNothing();
    }
  }
  // Referenced again, or gone from the store: no longer candidates.
  const stale = [...candidates.keys()].filter((d) => referenced.has(d) || !seen.has(d));
  for (let i = 0; i < stale.length; i += 1000) await db.delete(blobGcCandidates).where(inArray(blobGcCandidates.digest, stale.slice(i, i + 1000)));

  out.eligible = eligible.length;
  for (const digest of eligible) {
    if (mode === "dry-run") {
      out.wouldDelete.push(digest);
      continue;
    }
    // A chart version may have been imported with these bytes since the scan above.
    if (await isReferenced(db, digest)) {
      await db.delete(blobGcCandidates).where(eq(blobGcCandidates.digest, digest));
      continue;
    }
    await blobs.delete(digest);
    await db.delete(blobGcCandidates).where(eq(blobGcCandidates.digest, digest));
    out.deleted++;
  }
  if (out.wouldDelete.length) log.log(`[retention] blob GC dry run: would delete ${out.wouldDelete.length} blob(s) unreferenced for over ${BLOB_GRACE_DAYS} days: ${out.wouldDelete.slice(0, 20).join(", ")}${out.wouldDelete.length > 20 ? ", …" : ""}`);
  if (out.deleted) log.log(`[retention] blob GC deleted ${out.deleted} blob(s) unreferenced for over ${BLOB_GRACE_DAYS} days`);
  return out;
}

/** The whole job: every prune, then blob GC. */
export async function retentionTick(db: Db, blobs: BlobStore, config: RetentionConfig = DEFAULT_RETENTION, now = new Date(), log: Pick<Console, "log"> = console): Promise<RetentionOutcome> {
  const rollouts = await pruneRolloutHistory(db, config.rolloutDays, now);
  const scans = await pruneScans(db, config.scanDays, now);
  const issueSnapshots = await pruneIssueSnapshots(db, config.issueSnapshotDays, now);
  const audit = await pruneAudit(db, config.auditDays, now);
  const blobOut = await collectBlobs(db, blobs, config.blobGc, now, log);
  return { ...rollouts, scans, issueSnapshots, ...audit, blobs: blobOut };
}

/** One line for Settings → Automation. */
export function retentionSummary(o: RetentionOutcome): string {
  const blob =
    o.blobs.mode === "off"
      ? "blob GC off"
      : o.blobs.mode === "dry-run"
        ? `blobs: ${o.blobs.unreferenced} unreferenced, ${o.blobs.eligible} would be deleted (dry run)`
        : `blobs: ${o.blobs.unreferenced} unreferenced, ${o.blobs.deleted} deleted`;
  return `${o.rolloutEvents} rollout events, ${o.commands} commands, ${o.scans} scans, ${o.issueSnapshots} issue snapshots, ${o.auditEvents + o.commandAudit} audit entries removed; ${blob}`;
}
