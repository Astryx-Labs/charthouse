/**
 * Transition notifications: conditions Charthouse derives on read (the Issues
 * machinery, issues.ts, and fleet vulnerabilities, scanning.ts) announced once
 * when they start, not on every poll.
 *
 *   security.kev_found         kev:<cve>                 a CVE on CISA KEV runs in the fleet (a vulnerability issue with kev)
 *   security.critical_fixable  crit:<cve>                a critical CVE with a fix runs on a production cluster
 *   agent.offline              silent:<clusterId>        an agent that had reported went silent (> SILENT_AFTER_MS);
 *                                                        when the condition clears, "back online" is sent once
 *   crd.drift                  drift:<clusterId>:<crd>   a live CRD fell behind its chart or was modified by hand
 *   release.drift              release-drift:<cluster>:<ns>/<name>  a release drifted from what Charthouse delivered (not Track only)
 *
 * `notify_marks` holds one row per condition currently true. Each tick derives
 * the conditions, notifies the ones without a row (and adds the row), and
 * removes rows whose condition is gone, so a recurrence notifies again. The
 * first tick for an organization (no `baseline` row) records what's already
 * true without notifying, so turning this on doesn't flood channels with old
 * news; so does the first tick after the organization's last subscribed
 * channel went away and a new one came (marks are dropped while nobody listens).
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { isProduction } from "@charthouse/core/issues";
import { and, eq, inArray } from "drizzle-orm";

import { deriveIssues } from "./issues";
import { notify, type NotifyEvent, type NotifyEventType } from "./notify";
import { fleetVulnerabilities } from "./scanning";
import type { OrgId } from "./scope";

const { notifyMarks, notificationChannels, organization } = schema;

export const TRANSITION_EVENTS: NotifyEventType[] = ["security.kev_found", "security.critical_fixable", "agent.offline", "crd.drift", "release.drift"];
const BASELINE = "baseline";

/** A condition that is true now, and what to send when it starts. `subject` is kept for the "resolved" message. */
export type Condition = { key: string; subject: string; started: NotifyEvent };

/** Everything currently true for the organization that a transition event watches. */
export async function currentConditions(db: Db, orgId: OrgId, now = new Date()): Promise<Condition[]> {
  const out: Condition[] = [];
  for (const d of await deriveIssues(db, orgId, now)) {
    const where = d.clusters.map((c) => c.name).join(", ");
    if (d.kind === "crd_drift") {
      out.push({
        key: d.key,
        subject: where,
        started: { type: "crd.drift", title: d.title, text: d.summary, link: d.resource.href, facts: [{ label: "Cluster", value: where }], data: { issue: d.key } },
      });
    } else if (d.kind === "release_drift") {
      out.push({
        key: d.key,
        subject: d.clusters.map((c) => c.name).join(", "),
        started: { type: "release.drift", title: d.title, text: d.summary, link: d.resource.href, facts: [{ label: "Cluster", value: where }], data: { issue: d.key } },
      });
    } else if (d.kind === "agent_silent" && d.facts.kind === "agent_silent" && d.facts.silentMs !== null) {
      // An agent that never reported isn't "offline": it was never online (a freshly registered cluster).
      const cluster = d.clusters[0]!;
      out.push({
        key: d.key,
        subject: cluster.name,
        started: { type: "agent.offline", title: `Agent on ${cluster.name} is offline`, text: d.summary, link: d.resource.href, facts: [{ label: "Cluster", value: cluster.name }], data: { cluster: cluster.id, online: false } },
      });
    } else if (d.kind === "vulnerability" && d.facts.kind === "vulnerability" && d.facts.kev && d.vulnerability) {
      const cve = d.vulnerability.cve;
      out.push({
        key: `kev:${cve}`,
        subject: cve,
        started: {
          type: "security.kev_found",
          title: `${cve} (known exploited) is running in the fleet`,
          text: `${d.title}.${d.summary ? ` ${d.summary}.` : ""}${d.action ? ` Next step: ${d.action.label}.` : ""}`,
          link: `/vulnerabilities?panel=${encodeURIComponent(`cve:${cve}`)}`,
          facts: [
            { label: "Clusters", value: where },
            ...(d.vulnerability.fix ? [{ label: "Fix", value: `${d.vulnerability.fix.chart} ${d.vulnerability.fix.version}` }] : d.vulnerability.fixedIn ? [{ label: "Fixed in", value: d.vulnerability.fixedIn }] : []),
          ],
          data: { cve, kev: true },
        },
      });
    }
  }

  // Critical CVEs with a fix (a newer chart version, or a fixed package version) on production clusters.
  const crit = await fleetVulnerabilities(db, orgId, { severity: "critical", hasFix: true, limit: 500 });
  for (const v of crit.rows) {
    const prod = v.environments.filter((e) => isProduction(e.name));
    if (!prod.length) continue;
    const fix = v.fix ? `${v.fix.chart} ${v.fix.version}` : v.fixedIn ? `${v.pkg ?? "package"} ${v.fixedIn}` : null;
    out.push({
      key: `crit:${v.cve}`,
      subject: v.cve,
      started: {
        type: "security.critical_fixable",
        title: `Critical ${v.cve} with a fix is running in ${prod.map((e) => e.name).join(", ")}`,
        text: [v.title, v.pkg && `${v.pkg}${v.installed ? ` ${v.installed}` : ""}`].filter(Boolean).join(" · ") || v.cve,
        link: v.fix ? `/rollouts/new?chart=${v.fix.chartId}&to=${v.fix.chartVersionId}` : `/vulnerabilities?panel=${encodeURIComponent(`cve:${v.cve}`)}`,
        facts: [{ label: "Environments", value: prod.map((e) => e.name).join(", ") }, ...(fix ? [{ label: "Fix", value: fix }] : [])],
        data: { cve: v.cve, severity: "critical" },
      },
    });
  }
  return out;
}

