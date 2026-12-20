/**
 * The Overview, risk first: pure rules over the Issues inbox.
 *
 * - Risk combinations: several kinds of issue stacked on one cluster. Each is
 *   ranked on its own in the inbox; together they're worse (a degraded edge
 *   proxy running an exploited CVE on a cluster with no Git review).
 * - Risk by environment: issues grouped into a few categories per environment.
 * - Trend: daily snapshots of active issues, today taken live.
 */
import type { Driver } from "./lifecycle";
import { isProduction, type IssueKind, type IssueSeverity } from "./issues";

const RANK: Record<IssueSeverity, number> = { critical: 3, high: 2, medium: 1, low: 0 };
const BY_RANK: IssueSeverity[] = ["low", "medium", "high", "critical"];
const worse = (a: IssueSeverity, b: IssueSeverity) => (RANK[a] >= RANK[b] ? a : b);

export type OverviewIssue = {
  key: string;
  kind: IssueKind;
  severity: IssueSeverity;
  clusters: { id: string; name: string; environment: string | null; driver: Driver }[];
};

/** How the inbox's kinds read as risk factors. */
export const KIND_FACTOR: Record<IssueKind, string> = {
  vulnerability: "exploited CVE",
  crd_drift: "CRD drift",
  rollout_failed: "failed delivery",
  rollout_paused: "rollout paused",
  agent_silent: "agent silent",
  policy_violation: "version policy",
  command_failed: "failed command",
  automation_failed: "automation failing",
  rendered_check: "rendered check",
  exception_expiring: "acceptance expiring",
  agent_version_skew: "agent version skew",
  release_drift: "release drift",
  unsigned_image: "unsigned image",
};

export type RiskCombination = {
  clusterId: string;
  cluster: string;
  environment: string | null;
  driver: Driver;
  severity: IssueSeverity;
  /** Issue kinds on this cluster, worst first. */
  kinds: IssueKind[];
  /** Conditions that make the stack worse: production, and no Git review (direct drivers). */
  conditions: ("production" | "direct driver")[];
  issueKeys: string[];
};

const DIRECT: Driver[] = ["helm", "managed"];

/**
 * Clusters where two or more kinds of issue meet. The combination is as bad as
 * its worst issue, one level worse when three or more kinds stack or when two
 * stack on a production cluster with no Git review. Rollout-level issues that
 * aren't about the cluster itself (a person's pause) don't count as a factor.
 */
export function riskCombinations(issues: OverviewIssue[], limit = 5): RiskCombination[] {
  const byCluster = new Map<string, { c: OverviewIssue["clusters"][number]; issues: OverviewIssue[] }>();
  for (const i of issues) {
    if (i.kind === "rollout_paused" && i.severity === "low") continue;
    for (const c of i.clusters) {
      const e = byCluster.get(c.id) ?? { c, issues: [] };
      e.issues.push(i);
      byCluster.set(c.id, e);
    }
  }
  const out: RiskCombination[] = [];
  for (const { c, issues: list } of byCluster.values()) {
    const worstByKind = new Map<IssueKind, IssueSeverity>();
    for (const i of list) worstByKind.set(i.kind, worse(worstByKind.get(i.kind) ?? "low", i.severity));
    if (worstByKind.size < 2) continue;
    const kinds = [...worstByKind].sort((a, b) => RANK[b[1]] - RANK[a[1]] || a[0].localeCompare(b[0])).map(([k]) => k);
    const conditions: RiskCombination["conditions"] = [];
    if (isProduction(c.environment)) conditions.push("production");
    if (DIRECT.includes(c.driver)) conditions.push("direct driver");
    const base = [...worstByKind.values()].reduce(worse);
    const stacked = kinds.length >= 3 || conditions.length === 2;
    out.push({
      clusterId: c.id,
      cluster: c.name,
      environment: c.environment,
      driver: c.driver,
      severity: stacked ? BY_RANK[Math.min(RANK[base] + 1, 3)]! : base,
      kinds,
      conditions,
      issueKeys: list.map((i) => i.key).sort(),
    });
  }
  return out.sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.kinds.length - a.kinds.length || b.conditions.length - a.conditions.length || a.cluster.localeCompare(b.cluster)).slice(0, limit);
}

