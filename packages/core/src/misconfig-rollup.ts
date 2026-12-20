/**
 * The Misconfigurations page: misconfig findings (misconfig.ts) of every release, grouped by rule so one fix
 * clears many rows. Pure.
 *
 * Two views of the same rules:
 *   defaults   each release's chart version rendered with its default values (the version's security scan)
 *   deployed   the release rendered with your values (the values layers Charthouse delivers to that cluster),
 *              when it has been rendered that way; then a rule is "your values" for a release when the
 *              chart's defaults pass it and your values break it, "chart" when the defaults fail it too.
 */
import { MISCONFIG_SEVERITY, type MisconfigRule, type MisconfigSeverity } from "./misconfig";

export const MISCONFIG_RULES: Record<MisconfigRule, { title: string; why: string }> = {
  privileged: { title: "Privileged container", why: "A privileged container has every capability and the host's devices: a compromise is a compromise of the node." },
  "run-as-root": { title: "Runs as root", why: "Without runAsNonRoot (or with runAsUser 0) the container can run as UID 0; if it's compromised, the attacker starts as root inside it." },
  "host-network": { title: "Uses the host network", why: "The pod shares the node's network namespace: it sees every interface on the node and can bind its ports." },
  "host-path": { title: "Mounts a host path", why: "A hostPath volume exposes the node's filesystem to the pod, a common way out of a container." },
  "privilege-escalation": { title: "Privilege escalation allowed", why: "allowPrivilegeEscalation isn't false, so a process can gain more privileges than its parent (setuid binaries)." },
  "no-memory-limit": { title: "No memory limit", why: "Without resources.limits.memory one container can use the node's memory and get its neighbours evicted." },
  "host-port": { title: "Binds a host port", why: "A hostPort ties the pod to one port on the node: it limits scheduling and bypasses Services and network policies." },
};

export const misconfigRuleTitle = (rule: string): string => MISCONFIG_RULES[rule as MisconfigRule]?.title ?? rule;

export type MisconfigView = "defaults" | "deployed";
export type FixLocation = "chart" | "values";

export type RolledFinding = {
  rule: string;
  severity: MisconfigSeverity;
  message: string;
  object: { apiVersion: string; kind: string; name: string; namespace: string | null };
  container: string | null;
  fix: string;
};

export type RollupRelease = { clusterId: string; cluster: string; managedBy: "helm" | "flux" | "argocd"; namespace: string; name: string; chart: string; version: string };

export type RollupInput = {
  release: RollupRelease;
  /** The version's misconfigurations with default values; null when the version isn't checked (not imported or not scanned). */
  defaults: readonly RolledFinding[] | null;
  /** Rendered with your values; null when the release hasn't been rendered that way. */
  deployed: readonly RolledFinding[] | null;
};

export type RuleOccurrence = RolledFinding & { release: RollupRelease; fixIn: FixLocation | null };

export type RuleRow = {
  rule: string;
  title: string;
  severity: MisconfigSeverity;
  /** Distinct releases failing it. */
  releases: number;
  /** Distinct objects (per release) failing it. */
  objects: number;
  /** Where the fix lives across those releases: both when they differ; null when it can't be told for one of them. */
  fixIn: FixLocation | "both" | null;
  occurrences: RuleOccurrence[];
};

const RANK: Record<MisconfigSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const MAX_OCCURRENCES = 200;
const relKey = (r: RollupRelease) => `${r.clusterId}/${r.managedBy}:${r.namespace}/${r.name}`;

export function rollupMisconfigurations(inputs: readonly RollupInput[], view: MisconfigView): { rules: RuleRow[]; checked: number; failing: number } {
  type Acc = { row: RuleRow; releases: Set<string>; objects: Set<string>; fixes: Set<FixLocation | null> };
  const by = new Map<string, Acc>();
  let checked = 0;
  const failing = new Set<string>();
  for (const input of inputs) {
    const findings = view === "defaults" ? input.defaults : input.deployed;
    if (!findings) continue;
    checked++;
    const inDefaults = input.defaults ? new Set(input.defaults.map((f) => f.rule)) : null;
    for (const f of findings) {
      const fixIn: FixLocation | null = view === "defaults" ? "chart" : inDefaults ? (inDefaults.has(f.rule) ? "chart" : "values") : null;
      let acc = by.get(f.rule);
      if (!acc) {
        const severity = MISCONFIG_SEVERITY[f.rule as MisconfigRule] ?? f.severity;
        by.set(f.rule, (acc = { row: { rule: f.rule, title: misconfigRuleTitle(f.rule), severity, releases: 0, objects: 0, fixIn: null, occurrences: [] }, releases: new Set(), objects: new Set(), fixes: new Set() }));
      }
      const k = relKey(input.release);
      acc.releases.add(k);
      acc.objects.add(`${k}\u0000${f.object.kind}/${f.object.namespace ?? ""}/${f.object.name}`);
      acc.fixes.add(fixIn);
      failing.add(k);
      if (acc.row.occurrences.length < MAX_OCCURRENCES) acc.row.occurrences.push({ ...f, release: input.release, fixIn });
    }
  }
  const rules = [...by.values()].map(({ row, releases, objects, fixes }) => {
    // Told only when every release's location is known: all chart, all values, or both.
    const fixIn: RuleRow["fixIn"] = fixes.has(null) ? null : fixes.size === 2 ? "both" : ([...fixes][0] ?? null);
    return { ...row, releases: releases.size, objects: objects.size, fixIn };
  });
  rules.sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.releases - a.releases || b.objects - a.objects || a.rule.localeCompare(b.rule));
  return { rules, checked, failing: failing.size };
}

export type MisconfigTotals = { failingRules: number; criticalOrHigh: number; fixableInValues: number; releasesFailing: number };

export function misconfigTotals(r: { rules: readonly RuleRow[]; failing: number }): MisconfigTotals {
  return {
    failingRules: r.rules.length,
    criticalOrHigh: r.rules.filter((x) => x.severity === "critical" || x.severity === "high").length,
    fixableInValues: r.rules.filter((x) => x.fixIn === "values").length,
    releasesFailing: r.failing,
  };
}
