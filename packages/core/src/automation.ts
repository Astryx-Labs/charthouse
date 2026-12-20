/**
 * Rules the automation jobs apply (packages/domain/src/automation.ts). Pure:
 * the jobs gather facts, these decide. Automation never approves a rollout and
 * never works around a policy, approval or freeze: these rules only pick what
 * to try, and the normal rollout checks still say yes or no.
 */
import { satisfies } from "./range";
import { compareSemVer, parseSemVer } from "./semver";

const newer = (a: string, b: string) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return !!x && !!y && compareSemVer(x, y) > 0;
};

const ascending = (a: string, b: string) => {
  const x = parseSemVer(a);
  const y = parseSemVer(b);
  return x && y ? compareSemVer(x, y) : a.localeCompare(b);
};

/** The newest SemVer in a list, or null. */
export function newestVersion(versions: string[]): string | null {
  let best: string | null = null;
  for (const v of versions) if (parseSemVer(v) && (best === null || newer(v, best))) best = v;
  return best;
}

/**
 * Source sync: which versions of a chart in a Helm repo index to import.
 * Only versions newer than the newest already in the catalog, stable (no
 * prerelease) unless the range names one, not deprecated, inside `range` when
 * set, and at most `max` of them (the newest), oldest first so CRD revisions
 * are graded in order.
 */
export function versionsToSync(catalog: string[], index: { version: string; deprecated?: boolean }[], opts: { range?: string | null; max?: number } = {}): string[] {
  const newest = newestVersion(catalog);
  const have = new Set(catalog);
  const picked = index
    .filter((e) => !e.deprecated && !have.has(e.version))
    .map((e) => e.version)
    .filter((v) => {
      const s = parseSemVer(v);
      if (!s) return false;
      if (newest && !newer(v, newest)) return false;
      if (opts.range) return satisfies(v, opts.range);
      return s.prerelease.length === 0;
    });
  return [...new Set(picked)].sort(ascending).slice(-(opts.max ?? 5));
}

/**
 * Promotion: the version to propose for the next environment. The newest
 * version running healthily in the source environment that's newer than what
 * at least one cluster of the target environment runs; null when there's none.
 */
export function promotionCandidate(healthyInSource: string[], runningInTarget: string[]): string | null {
  const best = newestVersion(healthyInSource);
  if (!best) return null;
  return runningInTarget.some((v) => parseSemVer(v) && newer(best, v)) ? best : null;
}

export type AutoAdvanceFacts = {
  status: "planned" | "approved" | "running" | "paused" | "done" | "aborted";
  autoAdvance: boolean;
  autoStart: boolean;
  stoppedReason: string | null;
  /** Targets of the current wave that failed. */
  failedInWave: number;
};

/**
 * What auto-advance should try for one rollout: start it (only if a person set
 * autoStart), advance it, stop (with the reason, recorded once), or nothing.
 * Planned rollouts are never touched: they wait for people to approve.
 */
export function autoAdvanceAction(f: AutoAdvanceFacts): { act: "start" | "advance" | "none" } | { act: "stop"; reason: string } {
  if (!f.autoAdvance || f.stoppedReason) return { act: "none" };
  if (f.status === "approved") return f.autoStart ? { act: "start" } : { act: "none" };
  if (f.status !== "running") return { act: "none" };
  if (f.failedInWave > 0) return { act: "stop", reason: `${f.failedInWave} ${f.failedInWave === 1 ? "cluster" : "clusters"} failed in the current wave` };
  return { act: "advance" };
}

/**
 * advance() refuses with a reason. Some refusals only mean "not yet" (the wave
 * isn't through its gate, or is baking): try again next minute. "That was the
 * last wave" means there's nothing left. Anything else (a freeze, promotion
 * evidence, fleet policy, a status change) stops auto-advance until a person
 * turns it back on.
 */
export function classifyAdvanceRefusal(message: string): "wait" | "finished" | "stop" {
  if (/isn't through its gate|is baking/.test(message)) return "wait";
  if (/That was the last wave/.test(message)) return "finished";
  return "stop";
}

/** Is a job or sync due? Never run: yes. */
export function isDue(lastRunAt: Date | null, intervalMinutes: number, now: Date): boolean {
  return !lastRunAt || now.getTime() - lastRunAt.getTime() >= intervalMinutes * 60_000;
}