export type SeverityCounts = { critical: number; high: number; medium: number; low: number };
export type IssueSnapshot = SeverityCounts & { day: string; byEnvironment: Record<string, SeverityCounts> };
export type TrendPoint = { day: string; critical: number | null; high: number | null; medium: number | null };

/** UTC day of a date, YYYY-MM-DD. */
export const utcDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * One point per day for the last `days` days, ending today (live counts).
 * Days without a snapshot are null (a gap, not zero: nothing was measured).
 * With an environment, the per-environment counts are used.
 */
export function issueTrend(snapshots: IssueSnapshot[], today: { day: string; counts: SeverityCounts; byEnvironment: Record<string, SeverityCounts> }, days: number, environment?: string): TrendPoint[] {
  const pick = (s: { counts?: SeverityCounts; byEnvironment: Record<string, SeverityCounts> } & Partial<SeverityCounts>) => {
    if (environment) return s.byEnvironment[environment] ?? { critical: 0, high: 0, medium: 0, low: 0 };
    return s.counts ?? (s as SeverityCounts);
  };
  const byDay = new Map(snapshots.map((s) => [s.day, pick(s)]));
  byDay.set(today.day, pick(today));
  const end = new Date(`${today.day}T00:00:00Z`).getTime();
  const out: TrendPoint[] = [];
  for (let n = days - 1; n >= 0; n--) {
    const day = utcDay(new Date(end - n * 86_400_000));
    const c = byDay.get(day);
    out.push({ day, critical: c ? c.critical : null, high: c ? c.high : null, medium: c ? c.medium : null });
  }
  return out;
}

/** Change from the first measured point to the last, as a fraction (−0.22 = 22% fewer); null without two points or from zero. */
export function trendChange(points: TrendPoint[]): number | null {
  const measured = points.filter((p) => p.critical !== null && p.high !== null);
  if (measured.length < 2) return null;
  const total = (p: TrendPoint) => (p.critical ?? 0) + (p.high ?? 0);
  const first = total(measured[0]!);
  return first === 0 ? null : (total(measured[measured.length - 1]!) - first) / first;
}

// ---------------------------------------------------------------------------
// Posture: one score out of 100 from five sub-scores, each the share of the
// fleet in good shape (partial credit for partly bad), so it doesn't grow
// with fleet size.

export type ReleaseSecurity = { kev: number; critical: number; high: number };
/** A running release's security: known exploited 0, a critical 0.4, a high 0.8, otherwise 1. Unscanned releases aren't counted. */
export const releaseSecurity = (s: ReleaseSecurity): number => (s.kev > 0 ? 0 : s.critical > 0 ? 0.4 : s.high > 0 ? 0.8 : 1);

export type PostureInput = {
  /** One entry per running release whose version has been scanned. */
  releases: ReleaseSecurity[];
  /** One entry per reporting cluster: CRDs behind their chart and modified live. */
  clusters: { behind: number; modified: number }[];
  /** Releases matched to the catalog. */
  currency: { tracked: number; onLatest: number; endOfLife: number };
  /** One entry per running, scanned version: its misconfigurations by severity. */
  versions: { critical: number; high: number; medium: number }[];
  /** Share of rollout targets that ended healthy (30 days); null with none. */
  deliverySuccess: number | null;
};

export const POSTURE_WEIGHTS = { security: 0.3, drift: 0.2, currency: 0.2, configuration: 0.15, delivery: 0.15 } as const;
export type PostureArea = keyof typeof POSTURE_WEIGHTS;
export type Posture = Record<PostureArea, number | null> & { overall: number | null; drag: PostureArea | null };

const share = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const pct = (x: number | null) => (x === null ? null : Math.round(Math.max(0, Math.min(1, x)) * 100));

/**
 * Sub-scores, each 0–100 (null when there's nothing to measure):
 * - security: average release security (releaseSecurity);
 * - drift: clusters with a CRD modified live count 0, with CRDs behind 0.5, clean 1;
 * - currency: share on latest, end-of-life releases counted as 0 (the rest behind count 0.5);
 * - configuration: versions with a critical/high misconfiguration 0.4, medium only 0.8, clean 1;
 * - delivery: rollout success.
 * Overall is the weighted average of the measured ones; drag is the lowest.
 */
