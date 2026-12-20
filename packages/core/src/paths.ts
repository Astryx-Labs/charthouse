/**
 * Safe upgrade paths through the catalog.
 *
 * Kubernetes refuses a CRD update that stops serving a version still listed
 * in `status.storedVersions`, and objects stored in that version would be
 * stranded anyway. So a cluster that still stores `v1alpha1` can't jump to a
 * chart version that only serves `v1`. Instead of refusing, treat the catalog
 * as a graph and search for the shortest sequence of versions where every hop
 * keeps the cluster's stored versions served, inserting a storage-version
 * migration (rewrite objects in the hop's storage version, then prune
 * `storedVersions`) where one is needed:
 *
 *   33.0.0 → 38.2.0 → migrate storage → 43.0.0
 *
 * Cost, compared in order: breaking hops, hops, migrations; ties go to the
 * later intermediate version (fewer changes left on the last hop). Pure and
 * deterministic: every step says which rule and which facts put it there.
 */
import type { CrdChangeSeverity } from "./crd";
import { compareSemVer, parseSemVer } from "./semver";

/** What a chart version (or a live cluster) serves and stores, per CRD. */
export type PathCrd = { name: string; served: string[]; storage: string | null };
export type PathVersion = { version: string; crds: PathCrd[] };

export type UpgradePathInput = {
  /** Catalog versions, any order. Non-SemVer versions are ignored. */
  versions: PathVersion[];
  from: string;
  /** What the cluster serves now. Defaults to `from`'s catalog entry; pass the live CRDs when it isn't in the catalog. */
  fromCrds?: PathCrd[];
  /** Live `status.storedVersions` per CRD name. */
  storedVersions: Record<string, string[]>;
  to: string;
  /** Severity of the CRD changes of one hop. Defaults to a served/storage-only estimate. */
  severity?: (from: string, to: string) => CrdChangeSeverity;
};

export type MigrationTarget = { crd: string; from: string[]; to: string };

export type UpgradePathStep =
  | { kind: "upgrade"; from: string; to: string; severity: CrdChangeSeverity; reason: string }
  | { kind: "migrate"; version: string; crds: MigrationTarget[]; reason: string };

export type UpgradePath = {
  ok: boolean;
  steps: UpgradePathStep[];
  hops: number;
  breakingHops: number;
  migrations: number;
  /** When there's no safe path: the CRD and stored version that block it. */
  blocking: { crd: string; version: string; reason: string } | null;
  /** One line: "33.0.0 → 38.2.0 → migrate storage → 43.0.0", or why there's no path. */
  summary: string;
};

type Stored = Map<string, string[]>;
type Cost = [breaking: number, hops: number, migrations: number, tie: number];
type State = { node: number; stored: Stored; cost: Cost; key: string; prev: State | null; step: UpgradePathStep | null };

const less = (a: Cost, b: Cost) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
};
const keyOf = (node: number, stored: Stored) =>
  `${node}|${[...stored.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([n, v]) => `${n}=${v.join(",")}`)
    .join(";")}`;
const both = (vs: string[]) => (vs.length === 2 ? `both ${vs[0]} and ${vs[1]}` : vs.length > 2 ? `all of ${vs.join(", ")}` : vs.join(""));

/** Served/storage-only estimate: a served version dropped is breaking, a storage move a warning. */
function estimateSeverity(a: PathCrd[], b: PathCrd[]): CrdChangeSeverity {
  const next = new Map(b.map((c) => [c.name, c]));
  let out: CrdChangeSeverity = "safe";
  for (const c of a) {
    const n = next.get(c.name);
    if (!n) continue;
    if (c.served.some((v) => !n.served.includes(v))) return "breaking";
    if (c.storage !== n.storage) out = "warning";
  }
  return out;
}

