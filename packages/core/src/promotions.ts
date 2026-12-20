/**
 * The promotions board (apps/web /promotions): for each catalog chart, what
 * runs in each pipeline stage and whether a version has earned the next one.
 * The candidate is automation's (promotionCandidate) and the evidence is
 * lifecycle's (decidePromotion, through the domain's promotionEvidence); this
 * module only lays them out per chart and stage. Pure.
 */
import { promotionCandidate } from "./automation";
import type { HealthState } from "./health";
import { promotionSource, sortStages, type PromotionPolicy } from "./lifecycle";
import { compareSemVer, parseSemVer } from "./semver";

export type CellRelease = { clusterId: string; version: string; state: HealthState; deployedAt: Date | null };

export type CellVersion = {
  version: string;
  /** Clusters with a release of the chart on this version. */
  clusters: number;
  /** Of those, clusters where every release on this version is healthy. */
  healthy: number;
  /** Clusters with a degraded release on this version. */
  failing: number;
  /** The latest deploy among the healthy clusters: all of them have run it at least since then. null when none is healthy or no deploy time was reported. */
  runningSince: Date | null;
};

const desc = (a: string, b: string) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  if (x && y) return compareSemVer(y, x);
  if (x) return -1;
  if (y) return 1;
  return a.localeCompare(b);
};

/** One stage's releases of one chart, per version (newest first). */
export function summarizeCell(releases: CellRelease[]): CellVersion[] {
  const byVersion = new Map<string, Map<string, CellRelease[]>>();
  for (const r of releases) {
    const clusters = byVersion.get(r.version) ?? new Map<string, CellRelease[]>();
    clusters.set(r.clusterId, [...(clusters.get(r.clusterId) ?? []), r]);
    byVersion.set(r.version, clusters);
  }
  return [...byVersion]
    .map(([version, clusters]) => {
      let healthy = 0;
      let failing = 0;
      let since: number | null = null;
      let sinceKnown = true;
      for (const rs of clusters.values()) {
        if (rs.some((r) => r.state === "degraded")) failing++;
        if (rs.every((r) => r.state === "healthy")) {
          healthy++;
          const t = rs.map((r) => r.deployedAt?.getTime() ?? null);
          if (t.some((x) => x === null)) sinceKnown = false;
          else since = Math.max(since ?? 0, ...(t as number[]));
        }
      }
      return { version, clusters: clusters.size, healthy, failing, runningSince: healthy && sinceKnown && since !== null ? new Date(since) : null };
    })
    .sort((a, b) => desc(a.version, b.version));
}

export type BoardStage = { name: string; rank: number; promotion: PromotionPolicy | null };

/**
 * Where a stage's evidence comes from: its promotion policy's source when it
 * has one (`required`), else the stage before it, so the board can still show
 * the evidence ("shown, not required"). null for the first stage.
 */
export function evidenceSource(stages: BoardStage[], name: string): { from: string; required: boolean } | null {
  const sorted = sortStages(stages);
  const i = sorted.findIndex((s) => s.name === name);
  if (i < 0) return null;
  const policy = promotionSource(sorted.map((s) => ({ ...s, approvalsRequired: null, bakeMinutes: 0, allowedDrivers: null })), name);
  if (policy) return { from: policy, required: true };
  return i > 0 ? { from: sorted[i - 1]!.name, required: false } : null;
}

export type PromotionStep = {
  from: string;
  to: string;
  /** The target stage has a promotion policy: the evidence must be met. */
  required: boolean;
  /** The version to propose for `to`: automation's promotionCandidate over what's healthy in `from`. */
  candidate: string | null;
};

/**
 * One step per stage that has a source: the newest version running healthily
 * (and without failures) in the source that's newer than something the target
 * runs. `promotable` limits candidates (e.g. to catalog versions).
 */
export function promotionSteps(stages: BoardStage[], cells: Record<string, CellVersion[]>, promotable: (version: string) => boolean = () => true): PromotionStep[] {
  const out: PromotionStep[] = [];
  for (const s of sortStages(stages)) {
    const src = evidenceSource(stages, s.name);
    if (!src) continue;
    const healthy = (cells[src.from] ?? []).filter((v) => v.healthy > 0 && v.failing === 0 && promotable(v.version)).map((v) => v.version);
    const running = (cells[s.name] ?? []).map((v) => v.version);
    out.push({ from: src.from, to: s.name, required: src.required, candidate: promotionCandidate(healthy, running) });
  }
  return out;
}

export type StepVerdict = "ready" | "held";

/**
 * A candidate is ready when the target isn't frozen and the evidence is met
 * (or not required); otherwise it's held. No candidate: no verdict.
 */
export function stepVerdict(step: PromotionStep, facts: { evidenceAllowed: boolean | null; frozen: boolean }): StepVerdict | null {
  if (!step.candidate) return null;
  if (facts.frozen) return "held";
  if (step.required && facts.evidenceAllowed !== true) return "held";
  return "ready";
}

export type RowStatus = "ready" | "held" | "current";

/** A chart's row: ready if any step is, else held if any is, else current. */
export function rowStatus(verdicts: (StepVerdict | null)[]): RowStatus {
  if (verdicts.includes("ready")) return "ready";
  if (verdicts.includes("held")) return "held";
  return "current";
}

/** What a row with nothing to promote says: a chart running nowhere isn't "up to date". */
export function idleLabel(row: { behind: boolean; cells: { versions: unknown[] }[] }): "not deployed" | "behind the catalog" | "up to date" {
  if (!row.cells.some((c) => c.versions.length > 0)) return "not deployed";
  return row.behind ? "behind the catalog" : "up to date";
}

/** Something runs a version older than the newest in the catalog. */
export function behindCatalog(newest: string | null, running: string[]): boolean {
  const n = newest ? parseSemVer(newest) : null;
  if (!n) return false;
  return running.some((v) => {
    const s = parseSemVer(v);
    return !!s && compareSemVer(s, n) < 0;
  });
}

export const PROMOTION_FILTERS = ["all", "ready", "held", "behind"] as const;
export type PromotionFilter = (typeof PROMOTION_FILTERS)[number];

export function matchesPromotionFilter(row: { status: RowStatus; behind: boolean }, filter: PromotionFilter): boolean {
  if (filter === "all") return true;
  if (filter === "behind") return row.behind;
  return row.status === filter;
}
