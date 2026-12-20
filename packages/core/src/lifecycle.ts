/**
 * Lifecycle staging (docs/smart-planning.md §5): environments as an ordered
 * pipeline, promotion evidence between them, change freezes, and a fleet
 * version policy per chart. Pure rules; every decision names the rule and
 * the facts behind it. The domain layer (packages/domain/src/policies.ts)
 * feeds them what the catalog, the rollouts and the spoke agents know.
 */
import { parseRange, satisfies } from "./range";
import { environmentRank, requiredApprovals, type Severity } from "./rollout";
import { compareSemVer, parseSemVer } from "./semver";

export type Driver = "flux" | "argocd" | "helm" | "managed";
export const DRIVERS: readonly Driver[] = ["flux", "argocd", "helm", "managed"];

const HOUR = 3_600_000;

// ---------------------------------------------------------------------------
// Pipeline

/** "A version may enter this environment only after it has been healthy in `from` on ≥minClusters clusters for ≥minHours, with no failed target." */
export type PromotionPolicy = {
  /** Where the evidence must come from; null means the previous stage of the pipeline. */
  from: string | null;
  minClusters: number;
  minHours: number;
  /** Any failed target (or failing release) on that version in `from` blocks promotion. */
  noFailures: boolean;
};

export type Stage = {
  name: string;
  /** Lower is earlier. */
  rank: number;
  /** Overrides the default rule (1, or 2 for breaking); breaking still adds one. null keeps the default rule. */
  approvalsRequired: number | null;
  /** Minimum time each wave in this environment must stay healthy before the next can start. */
  bakeMinutes: number;
  /** null allows every driver. */
  allowedDrivers: Driver[] | null;
  promotion: PromotionPolicy | null;
};

/** Ordered by rank, then name: the order versions travel in. */
export const sortStages = <T extends { name: string; rank: number }>(stages: T[]): T[] => [...stages].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name));

/**
 * The pipeline Charthouse starts with when none is configured: the
 * environments clusters already use (dev, staging and prod when there are
 * none), in the order environmentRank gives. Development stages need no
 * approval and bake 10 minutes; pre-production needs one and must first be
 * healthy in the stage before for an hour; production needs two and 24 hours
 * of health on 3 clusters of the stage before (or all of them, if fewer).
 */
export function defaultPipeline(environments: (string | null)[]): Stage[] {
  const names = [...new Set(environments.filter((e): e is string => !!e && e.trim() !== ""))];
  const list = names.length ? names : ["dev", "staging", "prod"];
  const sorted = [...list].sort((a, b) => environmentRank(a) - environmentRank(b) || a.localeCompare(b));
  return sorted.map((name, i) => {
    const r = environmentRank(name);
    const first = i === 0;
    const prod = r >= 5;
    const dev = r <= 1;
    return {
      name,
      rank: (i + 1) * 10,
      approvalsRequired: dev ? 0 : prod ? 2 : 1,
      bakeMinutes: prod ? 60 : dev ? 10 : 30,
      allowedDrivers: null,
      promotion: first ? null : prod ? { from: null, minClusters: 3, minHours: 24, noFailures: true } : { from: null, minClusters: 1, minHours: 1, noFailures: true },
    };
  });
}

/** The stage evidence for `name` comes from: its policy's `from`, else the stage before it. null for the first stage or no policy. */
export function promotionSource(stages: Stage[], name: string): string | null {
  const sorted = sortStages(stages);
  const i = sorted.findIndex((s) => s.name === name);
  if (i < 0) return null;
  const policy = sorted[i]!.promotion;
  if (!policy) return null;
  if (policy.from) return policy.from;
  return i > 0 ? sorted[i - 1]!.name : null;
}

/** Approvals a plan needs to enter a stage: the stage's number (or the default rule), plus one for breaking CRD changes. */
export function approvalsFor(stage: Pick<Stage, "approvalsRequired"> | null | undefined, severity: Severity): number {
  if (!stage || stage.approvalsRequired === null) return requiredApprovals(severity);
  return stage.approvalsRequired + (severity === "breaking" ? 1 : 0);
}

/** Is this driver allowed in the stage? A stage with no list allows all. */
export const driverAllowed = (stage: Pick<Stage, "allowedDrivers">, driver: Driver): boolean => !stage.allowedDrivers || stage.allowedDrivers.includes(driver);

// ---------------------------------------------------------------------------
// Promotion evidence

export type EvidenceCluster = {
  name: string;
  /** When this cluster was last seen to become healthy on the version; null if it isn't healthy on it. */
  healthySince: Date | null;
  /** A failed rollout target or a failing release on this version. */
  failed: boolean;
};