export function findUpgradePath(input: UpgradePathInput): UpgradePath {
  const fail = (summary: string, blocking: UpgradePath["blocking"] = null): UpgradePath => ({ ok: false, steps: [], hops: 0, breakingHops: 0, migrations: 0, blocking, summary });
  const fromSv = parseSemVer(input.from);
  const toSv = parseSemVer(input.to);
  if (!toSv) return fail(`${input.to} isn't SemVer, so it can't be placed on an upgrade path`);
  const target = input.versions.find((v) => v.version === input.to);
  if (!target) return fail(`${input.to} isn't in the catalog`);
  if (input.from === input.to) return { ok: true, steps: [], hops: 0, breakingHops: 0, migrations: 0, blocking: null, summary: `already on ${input.to}` };
  if (!fromSv) return fail(`${input.from} isn't SemVer, so it can't be placed on an upgrade path`);
  if (compareSemVer(fromSv, toSv) > 0) return fail(`${input.from} is newer than ${input.to}; upgrade paths don't downgrade`);
  const fromCrds = input.fromCrds ?? input.versions.find((v) => v.version === input.from)?.crds;
  if (!fromCrds) return fail(`${input.from} isn't in the catalog and no live CRDs were given`);

  // Nodes: the start, every catalog version strictly between, the target.
  const between = input.versions
    .map((v) => ({ v, sv: parseSemVer(v.version) }))
    .filter((x): x is { v: PathVersion; sv: NonNullable<typeof x.sv> } => !!x.sv && compareSemVer(x.sv, fromSv) > 0 && compareSemVer(x.sv, toSv) < 0)
    .sort((a, b) => compareSemVer(a.sv, b.sv))
    .map((x) => x.v);
  const nodes: PathVersion[] = [{ version: input.from, crds: fromCrds }, ...between, target];
  const last = nodes.length - 1;
  const crdsOf = nodes.map((n) => new Map(n.crds.map((c) => [c.name, c])));
  const targetCrds = crdsOf[last]!;

  const sevCache = new Map<string, CrdChangeSeverity>();
  const severity = (i: number, j: number): CrdChangeSeverity => {
    const k = `${i}>${j}`;
    let s = sevCache.get(k);
    if (!s) {
      s = input.severity && (i > 0 || !input.fromCrds) ? input.severity(nodes[i]!.version, nodes[j]!.version) : estimateSeverity(nodes[i]!.crds, nodes[j]!.crds);
      sevCache.set(k, s);
    }
    return s;
  };

  /** Stored versions node j stops serving, or null when the hop is safe. */
  const blockerFor = (stored: Stored, j: number): { crd: string; version: string } | null => {
    for (const [name, crd] of crdsOf[j]!) {
      const bad = (stored.get(name) ?? []).find((v) => !crd.served.includes(v));
      if (bad) return { crd: name, version: bad };
    }
    return null;
  };

  /** CRDs at node i whose stored versions include one the target doesn't serve, and that a migration here would fix. */
  const migrationAt = (stored: Stored, i: number): MigrationTarget[] => {
    const out: MigrationTarget[] = [];
    for (const [name, crd] of crdsOf[i]!) {
      const s = stored.get(name) ?? [];
      const t = targetCrds.get(name);
      if (!crd.storage || !t || !t.served.includes(crd.storage)) continue;
      if (s.some((v) => v !== crd.storage && !t.served.includes(v))) out.push({ crd: name, from: s, to: crd.storage });
    }
    return out;
  };

  const startStored: Stored = new Map(Object.entries(input.storedVersions).map(([n, v]) => [n, [...new Set(v)].sort()]));
  const start: State = { node: 0, stored: startStored, cost: [0, 0, 0, 0], key: keyOf(0, startStored), prev: null, step: null };
  const best = new Map<string, State>([[start.key, start]]);
  const open: State[] = [start];
  const done = new Set<string>();
  let reached: State | null = null;

  const relax = (s: State) => {
    const seen = best.get(s.key);
    if (seen && !less(s.cost, seen.cost)) return;
    best.set(s.key, s);
    open.push(s);
  };

  while (open.length) {
    let bi = 0;
    for (let i = 1; i < open.length; i++) if (less(open[i]!.cost, open[bi]!.cost)) bi = i;
    const cur = open.splice(bi, 1)[0]!;
    if (done.has(cur.key) || best.get(cur.key) !== cur) continue;
    done.add(cur.key);
    if (cur.node === last) {
      reached = cur;
      break;
    }

    // Migrate here (never twice in a row: a second one changes nothing).
    if (cur.step?.kind !== "migrate") {
      const crds = migrationAt(cur.stored, cur.node);
      if (crds.length) {
        const stored = new Map(cur.stored);
        for (const m of crds) stored.set(m.crd, [m.to]);
        const [b, h, m, t] = cur.cost;
        const step: UpgradePathStep = { kind: "migrate", version: nodes[cur.node]!.version, crds, reason: "" };
        relax({ node: cur.node, stored, cost: [b, h, m + 1, t], key: keyOf(cur.node, stored) + "|m", prev: cur, step });
      }
    }

    // Hop forward to any later node that keeps every stored version served.
    for (let j = cur.node + 1; j <= last; j++) {
      if (blockerFor(cur.stored, j)) continue;
      const stored = new Map(cur.stored);
      for (const [name, crd] of crdsOf[j]!) {
        if (!crd.storage) continue;
        const s = stored.get(name) ?? [];
        if (!s.includes(crd.storage)) stored.set(name, [...s, crd.storage].sort());
      }
      const sev = severity(cur.node, j);
      const [b, h, m, t] = cur.cost;
      const step: UpgradePathStep = { kind: "upgrade", from: nodes[cur.node]!.version, to: nodes[j]!.version, severity: sev, reason: "" };
      relax({ node: j, stored, cost: [b + (sev === "breaking" ? 1 : 0), h + 1, m, j === last ? t : t - j], key: keyOf(j, stored), prev: cur, step });
    }
  }

  if (!reached) {
    // Explain from the furthest state we could reach, after any migration it allows.
    let far = start;
    for (const s of best.values()) if (s.node > far.node || (s.node === far.node && less(s.cost, far.cost))) far = s;
    const stored = new Map(far.stored);
    for (const m of migrationAt(stored, far.node)) stored.set(m.crd, [m.to]);
    const block = blockerFor(stored, last) ?? blockerFor(far.stored, last);
    if (!block) return fail(`no safe path from ${input.from} to ${input.to}`);
    const t = targetCrds.get(block.crd)!;
    const reason = `${block.crd} still stores ${block.version}, which ${input.to} stops serving, and no catalog version from ${input.from} to ${input.to} serves ${block.version} while storing ${t.storage ?? "a version"} ${input.to} serves, so its objects can't be migrated first`;
    return fail(`no safe path: ${reason}`, { ...block, reason });
  }

  // Walk back, then explain each step with the facts that put it there.
  const states: State[] = [];
  for (let s: State | null = reached; s?.step; s = s.prev) states.unshift(s);
  const steps: UpgradePathStep[] = [];
  states.forEach((s, i) => {
    const step = s.step!;
    const next = states[i + 1]?.step;
    if (step.kind === "migrate") {
      const parts = step.crds.map((m) => {
        const dropped = m.from.filter((v) => v !== m.to);
        return `rewrite ${m.crd} objects as ${m.to} and drop ${dropped.join(", ")} from status.storedVersions (${input.to} stops serving ${dropped.filter((v) => !targetCrds.get(m.crd)?.served.includes(v)).join(", ")})`;
      });
      steps.push({ ...step, reason: `${parts.join("; ")}. Can't be undone: older chart versions may not read the rewritten objects.` });
      return;
    }
    let reason: string;
    if (next?.kind === "migrate") {
      const j = s.node;
      reason = next.crds
        .map((m) => {
          const vs = [...new Set([...m.from, m.to])].sort();
          const lastToServe = !nodes.slice(j + 1, last).some((n) => {
            const c = n.crds.find((x) => x.name === m.crd);
            return c && vs.every((v) => c.served.includes(v));
          });
          return `${step.to} ${lastToServe ? "is the last version that serves" : "serves"} ${both(vs)} for ${m.crd}`;
        })
        .join("; ");
    } else {
      const kept = [...s.prev!.stored.entries()].filter(([name]) => crdsOf[s.node]!.has(name)).flatMap(([name, vs]) => vs.map((v) => `${name} ${v}`));
      reason = kept.length ? `${step.to} still serves every stored version (${kept.join(", ")})` : `no stored CRD versions to keep served`;
    }
    steps.push({ ...step, reason });
  });

  const ups = steps.filter((s) => s.kind === "upgrade");
  const summary = [input.from, ...steps.map((s) => (s.kind === "upgrade" ? s.to : "migrate storage"))].join(" → ");
  return {
    ok: true,
    steps,
    hops: ups.length,
    breakingHops: ups.filter((s) => s.severity === "breaking").length,
    migrations: steps.length - ups.length,
    blocking: null,
    summary,
  };
}