export function posture(input: PostureInput): Posture {
  const security = pct(share(input.releases.map(releaseSecurity)));
  const drift = pct(share(input.clusters.map((c) => (c.modified > 0 ? 0 : c.behind > 0 ? 0.5 : 1))));
  const { tracked, onLatest, endOfLife } = input.currency;
  const currency = tracked ? pct((onLatest + 0.5 * Math.max(0, tracked - onLatest - endOfLife)) / tracked) : null;
  const configuration = pct(share(input.versions.map((v) => (v.critical + v.high > 0 ? 0.4 : v.medium > 0 ? 0.8 : 1))));
  const delivery = pct(input.deliverySuccess);
  const areas: Record<PostureArea, number | null> = { security, drift, currency, configuration, delivery };
  const measured = (Object.keys(areas) as PostureArea[]).filter((k) => areas[k] !== null);
  const weight = measured.reduce((a, k) => a + POSTURE_WEIGHTS[k], 0);
  const overall = measured.length ? Math.round(measured.reduce((a, k) => a + areas[k]! * POSTURE_WEIGHTS[k], 0) / weight) : null;
  const drag = measured.length ? measured.reduce((a, k) => (areas[k]! < areas[a]! ? k : a)) : null;
  return { ...areas, overall, drag };
}

/** Words for a score. */
export const postureLabel = (score: number | null) => (score === null ? "Not measured" : score >= 90 ? "Strong" : score >= 75 ? "Good" : score >= 55 ? "Fair" : "Weak");

// ---------------------------------------------------------------------------
// Chart risk

export type ChartRiskInput = {
  /** Worst running version's findings ("not affected" decisions excluded). */
  kev: number;
  critical: number;
  high: number;
  /** Critical or high misconfigurations in the worst running version. */
  misconfigHigh: number;
  /** Clusters where one of the chart's CRDs is modified live / behind. */
  driftModified: number;
  driftBehind: number;
  /** Releases on an end-of-life version, and the share of releases not on latest. */
  endOfLife: number;
  behindShare: number;
};

/**
 * 0–100, higher is worse. Known-exploited CVEs and hand-edited CRDs weigh most
 * (one alone is critical); end-of-life next; then criticals, misconfigurations,
 * drift and how far the fleet lags. Severity: any KEV or modified CRD is
 * critical; otherwise by score (≥45 high, ≥20 medium).
 */
export function chartRisk(r: ChartRiskInput): { score: number; severity: IssueSeverity } {
  const score = Math.min(100, Math.round(r.kev * 60 + r.driftModified * 30 + (r.endOfLife > 0 ? 30 : 0) + r.critical * 12 + Math.min(r.high, 10) * 2 + r.misconfigHigh * 8 + Math.min(r.driftBehind, 10) * 2 + r.behindShare * 15));
  const severity: IssueSeverity = r.kev > 0 || r.driftModified > 0 ? "critical" : score >= 45 ? "high" : score >= 20 ? "medium" : "low";
  return { score: severity === "critical" ? Math.max(score, 75) : score, severity };
}

// ---------------------------------------------------------------------------
// Chart × environment

export type MatrixInput = { versions: string[]; latest: string | null; kev: boolean; modified: boolean; failing: boolean; driftBehind: boolean; endOfLife: boolean };
export type MatrixCell = { status: "ok" | "warn" | "bad" | "none"; label: string; flags: string[] };

/**
 * One cell: the version(s) a chart runs in an environment and how it's doing.
 * bad: known-exploited CVE, CRD modified live, or a failing release.
 * warn: behind latest, CRDs behind, or end-of-life. ok: latest and clean.
 */
export function matrixCell(m: MatrixInput): MatrixCell {
  if (!m.versions.length) return { status: "none", label: "—", flags: [] };
  const versions = [...new Set(m.versions)];
  const label = versions.length === 1 ? versions[0]! : `${versions.length} versions`;
  const flags = [m.kev && "KEV", m.modified && "modified", m.failing && "failing", m.endOfLife && "EOL", m.driftBehind && "drift", versions.some((v) => m.latest && v !== m.latest) && "behind"].filter((x): x is string => !!x);
  const status = m.kev || m.modified || m.failing ? "bad" : flags.length ? "warn" : "ok";
  return { status, label, flags };
}
