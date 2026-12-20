/**
 * Live updates: tiny "something changed" signals over Postgres NOTIFY.
 *
 * Any API replica's publishRealtime reaches every replica's one LISTEN
 * connection (apps/api/src/stream.ts), which fans the signal out to the open
 * GET /api/stream connections of the same organization only. Pages then
 * re-fetch through the normal, session-checked API: a signal carries ids,
 * never values, secrets or names, and stays far below NOTIFY's 8000-byte cap.
 *
 * Publishing is best-effort: a failed NOTIFY is logged and never fails the
 * operation that changed the data (the page's fallback poll catches up).
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { sql, eq } from "drizzle-orm";

import type { OrgId } from "./scope";

const { rollouts, rolloutTargets, issueCache } = schema;

/**
 * Tell the issue cache (issues.ts cachedIssues) that something the inbox derives from changed: the issue-cache job
 * re-derives the organization soon (coalesced: at most once per 10 s). Only an existing cache row is marked; an
 * organization without one derives on its next read anyway. Never throws.
 */
export async function markIssuesDirty(db: Db, orgId: OrgId, now = new Date()): Promise<void> {
  try {
    await db.update(issueCache).set({ dirtyAt: now }).where(eq(issueCache.organizationId, orgId));
  } catch (err) {
    console.error("[realtime] marking issues dirty failed", err);
  }
}

export const REALTIME_CHANNEL = "charthouse_rt";

/** A rollout's target cluster ids ride along up to this many; beyond it the list is left out ("could be any cluster"). */
export const MAX_SIGNAL_CLUSTERS = 100;
/** NOTIFY rejects payloads of 8000 bytes or more; ours stay well below. */
const MAX_PAYLOAD_BYTES = 7000;

/**
 * What changed, ids only:
 *  - rollout: a rollout's state, targets or activity changed (also a new rollout, so lists refresh);
 *    `clusters` are its target clusters, when there are at most MAX_SIGNAL_CLUSTERS of them;
 *  - cluster: an agent report changed what's known about the cluster (releases, CRDs, health, seen again);
 *  - issues: issue triage changed (assign, acknowledge, snooze, reopen).
 */
export type RealtimeSignal = { type: "rollout"; ref: string; clusters?: string[] } | { type: "cluster"; id: string } | { type: "issues" };

/** What travels over NOTIFY: the signal plus the organization whose streams hear it. */
export type RealtimePayload = RealtimeSignal & { org: OrgId };

/** Signal the organization's open streams. Never throws. */
export async function publishRealtime(db: Db, orgId: OrgId, signal: RealtimeSignal): Promise<void> {
  try {
    let payload = JSON.stringify({ ...signal, org: orgId } satisfies RealtimePayload);
    if (payload.length > MAX_PAYLOAD_BYTES && signal.type === "rollout") payload = JSON.stringify({ type: "rollout", ref: signal.ref, org: orgId } satisfies RealtimePayload);
    if (payload.length > MAX_PAYLOAD_BYTES) throw new Error(`payload too large (${payload.length} bytes)`);
    await db.execute(sql`select pg_notify(${REALTIME_CHANNEL}, ${payload})`);
  } catch (err) {
    console.error("[realtime] notify failed", err);
  }
}

/** Signal a rollout's change (by id: the rollout event loggers know only that). Never throws. */
export async function publishRollout(db: Db, rolloutId: string): Promise<void> {
  try {
    const [r] = await db.select({ org: rollouts.organizationId, ref: rollouts.ref }).from(rollouts).where(eq(rollouts.id, rolloutId));
    if (!r) return;
    const targets = await db.selectDistinct({ clusterId: rolloutTargets.clusterId }).from(rolloutTargets).where(eq(rolloutTargets.rolloutId, rolloutId));
    const ids = targets.map((t) => t.clusterId);
    await markIssuesDirty(db, r.org);
    await publishRealtime(db, r.org, { type: "rollout", ref: r.ref, ...(ids.length <= MAX_SIGNAL_CLUSTERS ? { clusters: ids } : {}) });
  } catch (err) {
    console.error("[realtime] rollout signal failed", err);
  }
}