export type PromotionDecision = {
  allowed: boolean;
  reasons: string[];
  /** Clusters needed: minClusters, or every cluster of `from` when it has fewer. */
  needed: number;
  qualified: number;
  /** When the evidence will be met if nothing changes (enough clusters already healthy, waiting on time). */
  readyAt: Date | null;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const fmtHours = (h: number) => (h === 1 ? "1 h" : `${h} h`);

/**
 * Has a version earned its way into the next environment? Counts clusters of
 * `from` that are healthy on it and have been for at least `minHours`; a
 * failure there blocks when the policy says so.
 */
export function decidePromotion(policy: PromotionPolicy, from: string, clusters: EvidenceCluster[], now: Date): PromotionDecision {
  const reasons: string[] = [];
  if (!clusters.length) {
    return { allowed: false, reasons: [`no clusters in ${from} to collect evidence from`], needed: policy.minClusters, qualified: 0, readyAt: null };
  }
  const needed = Math.max(1, Math.min(policy.minClusters, clusters.length));
  const minMs = policy.minHours * HOUR;
  const failed = clusters.filter((c) => c.failed);
  const healthy = clusters.filter((c) => !c.failed && c.healthySince);
  const qualified = healthy.filter((c) => now.getTime() - c.healthySince!.getTime() >= minMs);

  let allowed = true;
  if (policy.noFailures && failed.length) {
    allowed = false;
    reasons.push(`failed in ${from} on ${failed.map((c) => c.name).join(", ")}`);
  }
  let readyAt: Date | null = null;
  if (qualified.length < needed) {
    allowed = false;
    const capped = needed < policy.minClusters ? ` (all ${needed} in ${from})` : "";
    reasons.push(`healthy in ${from} for ≥${fmtHours(policy.minHours)} on ${qualified.length} of ${plural(needed, "required cluster")}${capped}`);
    if (healthy.length >= needed) {
      const times = healthy.map((c) => c.healthySince!.getTime() + minMs).sort((a, b) => a - b);
      readyAt = new Date(times[needed - 1]!);
      if (!(policy.noFailures && failed.length)) reasons.push(`evidence complete at ${readyAt.toISOString()} if they stay healthy`);
    }
  } else {
    const since = qualified.map((c) => c.healthySince!.getTime()).sort((a, b) => a - b);
    reasons.push(`healthy in ${from} on ${plural(qualified.length, "cluster")} for ≥${fmtHours(policy.minHours)} (earliest since ${new Date(since[0]!).toISOString()})`);
    if (policy.noFailures && !failed.length) reasons.push(`no failed target in ${from}`);
  }
  return { allowed, reasons, needed, qualified: qualified.length, readyAt };
}

// ---------------------------------------------------------------------------
// Freezes

export type Freeze = { id?: string; environment: string | null; startsAt: Date; endsAt: Date; reason: string };

/** Freezes covering `environment` at `now`. A freeze with no environment covers every one (and clusters with none). */
export function inFreeze<F extends Freeze>(now: Date, freezes: F[], environment: string | null): F[] {
  const t = now.getTime();
  return freezes.filter((f) => (f.environment === null || f.environment === environment) && f.startsAt.getTime() <= t && t < f.endsAt.getTime());
}

/** Freezes covering `environment` that start within `withinMs` after now (so plans can say so at plan time, not at 2am). */
export function upcomingFreezes<F extends Freeze>(now: Date, freezes: F[], environment: string | null, withinMs: number): F[] {
  const t = now.getTime();
  return freezes.filter((f) => (f.environment === null || f.environment === environment) && f.startsAt.getTime() > t && f.startsAt.getTime() <= t + withinMs);
}

export const describeFreeze = (f: Freeze) => `${f.environment ?? "every environment"} frozen until ${f.endsAt.toISOString()}${f.reason ? `: ${f.reason}` : ""}`;

// ---------------------------------------------------------------------------
// Fleet version policy

export type VersionPolicy = {
  /** Ranges a version must match one of; empty allows every version. */
  allowed: string[];
  /** Ranges no version may match. */
  blocked: string[];
  /** No cluster more than this many minor versions behind the newest approved version (a major behind always exceeds it). */
  maxMinorSkew: number | null;
  /** Environments the skew rule applies to; empty means all. */
  skewEnvironments: string[];
  /** End of life per version line: `1` (every 1.x) or `1.4` (every 1.4.x), with an ISO date. */
  eol: { line: string; date: string }[];
};

export type PolicyRule = "blocked" | "not_allowed" | "eol" | "skew";
export type PolicyViolation = { rule: PolicyRule; message: string };

/** Problems with a policy as written: unparseable ranges, bad EOL lines or dates. */
export function validatePolicy(p: VersionPolicy): string[] {
  const problems: string[] = [];
  for (const r of p.allowed) if (!parseRange(r)) problems.push(`allowed: "${r}" isn't a version range`);
  for (const r of p.blocked) if (!parseRange(r)) problems.push(`blocked: "${r}" isn't a version range`);
  if (p.maxMinorSkew !== null && (!Number.isInteger(p.maxMinorSkew) || p.maxMinorSkew < 0)) problems.push("max skew must be a whole number of minor versions");
  for (const e of p.eol) {
    if (!/^v?\d+(\.\d+)?$/.test(e.line)) problems.push(`EOL: "${e.line}" isn't a version line (use 1 or 1.4)`);
    if (Number.isNaN(Date.parse(e.date))) problems.push(`EOL: "${e.date}" isn't a date`);
  }
  return problems;
}

/** The EOL entry for a version: the most specific line it belongs to (`1.4` beats `1`). */
export function eolFor(version: string, eol: VersionPolicy["eol"]): { line: string; date: Date } | null {
  const v = parseSemVer(version);
  if (!v) return null;
  let best: { line: string; date: Date; parts: number } | null = null;
  for (const e of eol) {
    const parts = e.line.replace(/^v/, "").split(".").map(Number);
    if (parts[0] !== v.major || (parts.length > 1 && parts[1] !== v.minor)) continue;
    if (!best || parts.length > best.parts) best = { line: e.line, date: new Date(e.date), parts: parts.length };
  }
  return best && { line: best.line, date: best.date };
}

/** Is a version allowed at all (allowed ranges, blocked ranges)? EOL and skew are separate: they depend on time and the fleet. */
export function versionAllowed(policy: Pick<VersionPolicy, "allowed" | "blocked">, version: string): PolicyViolation | null {
  const blocked = policy.blocked.find((r) => satisfies(version, r));
  if (blocked) return { rule: "blocked", message: `${version} is blocked by policy (${blocked})` };
  if (policy.allowed.length && !policy.allowed.some((r) => satisfies(version, r))) {
    return { rule: "not_allowed", message: `${version} isn't in an allowed range (${policy.allowed.join(" or ")})` };
  }
  return null;
}

/** The newest catalog version the policy approves: allowed, not blocked, not past EOL, not a prerelease. */
export function newestApproved(policy: VersionPolicy, versions: string[], now: Date): string | null {
  let best: string | null = null;
  for (const v of versions) {
    const s = parseSemVer(v);
    if (!s || s.prerelease.length) continue;
    if (versionAllowed(policy, v)) continue;
    const eol = eolFor(v, policy.eol);
    if (eol && eol.date.getTime() <= now.getTime()) continue;
    if (!best || compareSemVer(s, parseSemVer(best)!) > 0) best = v;
  }
  return best;
}

/** Every rule a running version breaks, for one cluster in `environment`. */
export function versionViolations(policy: VersionPolicy, version: string, ctx: { environment: string | null; newestApproved: string | null; now: Date }): PolicyViolation[] {
  const out: PolicyViolation[] = [];
  const allowed = versionAllowed(policy, version);
  if (allowed) out.push(allowed);
  const eol = eolFor(version, policy.eol);
  if (eol && eol.date.getTime() <= ctx.now.getTime()) out.push({ rule: "eol", message: `${version}: the ${eol.line} line reached end of life on ${eol.date.toISOString().slice(0, 10)}` });
  const skewApplies = !policy.skewEnvironments.length || (ctx.environment !== null && policy.skewEnvironments.includes(ctx.environment));
  if (policy.maxMinorSkew !== null && ctx.newestApproved && skewApplies) {
    const v = parseSemVer(version);
    const n = parseSemVer(ctx.newestApproved);
    if (v && n && compareSemVer(v, n) < 0) {
      if (v.major < n.major) out.push({ rule: "skew", message: `${version} is a major version behind ${ctx.newestApproved}, the newest approved (max skew ${plural(policy.maxMinorSkew, "minor")})` });
      else if (n.minor - v.minor > policy.maxMinorSkew) {
        out.push({ rule: "skew", message: `${version} is ${plural(n.minor - v.minor, "minor version")} behind ${ctx.newestApproved}, the newest approved (max ${policy.maxMinorSkew})` });
      }
    }
  }
  return out;
}
