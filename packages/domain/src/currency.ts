/**
 * Release currency (core/chart-currency): whether a release on an older chart version is really behind. It
 * isn't when its running images are already the newest catalog version's defaults (Flux image automation)
 * and the chart's files between the two versions differ only in image tags, appVersion and version. Used
 * everywhere "behind" is counted: the cluster page / release panel (clusters.getCluster), the chart's Where
 * it runs (blast-radius.ts), the Charts list (list-browse.ts), Overview version currency (overview.ts) and
 * promotions' "behind the catalog" (promotions.ts). Org-scoped through runningVersions and the charts join.
 */
import { chartCurrency, versionTokens, type ChartCurrency, type ChartFile } from "@charthouse/core/chart-currency";
import type { RunningImageVersion } from "@charthouse/core/running-version";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray } from "drizzle-orm";

import { runningVersions, type RunningVersionInput } from "./running-versions";
import { runningKey } from "./scanning";
import type { OrgId } from "./scope";

const { charts, chartVersions, chartFiles, chartVersionImages } = schema;

export type CurrencyInput = RunningVersionInput & {
  /** SemVer-older than the newest catalog version. */
  behind: boolean;
};

/**
 * Each release's currency, by runningKey. `images`: the running image versions when the caller already has
 * them (computed with the same latestVersionId), else they're read here.
 */
export async function releaseCurrency(db: Db, orgId: OrgId, releases: CurrencyInput[], images?: Map<string, RunningImageVersion>): Promise<Map<string, ChartCurrency>> {
  const out = new Map<string, ChartCurrency>();
  if (!releases.length) return out;
  const behind = releases.filter((r) => r.behind && r.latestVersionId);
  const imgs = images ?? (behind.length ? await runningVersions(db, orgId, behind) : new Map<string, RunningImageVersion>());

  // Only releases whose images already are the newest version's defaults need the chart files compared.
  const candidates = behind.filter((r) => imgs.get(runningKey(r.clusterId, r))?.matchesLatestDefaults === true && r.chartVersionId);
  const versionIds = [...new Set(candidates.flatMap((r) => [r.chartVersionId!, r.latestVersionId!]))];
  const files = new Map<string, ChartFile[]>();
  const tokens = new Map<string, string[]>();
  if (versionIds.length) {
    const [frows, vrows, irows] = await Promise.all([
      db
        .select({ versionId: chartFiles.chartVersionId, path: chartFiles.path, content: chartFiles.content })
        .from(chartFiles)
        .innerJoin(chartVersions, eq(chartVersions.id, chartFiles.chartVersionId))
        .innerJoin(charts, eq(charts.id, chartVersions.chartId))
        .where(and(inArray(chartFiles.chartVersionId, versionIds), eq(charts.organizationId, orgId))),
      db
        .select({ id: chartVersions.id, version: chartVersions.version, appVersion: chartVersions.appVersion })
        .from(chartVersions)
        .innerJoin(charts, eq(charts.id, chartVersions.chartId))
        .where(and(inArray(chartVersions.id, versionIds), eq(charts.organizationId, orgId))),
      db.select({ versionId: chartVersionImages.chartVersionId, tag: chartVersionImages.tag }).from(chartVersionImages).where(inArray(chartVersionImages.chartVersionId, versionIds)),
    ]);
    for (const f of frows) files.set(f.versionId, [...(files.get(f.versionId) ?? []), { path: f.path, content: f.content }]);
    for (const v of vrows) tokens.set(v.id, [v.version, v.appVersion ?? ""]);
    for (const i of irows) if (i.tag && tokens.has(i.versionId)) tokens.get(i.versionId)!.push(i.tag);
  }

  const byPair = new Map<string, ChartCurrency>();
  for (const r of releases) {
    const k = runningKey(r.clusterId, r);
    const img = imgs.get(k) ?? null;
    if (!r.behind || img?.matchesLatestDefaults !== true) {
      out.set(k, chartCurrency({ behind: r.behind, images: img, files: null }));
      continue;
    }
    const pair = `${r.chartVersionId ?? "-"}\u0000${r.latestVersionId}`;
    let c = byPair.get(pair);
    if (!c || c.images !== img.version) {
      const from = r.chartVersionId ? files.get(r.chartVersionId) : undefined;
      const to = files.get(r.latestVersionId!);
      const toks = versionTokens([...(r.chartVersionId ? (tokens.get(r.chartVersionId) ?? []) : []), ...(tokens.get(r.latestVersionId!) ?? [])]);
      c = chartCurrency({ behind: true, images: img, files: from?.length && to?.length ? { from, to, tokens: toks } : null });
      byPair.set(pair, c);
    }
    out.set(k, c);
  }
  return out;
}

/** A release as clusters.loadState matches it to the catalog (structural, so callers pass `state.matched` rows). */
type Matched = {
  r: { managedBy: string; namespace: string; name: string; appVersion: string | null };
  m: { behind: boolean; versionRow: { id: string } | null; entry: { versions: { id: string }[] } } | null;
};

/** The currency input for loadState's matched releases (the newest version only when SemVer-behind). */
export function currencyInput(clusterId: string, { r, m }: Matched): CurrencyInput {
  return {
    clusterId,
    managedBy: r.managedBy,
    namespace: r.namespace,
    name: r.name,
    chartVersionId: m?.versionRow?.id ?? null,
    appVersion: r.appVersion,
    latestVersionId: m?.behind ? (m.entry.versions[0]?.id ?? null) : null,
    behind: !!m?.behind,
  };
}

/** Currency for every catalog-matched release of loadState's clusters, by runningKey. */
export async function stateCurrency(db: Db, orgId: OrgId, states: { c: { id: string }; state: { matched: Matched[] } }[]): Promise<Map<string, ChartCurrency>> {
  return releaseCurrency(db, orgId, states.flatMap(({ c, state }) => state.matched.filter((x) => x.m).map((x) => currencyInput(c.id, x))));
}
