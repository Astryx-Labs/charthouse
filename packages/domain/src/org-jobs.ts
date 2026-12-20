/**
 * Per-organization job switches. Jobs run installation-wide; each tick asks
 * which organizations turned it off and skips their rows.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq } from "drizzle-orm";

const { orgJobSettings, organization } = schema;

/** Jobs an organization can't turn off for itself (installation-level plumbing). */
/** Jobs that serve the whole installation (no per-organization pause): deliveries, and the shared vulnerability feeds. */
export const INSTALLATION_JOBS = new Set(["notifications", "security-feeds"]);

/** Organizations that paused this job. */
export async function pausedOrgs(db: Db, job: string): Promise<Set<string>> {
  const rows = await db
    .select({ org: orgJobSettings.organizationId })
    .from(orgJobSettings)
    .where(and(eq(orgJobSettings.jobName, job), eq(orgJobSettings.enabled, false)));
  return new Set(rows.map((r) => r.org));
}

/** Organizations this job should run for. */
export async function organizationsFor(db: Db, job: string): Promise<string[]> {
  const paused = await pausedOrgs(db, job);
  return (await db.select({ id: organization.id }).from(organization).orderBy(asc(organization.createdAt))).map((o) => o.id).filter((id) => !paused.has(id));
}

/** Is this job on for the organization? (No setting: on.) */
export async function jobEnabledFor(db: Db, orgId: string, job: string): Promise<boolean> {
  const [row] = await db
    .select({ enabled: orgJobSettings.enabled })
    .from(orgJobSettings)
    .where(and(eq(orgJobSettings.organizationId, orgId), eq(orgJobSettings.jobName, job)));
  return row?.enabled ?? true;
}

export async function setJobEnabledFor(db: Db, orgId: string, job: string, enabled: boolean, by: string) {
  await db
    .insert(orgJobSettings)
    .values({ organizationId: orgId, jobName: job, enabled, updatedBy: by })
    .onConflictDoUpdate({ target: [orgJobSettings.organizationId, orgJobSettings.jobName], set: { enabled, updatedBy: by, updatedAt: new Date() } });
}
