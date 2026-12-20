/**
 * Rollout rules (Phase 4): how many approvals a plan needs, how a fleet slice
 * is cut into waves, and which clusters an upgrade would hurt. Pure; the
 * domain layer feeds it what the catalog and the spoke agents know.
 */
import type { Crd } from "./crd";
import { plural } from "./format";
import { OWNERSHIP_HOLD_REF } from "./ownership";

export type Severity = "safe" | "warning" | "breaking";

/** Breaking CRD changes need two approvers; everything else one. The drafter never counts. */
export function requiredApprovals(severity: Severity): number {
  return severity === "breaking" ? 2 : 1;
}

/** Direct drivers (helm, managed): no Git review behind them, so Charthouse's approvals are their only gate (AGENTS.md). */
export const isDirectDriver = (driver: string): boolean => driver === "helm" || driver === "managed";

/** What every plan with a direct-driver target says about its approvals. */
export const DIRECT_APPROVAL_NOTE = "Direct delivery needs at least one approval: helm and managed clusters have no Git review behind them, so Charthouse's approval is their only gate, whatever the environment asks for.";

/**
 * The approval floor for direct drivers: a plan with any helm or managed target needs at least one approval,
 * even where the environment pipeline asks for none (a dev stage with 0). `floored`: the floor raised it.
 */
export function directApprovalFloor(approvals: number, drivers: string[]): { approvals: number; floored: boolean; direct: boolean } {
  const direct = drivers.some(isDirectDriver);
  if (!direct || approvals >= 1) return { approvals, floored: false, direct };
  return { approvals: 1, floored: true, direct };
}

/**
 * Solo-owner approval: in an organization with exactly one member, who is its
 * owner, the drafter may approve their own plan, and that one approval stands
 * in for every approval the plan requires (there is nobody else to ask).
 * Direct drivers (helm, managed) have no Git review behind them, so Charthouse's
 * approvals are their only gate: they need a second person, unless the owner
 * explicitly turned on single-operator mode for the organization. Even then the
 * owner confirms each direct plan by re-entering their password and typing the
 * cluster names (`confirm`), and never through an API token. It stops applying
 * as soon as a second member joins.
 */
export function soloApproval(input: { members: number; actorRole: string | null; actorIsDrafter: boolean; drivers: string[]; singleOperator?: boolean }): { allowed: boolean; reason: string | null; confirm?: boolean } {
  if (!input.actorIsDrafter) return { allowed: false, reason: null };
  if (input.members !== 1) return { allowed: false, reason: "Someone else in the organization has to approve a plan you drafted" };
  if (input.actorRole !== "owner") return { allowed: false, reason: "Only the organization's owner can approve their own plan" };
  const direct = [...new Set(input.drivers.filter(isDirectDriver))];
  if (direct.length && !input.singleOperator) return { allowed: false, reason: `Plans with direct-driver clusters (${direct.join(", ")}) need a second approver: Charthouse's approval is their only gate. A one-person organization can turn on single-operator mode (Settings → Members)` };
  if (direct.length) return { allowed: true, reason: null, confirm: true };
  return { allowed: true, reason: null };
}

/**
 * What the owner types to confirm a single-operator approval of a direct plan: the direct clusters' names,
 * sorted, comma separated (one cluster: just its name).
 */
export const soloConfirmPhrase = (directClusters: string[]): string => [...new Set(directClusters)].sort((a, b) => a.localeCompare(b)).join(", ");

/** How the rollout event for a single-operator approval of a direct plan starts. */
export const SOLO_OPERATOR_EVENT = "Single-operator approval";

/** How the rollout event for a solo-owner approval starts (the event log is where it's recorded). */
export const SOLO_APPROVAL_EVENT = "Solo-owner approval";

/** Did a solo-owner approval complete this rollout's approvals? Judged from its "approved" events. */
export const soloApproved = (events: { kind: string | null; message: string }[]): boolean => events.some((e) => e.kind === "approved" && (e.message.startsWith(SOLO_APPROVAL_EVENT) || e.message.startsWith(SOLO_OPERATOR_EVENT)));

// ---------------------------------------------------------------------------
// Wave gate

/** A rollout target as the wave gate sees it. */
export type GateTarget = { status: string; driver: string; deliveryRef?: string | null };