/** One organization's transitions: notify what started, "back online" for agents that recovered. */
export async function orgTransitions(db: Db, orgId: OrgId, now = new Date()): Promise<{ started: number; ended: number; baseline: boolean }> {
  const channels = await db
    .select({ events: notificationChannels.events })
    .from(notificationChannels)
    .where(and(eq(notificationChannels.organizationId, orgId), eq(notificationChannels.enabled, true)));
  const listening = channels.some((c) => c.events.some((e) => TRANSITION_EVENTS.includes(e as NotifyEventType)));
  if (!listening) {
    // Nobody listens: forget, so a channel added later starts from a fresh baseline instead of a backlog.
    await db.delete(notifyMarks).where(eq(notifyMarks.organizationId, orgId));
    return { started: 0, ended: 0, baseline: false };
  }

  const conditions = await currentConditions(db, orgId, now);
  const byKey = new Map(conditions.map((c) => [c.key, c]));
  const marks = await db.select().from(notifyMarks).where(eq(notifyMarks.organizationId, orgId));
  const marked = new Map(marks.map((m) => [m.key, m]));

  if (!marked.has(BASELINE)) {
    await db
      .insert(notifyMarks)
      .values([{ organizationId: orgId, key: BASELINE, subject: null }, ...conditions.map((c) => ({ organizationId: orgId, key: c.key, subject: c.subject }))])
      .onConflictDoNothing();
    return { started: 0, ended: 0, baseline: true };
  }

  let started = 0;
  for (const c of conditions) {
    if (marked.has(c.key)) continue;
    // Claim the transition first: with two replicas (or an overlapping tick) only the insert that lands notifies.
    const claimed = await db.insert(notifyMarks).values({ organizationId: orgId, key: c.key, subject: c.subject }).onConflictDoNothing().returning({ key: notifyMarks.key });
    if (!claimed.length) continue;
    await notify(db, orgId, c.started);
    started++;
  }

  let ended = 0;
  const gone = marks.filter((m) => m.key !== BASELINE && !byKey.has(m.key));
  if (gone.length) {
    const removed = await db
      .delete(notifyMarks)
      .where(and(eq(notifyMarks.organizationId, orgId), inArray(notifyMarks.key, gone.map((m) => m.key))))
      .returning({ key: notifyMarks.key, subject: notifyMarks.subject });
    for (const m of removed) {
      if (!m.key.startsWith("silent:")) continue;
      const clusterId = m.key.slice("silent:".length);
      const name = m.subject ?? "a cluster";
      await notify(db, orgId, { type: "agent.offline", title: `Agent on ${name} is back online`, text: `The agent on ${name} reported again.`, link: `/fleet/${clusterId}`, facts: [{ label: "Cluster", value: name }], data: { cluster: clusterId, online: true } });
      ended++;
    }
  }
  return { started, ended, baseline: false };
}

/** Every organization's transitions (the notify-events job). One organization failing doesn't stop the rest. */
export async function transitionsTick(db: Db, now = new Date()) {
  const orgs = await db.select({ id: organization.id }).from(organization);
  const out = { organizations: orgs.length, started: 0, ended: 0, failed: 0 };
  for (const o of orgs) {
    try {
      const r = await orgTransitions(db, o.id as OrgId, now);
      out.started += r.started;
      out.ended += r.ended;
    } catch (err) {
      console.error("[notify-events]", o.id, err);
      out.failed++;
    }
  }
  return out;
}