/**
 * The migration a single-hop rollout needs first: the cluster still stores a
 * version the target stops serving, but its live CRD already uses a storage
 * version the target serves. Rewriting the objects in that storage version and
 * trimming status.storedVersions to it makes the hop safe. This is the
 * `from → migrate storage → to` path findUpgradePath picks when it exists; the
 * migration runs after the CRD apply that made that version the storage
 * version (an earlier upgrade) and before the apply that stops serving the
 * old one (this upgrade's).
 *
 * `blocking` names the first CRD that can't be fixed this way (its live
 * storage version isn't served by the target): that cluster needs an
 * intermediate version first (findUpgradePath says which).
 */
export function migrationsBeforeUpgrade(input: { live: PathCrd[]; storedVersions: Record<string, string[]>; target: PathCrd[] }):
  | { ok: true; migrations: MigrationTarget[] }
  | { ok: false; migrations: MigrationTarget[]; blocking: { crd: string; version: string; reason: string } } {
  const live = new Map(input.live.map((c) => [c.name, c]));
  const migrations: MigrationTarget[] = [];
  for (const t of [...input.target].sort((a, b) => a.name.localeCompare(b.name))) {
    const stored = [...new Set(input.storedVersions[t.name] ?? [])].sort();
    const stranded = stored.filter((v) => !t.served.includes(v));
    if (!stranded.length) continue;
    const l = live.get(t.name);
    const storage = l?.storage ?? null;
    if (!l || !storage || !t.served.includes(storage) || !l.served.includes(storage)) {
      const reason = storage
        ? `${t.name} still stores ${stranded.join(", ")} and its storage version ${storage} isn't served by the target either, so its objects can't be migrated first: upgrade through a version that stores one the target serves`
        : `${t.name} still stores ${stranded.join(", ")} and the cluster reports no storage version for it`;
      return { ok: false, migrations, blocking: { crd: t.name, version: stranded[0]!, reason } };
    }
    migrations.push({ crd: t.name, from: stored, to: storage });
  }
  return { ok: true, migrations };
}