/**
 * Is a target through its wave's gate? Healthy, or skipped by a person ("Skip held clusters in wave N"), or
 * held because Charthouse doesn't deliver its release (an ownership hold: nothing ever goes to it). Every
 * other hold blocks the gate on every driver: a held direct target was never delivered, so letting it
 * through would end the rollout "done" with clusters still on the old version.
 */
export function throughGate(t: GateTarget): boolean {
  return t.status === "healthy" || t.status === "skipped" || (t.status === "held" && t.deliveryRef === OWNERSHIP_HOLD_REF);
}

/** Held targets a person may skip: every hold except ownership holds (those never block). */
export const skippableHeld = <T extends GateTarget>(targets: T[]): T[] => targets.filter((t) => t.status === "held" && t.deliveryRef !== OWNERSHIP_HOLD_REF);

/** The wave gate's state: through, or what holds it (held clusters a person can skip, others still on their way). */
export function waveGate(targets: GateTarget[]): { through: boolean; held: number; waiting: number } {
  const held = skippableHeld(targets).length;
  const waiting = targets.filter((t) => !throughGate(t) && !(t.status === "held" && t.deliveryRef !== OWNERSHIP_HOLD_REF)).length;
  return { through: held === 0 && waiting === 0, held, waiting };
}

/** Why advance refuses a wave with held clusters (never "isn't through its gate": auto-advance must stop, not wait). */
export const heldGateMessage = (wave: number, held: number): string =>
  `Wave ${wave} has ${held} held ${held === 1 ? "cluster" : "clusters"}: re-deliver once ${held === 1 ? "it's" : "they're"} ready, or skip ${held === 1 ? "it" : "them"} explicitly (Skip held clusters in wave ${wave})`;

/** How a done rollout reads: plain done, or done with clusters a person skipped. */
export const doneOutcome = (skipped: number): "done" | "done_with_skipped" => (skipped > 0 ? "done_with_skipped" : "done");

/** Lower is earlier. Unknown environments go between staging and prod. */
const ENV_RANK: Record<string, number> = { dev: 0, development: 0, sandbox: 0, test: 1, qa: 1, int: 1, staging: 2, stage: 2, preprod: 3, uat: 3, prod: 5, production: 5 };
export const environmentRank = (env: string | null): number => (env === null ? 4 : (ENV_RANK[env.toLowerCase()] ?? 4));

export type WaveTarget = { clusterId: string; name: string; environment: string | null; region: string | null };
export type Wave = { n: number; name: string; clusterIds: string[]; gate: string };

/**
 * Canary first (one cluster from the least critical environment), then one
 * wave per environment from least to most critical. A prod environment with
 * more than `maxWave` clusters is split by region so one bad region can't
 * take everything at once.
 */
/**
 * How a rollout is cut into waves:
 * - environments: canary, then one wave per environment, least critical first (default)
 * - canary: one canary cluster, then everything else together
 * - single: every cluster in one wave (no staging between environments)
 * - each: one cluster per wave, least critical first
 */
export type WaveStrategy = "environments" | "canary" | "single" | "each";
export const WAVE_STRATEGIES: WaveStrategy[] = ["environments", "canary", "single", "each"];

