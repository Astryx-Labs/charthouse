/**
 * The Misconfigurations page: core/misconfig findings of every release agents report (misconfig-findings.ts),
 * grouped by rule (core/misconfig-rollup), in two views: the chart's defaults, or rendered with your values.
 *
 * Accepted findings (exceptions.ts: an acceptance in force covers them) aren't counted as failing: each rule
 * counts its open objects and releases, says how many are accepted, and lists the accepted occurrences after
 * the open ones with the acceptance that covers them.
 */
import { coveringException, EXPIRES_SOON_MS } from "@charthouse/core/exceptions";
import { MISCONFIG_RULES, misconfigTotals, rollupMisconfigurations, type MisconfigView, type RollupInput, type RuleRow } from "@charthouse/core/misconfig-rollup";
import { haystack, runListFilter, type ListFilter } from "@charthouse/core/list-filter";
import { MISCONFIGURATIONS } from "@charthouse/core/list-pages";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";

import { applyingExceptions } from "./exceptions";
import { releaseFindings } from "./misconfig-findings";
import { inVisibleFleet, sees, type OrgId, type Visible } from "./scope";

const SEVERITY_ORDER: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

/**
 * `visible` (scope.ts): only releases on clusters the caller sees (rules, occurrences, totals, facets); acceptance
 * counts include chart-wide acceptances and those on visible clusters.
 */
export async function misconfigurationRollup(db: Db, orgId: OrgId, input: { view?: MisconfigView; /** core/list-pages MISCONFIGURATIONS. */ list?: ListFilter } = {}, now = new Date(), visible?: Visible) {
  const view = input.view ?? "defaults";
  const found = await releaseFindings(db, orgId, visible);
  // Acceptances for a cluster the caller doesn't see cover none of its releases: leave them out (and out of the counts).
  const applying = (await applyingExceptions(db, orgId, now)).filter((e) => !visible || !e.clusterId || sees(visible, e.clusterId));

  // Split each release's findings into open and accepted; the accepted ones remember their acceptance.
  const open: RollupInput[] = [];
  const accepted: RollupInput[] = [];
  const acceptedBy = new Map<string, string>();
  const occKey = (r: RollupInput["release"], f: { rule: string; object: { kind: string; name: string }; container: string | null }) => `${r.clusterId}\u0000${r.namespace}/${r.name}\u0000${f.rule}\u0000${f.object.kind}/${f.object.name}\u0000${f.container ?? ""}`;
  for (const i of found.inputs) {
    const split = (findings: RollupInput["defaults"]) => {
      if (!findings || !applying.length) return { open: findings, accepted: findings ? [] : null };
      const o: NonNullable<RollupInput["defaults"]>[number][] = [];
      const a: typeof o = [];
      for (const f of findings) {
        const e = coveringException(applying, { rule: f.rule, release: { clusterId: i.release.clusterId, namespace: i.release.namespace, name: i.release.name, chart: i.release.chart }, object: f.object, container: f.container });
        if (e) {
          a.push(f);
          acceptedBy.set(occKey(i.release, f), e.id);
        } else o.push(f);
      }
      return { open: o, accepted: a };
    };
    const d = split(i.defaults);
    const p = split(i.deployed);
    open.push({ release: i.release, defaults: d.open, deployed: p.open });
    accepted.push({ release: i.release, defaults: d.accepted, deployed: p.accepted });
  }

  const rolled = rollupMisconfigurations(open, view);
  const rolledAccepted = rollupMisconfigurations(accepted, view);
  const totals = misconfigTotals(rolled);
  const acceptedRows = new Map(rolledAccepted.rules.map((r) => [r.rule, r]));
  const rows: RuleRow[] = [...rolled.rules];
  for (const r of rolledAccepted.rules) if (!rows.some((x) => x.rule === r.rule)) rows.push({ ...r, releases: 0, objects: 0, fixIn: null, occurrences: [] });

  const occurrence = (o: RuleRow["occurrences"][number], exceptionId: string | null) => ({ release: o.release, object: o.object, container: o.container, message: o.message, fix: o.fix, fixIn: o.fixIn, exceptionId });
  const out = rows.map((x) => {
    const acc = acceptedRows.get(x.rule);
    return {
      rule: x.rule,
      title: x.title,
      why: MISCONFIG_RULES[x.rule as keyof typeof MISCONFIG_RULES]?.why ?? null,
      severity: x.severity,
      releases: x.releases,
      objects: x.objects,
      fixIn: x.fixIn,
      occurrences: [...x.occurrences.map((o) => occurrence(o, null)), ...(acc?.occurrences ?? []).map((o) => occurrence(o, acceptedBy.get(occKey(o.release, { rule: x.rule, object: o.object, container: o.container })) ?? null))],
      accepted: acc?.objects ?? 0,
    };
  });
  let listed: ReturnType<typeof runListFilter<(typeof out)[number]>> | null = null;
  if (input.list) {
    const envs = new Map((await db.select({ id: schema.clusters.id, environment: schema.clusters.environment }).from(schema.clusters).where(inVisibleFleet(orgId, visible))).map((c) => [c.id, c.environment]));
    const names = new Map(out.flatMap((r) => r.occurrences.map((o) => [o.release.clusterId, o.release.cluster] as const)));
    listed = runListFilter(
      out,
      MISCONFIGURATIONS,
      {
        text: (r) => haystack(r.rule, r.title, r.occurrences.flatMap((o) => [o.release.name, o.release.namespace, o.release.cluster, o.release.chart, o.object.name, o.object.kind])),
        facets: {
          severity: (r) => r.severity,
          fixin: (r) => r.fixIn ?? "unknown",
          accepted: (r) => r.accepted > 0,
          rule: (r) => r.rule,
          release: (r) => [...new Set(r.occurrences.map((o) => `${o.release.namespace}/${o.release.name}`))],
          chart: (r) => [...new Set(r.occurrences.map((o) => o.release.chart))],
          cluster: (r) => [...new Set(r.occurrences.map((o) => o.release.clusterId))],
          environment: (r) => [...new Set(r.occurrences.map((o) => envs.get(o.release.clusterId)).filter((e): e is string => !!e))],
        },
        sorts: {
          severity: (a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0) || b.releases - a.releases || a.rule.localeCompare(b.rule),
          releases: (a, b) => b.releases - a.releases || a.rule.localeCompare(b.rule),
          rule: (a, b) => a.rule.localeCompare(b.rule),
        },
        labels: { cluster: (id) => names.get(id) },
      },
      input.list,
    );
  }
  return {
    view,
    deployedAvailable: found.renders > 0 && found.inputs.some((i) => i.deployed !== null),
    totals: {
      ...totals,
      fixableInValues: view === "deployed" ? totals.fixableInValues : null,
      checked: rolled.checked,
      releases: found.releases,
      notImported: found.notImported,
      versionNotImported: found.versionNotImported,
      notScanned: found.notScanned,
      notRendered: found.notRendered,
      accepted: {
        exceptions: applying.length,
        expiresSoon: applying.filter((e) => e.expiresAt.getTime() - now.getTime() <= EXPIRES_SOON_MS).length,
        findings: rolledAccepted.rules.reduce((n, r) => n + r.objects, 0),
      },
    },
    rules: listed ? listed.rows : out,
    matching: listed ? listed.matching : out.length,
    facets: listed?.facets ?? {},
    groups: null,
  };
}