export function planWaves(targets: WaveTarget[], opts: { maxWave?: number; strategy?: WaveStrategy } = {}): Wave[] {
  const maxWave = opts.maxWave ?? 25;
  if (!targets.length) return [];
  const sorted = [...targets].sort((a, b) => environmentRank(a.environment) - environmentRank(b.environment) || a.name.localeCompare(b.name));
  const strategy = opts.strategy ?? "environments";
  const last = (waves: Wave[]) => {
    waves[waves.length - 1]!.gate = "every cluster healthy: rollout done";
    return waves;
  };
  if (strategy === "single") return last([{ n: 1, name: `All ${plural(sorted.length, "cluster")}`, clusterIds: sorted.map((t) => t.clusterId), gate: "" }]);
  if (strategy === "each") return last(sorted.map((t, i) => ({ n: i + 1, name: t.environment ? `${t.name} (${t.environment})` : t.name, clusterIds: [t.clusterId], gate: "healthy, then promote" })));
  const canary = sorted[0]!;
  if (strategy === "canary") {
    const waves: Wave[] = [{ n: 1, name: `Canary: ${canary.name}`, clusterIds: [canary.clusterId], gate: "healthy on the canary, then promote" }];
    if (sorted.length > 1) waves.push({ n: 2, name: `The other ${sorted.length - 1}`, clusterIds: sorted.slice(1).map((t) => t.clusterId), gate: "" });
    return last(waves);
  }
  const waves: Wave[] = [{ n: 1, name: `Canary: ${canary.name}`, clusterIds: [canary.clusterId], gate: "healthy on the canary, then promote" }];

  const byEnv = new Map<string, WaveTarget[]>();
  for (const t of sorted.slice(1)) {
    const key = t.environment ?? "(no environment)";
    byEnv.set(key, [...(byEnv.get(key) ?? []), t]);
  }
  for (const [env, group] of byEnv) {
    const chunks: { label: string; items: WaveTarget[] }[] = [];
    if (group.length > maxWave) {
      const byRegion = new Map<string, WaveTarget[]>();
      for (const t of group) byRegion.set(t.region ?? "no region", [...(byRegion.get(t.region ?? "no region") ?? []), t]);
      for (const [region, items] of [...byRegion].sort(([a], [b]) => a.localeCompare(b))) {
        for (let i = 0; i < items.length; i += maxWave) chunks.push({ label: `${env} · ${region}`, items: items.slice(i, i + maxWave) });
      }
    } else chunks.push({ label: env, items: group });
    for (const c of chunks) {
      waves.push({ n: waves.length + 1, name: c.label, clusterIds: c.items.map((t) => t.clusterId), gate: "every cluster healthy, then promote" });
    }
  }
  waves[waves.length - 1]!.gate = "every cluster healthy: rollout done";
  return waves;
}

/**
 * Versions a cluster still stores in etcd (CRD status.storedVersions) that
 * the new CRD no longer serves. Applying it would strand those objects, so
 * the cluster needs a storage-version migration first.
 */
export function strandedVersions(storedVersions: string[], next: Crd): string[] {
  const served = new Set(next.versions.filter((v) => v.served).map((v) => v.name));
  return storedVersions.filter((v) => !served.has(v));
}

// ---------------------------------------------------------------------------
// First install

/** Where the chart isn't running yet: install it as this release (the namespace must already exist). */
export type InstallInput = { namespace: string; releaseName: string };

/** The plan path label for new installs (PlanPath.from). */
export const INSTALL_FROM = "new install";

const DNS1123_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * Why an install target's namespace or release name isn't valid, or null.
 * Namespace: a DNS-1123 label (at most 63). Release: Helm's rules, at most 53
 * characters; dots are refused too, as the agent's command validation does.
 */
export function installProblem(i: InstallInput): string | null {
  if (!i.namespace || i.namespace.length > 63 || !DNS1123_LABEL.test(i.namespace)) return `namespace "${i.namespace}" isn't a Kubernetes name (lowercase letters, digits and dashes, at most 63)`;
  if (!i.releaseName || i.releaseName.length > 53 || !DNS1123_LABEL.test(i.releaseName)) return `release name "${i.releaseName}" isn't a Helm release name (lowercase letters, digits and dashes, at most 53)`;
  return null;
}

/**
 * An install target collides with a release the agent already reports at the
 * same namespace/name, from a different chart: Helm would upgrade that release
 * into this chart. Returns the reason to hold the cluster, or null.
 */
export function installCollision(install: InstallInput, chart: string, observed: { namespace: string; name: string; chart: string }[]): string | null {
  const hit = observed.find((r) => r.namespace === install.namespace && r.name === install.releaseName && r.chart !== chart);
  return hit ? `${install.namespace}/${install.releaseName} is already a release of ${hit.chart}; installing ${chart} there would replace it. Pick another release name or namespace` : null;
}

/** The plan note every install gets: Charthouse doesn't create namespaces. */
export function installNote(install: InstallInput): string {
  return `New installs go to namespace ${install.namespace} as release ${install.releaseName}. Charthouse doesn't create namespaces (they're platform-owned): ${install.namespace} must already exist on each install target, or the install fails. A revert never removes a release, so install targets aren't revertable: take one off with a remove rollout (Remove from clusters…).`;
}
