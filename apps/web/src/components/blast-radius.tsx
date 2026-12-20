/**
 * Blast radius of a chart upgrade ("Where it runs" on the chart page): stat
 * tiles, a graph (versions now → releases by environment → target → CRDs that
 * change) and an equivalent table, plus what can't be rolled back. Server
 * rendered; the graph is inline SVG drawn with theme tokens so it follows the
 * light and dark schemes.
 */
import type { BlastRadius, Driver, HealthState } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import Link from "next/link";
import type { ReactNode } from "react";

import { DRIVER_LABEL } from "./fleet";
import { Badge, SeverityBadge, Table, inputClass } from "./ui";

type Cluster = BlastRadius["environments"][number]["clusters"][number];
type Crd = BlastRadius["crds"][number];

const HEALTH_DOT: Record<HealthState, string> = { healthy: "fill-safe", progressing: "fill-warn", degraded: "fill-break", unknown: "fill-muted" };
const HEALTH_BG: Record<HealthState, string> = { healthy: "bg-safe", progressing: "bg-warn", degraded: "bg-break", unknown: "bg-muted" };
const SEVERITY_TEXT = { safe: "fill-safe", warning: "fill-warn", breaking: "fill-break" } as const;
const MOVE_LABEL = { moves: "moves", already: "on target", newer: "newer, stays" } as const;
const fmt = (n: number) => n.toLocaleString("en-US");
const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function Tile({ label, value, sub, tone }: { label: string; value: ReactNode; sub: ReactNode; tone?: "warn" }) {
  return (
    <div className={`rounded-lg border px-3.5 py-3 ${tone === "warn" ? "border-warn/40 bg-warn/5" : "border-line bg-panel-2"}`}>
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone === "warn" ? "text-warn" : ""}`}>{value}</div>
      <div className="text-xs text-muted">{sub}</div>
    </div>
  );
}

function StatTiles({ b }: { b: BlastRadius }) {
  const t = b.totals;
  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
      <Tile label="Releases" value={fmt(t.releases)} sub={`on ${plural(t.clusters, "cluster")} · ${fmt(t.moving)} move`} />
      <Tile label="Environments" value={fmt(t.environments.length)} sub={t.environments.join(" · ") || "none set"} />
      <Tile
        label="CRDs changed"
        value={
          <>
            {fmt(t.crdsChanged)} <span className="text-sm font-normal text-muted">of {fmt(t.crdsTotal)}</span>
          </>
        }
        sub={[t.worst ? (t.worst === "safe" ? "all safe" : `worst: ${t.worst}`) : "no CRD changes", t.crdsRemoved ? `${fmt(t.crdsRemoved)} dropped` : ""].filter(Boolean).join(" · ")}
      />
      <Tile
        label="Custom objects"
        value={t.customObjects === null ? "—" : fmt(t.customObjects)}
        sub={t.customObjects === null ? "not counted by agents" : `${fmt(t.affectedObjects ?? 0)} in CRDs that change`}
      />
      <Tile label="Can't roll back" value={fmt(t.cantRollBack)} sub={t.cantRollBack ? plural(t.cantRollBack, "cluster") + " one-way" : "every move reversible"} tone={t.cantRollBack ? "warn" : undefined} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Graph

const W = 1200;
const COL = { versions: { x: 0, w: 170 }, envs: { x: 230, w: 470 }, target: { x: 760, w: 150 }, crds: { x: 960, w: 240 } };
const TOP = 30;
const CHIP = { w: 146, h: 30, gap: 8, perRow: 3 };
const GROUP_PAD = 12;
const GROUP_HEAD = 26;

function curve(x1: number, y1: number, x2: number, y2: number) {
  const mx = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
}

function BlastGraph({ b, oneWay }: { b: BlastRadius; oneWay: Set<string> }) {
  const target = b.target!;
  // Environment groups stacked down the middle column.
  let y = TOP;
  const groups = b.environments.map((e) => {
    const rows = Math.max(1, Math.ceil(e.clusters.length / CHIP.perRow));
    const h = GROUP_HEAD + rows * (CHIP.h + 6) + GROUP_PAD - 6;
    const g = { e, y, h, chips: e.clusters.map((c, i) => ({ c, x: COL.envs.x + GROUP_PAD + (i % CHIP.perRow) * (CHIP.w + CHIP.gap), y: y + GROUP_HEAD + Math.floor(i / CHIP.perRow) * (CHIP.h + 6) })) };
    y += h + 12;
    return g;
  });
  const envBottom = y;
  const vGap = 14;
  const vH = 42;
  const versions = b.versionsNow.map((v, i) => ({ v, y: TOP + i * (vH + vGap) }));
  const crdH = 46;
  const crds = b.crds.map((c, i) => ({ c, y: TOP + i * (crdH + 10) }));
  const crdBottom = TOP + crds.length * (crdH + 10);
  const notes = [b.unchangedCrds ? `${plural(b.unchangedCrds, "other CRD")} unchanged` : b.crds.length ? "" : "No CRD changes", ...b.cantRollBack.map((x) => `⚠ ${clip(x.message, 44)}`)].filter(Boolean);
  const height = Math.max(envBottom, TOP + versions.length * (vH + vGap), crdBottom + 16 + notes.length * 18, 170) + 8;
  const middle = (envBottom + TOP) / 2 - 6;
  const tY = Math.max(TOP, Math.min(middle - 26, height - 60));
  const tMid = tY + 26;

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${height}`} width="100%" style={{ minWidth: 900 }} role="img" aria-labelledby="blast-graph-title" className="font-sans">
        <title id="blast-graph-title">{`Graph: ${b.chart.name} versions now, releases by environment, the target ${target.version}, and the CRDs that change. The table view lists the same.`}</title>
        <defs>
          <marker id="blast-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0 8 4 0 8z" className="fill-brand" />
          </marker>
        </defs>
        {[
          ["VERSION NOW", COL.versions.x],
          ["RELEASES BY ENVIRONMENT", COL.envs.x],
          ["TARGET", COL.target.x],
          ["CRDS THAT CHANGE", COL.crds.x],
        ].map(([label, x]) => (
          <text key={label} x={x} y={14} className="fill-muted" fontSize={11} letterSpacing=".05em">
            {label}
          </text>
        ))}

        {/* edges: versions → environment groups holding releases on that version */}
        {versions.flatMap(({ v, y: vy }) =>
          groups
            .filter((g) => g.e.clusters.some((c) => c.version === v.version))
            .map((g) => <path key={`${v.version}-${g.e.name}`} d={curve(COL.versions.x + COL.versions.w, vy + vH / 2, COL.envs.x, g.y + g.h / 2)} className="stroke-line-strong" strokeWidth={1.5} fill="none" />),
        )}
        {/* edges: groups with moving releases → target */}
        {groups
          .filter((g) => g.e.clusters.some((c) => c.move === "moves"))
          .map((g) => (
            <path key={`t-${g.e.name}`} d={curve(COL.envs.x + COL.envs.w, g.y + g.h / 2, COL.target.x, tMid)} className="stroke-brand" strokeWidth={1.5} fill="none" markerEnd="url(#blast-arrow)" />
          ))}
        {/* edges: target → CRDs */}
        {crds.map(({ c, y: cy }) => (
          <path key={`c-${c.name}`} d={curve(COL.target.x + COL.target.w, tMid, COL.crds.x, cy + crdH / 2)} className="stroke-line-strong" strokeWidth={1.5} fill="none" />
        ))}

        {/* versions now */}
        {versions.map(({ v, y: vy }) => {
          const node = (
            <g opacity={v.move === "moves" ? 1 : 0.7}>
              <rect x={COL.versions.x} y={vy} width={COL.versions.w} height={vH} rx={8} className="fill-panel-2 stroke-line-strong" />
              <text x={COL.versions.x + 14} y={vy + 26} className="fill-fg font-mono" fontSize={13}>
                {clip(v.version, 14)}
              </text>
              <text x={COL.versions.x + COL.versions.w - 12} y={vy + 26} className="fill-muted" fontSize={11} textAnchor="end">
                {v.move === "already" ? `${v.releases} already` : v.move === "newer" ? `${v.releases} newer` : plural(v.releases, "release")}
              </text>
              <title>{`${v.version}: ${plural(v.releases, "release")}, ${MOVE_LABEL[v.move]}${v.inCatalog ? "" : " (not in the catalog)"}`}</title>
            </g>
          );
          return v.chartVersionId ? (
            <a key={v.version} href={`/charts/${b.chart.id}/versions/${v.chartVersionId}`}>
              {node}
            </a>
          ) : (
            <g key={v.version}>{node}</g>
          );
        })}

        {/* environment groups and their clusters */}
        {groups.map((g) => (
          <g key={g.e.name ?? "(none)"}>
            <rect x={COL.envs.x} y={g.y} width={COL.envs.w} height={g.h} rx={10} className="fill-panel-2 stroke-line" />
            <text x={COL.envs.x + GROUP_PAD} y={g.y + 17} className="fill-muted" fontSize={11}>
              {`${g.e.name ?? "no environment"} · ${plural(new Set(g.e.clusters.map((c) => c.clusterId)).size, "cluster")}`}
            </text>
            {g.chips.map(({ c, x, y: cy }) => {
              const direct = c.direct;
              const stroke = c.health === "degraded" ? "stroke-break" : direct ? "stroke-brass" : "stroke-line-strong";
              return (
                <a key={`${c.clusterId}/${c.managedBy}/${c.namespace}/${c.name}`} href={`/fleet/${c.clusterId}?release=${encodeURIComponent(`${c.managedBy}:${c.namespace}/${c.name}`)}#resources`}>
                  <g opacity={c.move === "moves" ? 1 : 0.6}>
                    <rect x={x} y={cy} width={CHIP.w} height={CHIP.h} rx={6} className={`fill-panel ${stroke}`} strokeWidth={direct || c.health === "degraded" ? 1.5 : 1} strokeDasharray={direct ? "4 2" : undefined} />
                    <circle cx={x + 12} cy={cy + CHIP.h / 2} r={4} className={HEALTH_DOT[c.health]} />
                    <text x={x + 22} y={cy + CHIP.h / 2 + 4} className="fill-fg" fontSize={11}>
                      {`${clip(c.cluster, 13)} · ${DRIVER_LABEL[c.driver as Driver]}`}
                    </text>
                    {oneWay.has(c.clusterId) && c.move === "moves" && (
                      <text x={x + CHIP.w - 8} y={cy + 12} className="fill-warn" fontSize={10} textAnchor="end">
                        ⚠
                      </text>
                    )}
                    <title>{`${c.cluster} (${DRIVER_LABEL[c.driver as Driver]}${direct ? ", direct: no Git review" : ""}) · ${c.namespace}/${c.name} on ${c.version} · ${c.health} · ${MOVE_LABEL[c.move]}`}</title>
                  </g>
                </a>
              );
            })}
          </g>
        ))}

        {/* target */}
        <a href={`/charts/${b.chart.id}/versions/${target.id}`}>
          <rect x={COL.target.x} y={tY} width={COL.target.w} height={52} rx={8} className="fill-panel stroke-brand" strokeWidth={1.5} />
          <rect x={COL.target.x} y={tY} width={COL.target.w} height={52} rx={8} className="fill-brand" opacity={0.08} />
          <text x={COL.target.x + 14} y={tY + 22} className="fill-fg font-mono" fontSize={13} fontWeight={600}>
            {clip(target.version, 16)}
          </text>
          <text x={COL.target.x + 14} y={tY + 40} className="fill-muted" fontSize={11}>
            {b.totals.moving ? `${plural(b.totals.moving, "release")} move` : "nothing moves"}
          </text>
        </a>

        {/* CRDs */}
        {crds.map(({ c, y: cy }) => (
          <a key={c.name} href={`/crds/${c.name}`}>
            <rect x={COL.crds.x} y={cy} width={COL.crds.w} height={crdH} rx={8} className={`fill-panel ${c.severity === "breaking" ? "stroke-break" : "stroke-line-strong"}`} />
            <text x={COL.crds.x + 12} y={cy + 19} className="fill-fg font-mono" fontSize={11.5}>
              {clip(c.name, 32)}
            </text>
            <text x={COL.crds.x + 12} y={cy + 36} className={SEVERITY_TEXT[c.severity]} fontSize={11}>
              {clip(`${c.status === "changed" ? c.severity : c.status} · ${c.summary}`, 38)}
            </text>
            <title>{`${c.name}: ${c.status}, ${c.severity}. ${c.summary}. From ${c.fromVersions.join(", ")}.`}</title>
          </a>
        ))}
        {notes.map((n, i) => (
          <text key={n} x={COL.crds.x} y={crdBottom + 14 + i * 18} className={n.startsWith("⚠") ? "fill-warn" : "fill-muted"} fontSize={11}>
            {n}
          </text>
        ))}
      </svg>
    </div>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs text-muted">
      {(["healthy", "progressing", "degraded", "unknown"] as const).map((h) => (
        <span key={h} className="inline-flex items-center gap-1.5">
          <span className={`inline-block size-2 rounded-full ${HEALTH_BG[h]}`} aria-hidden="true" />
          {h}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-2.5 w-3.5 rounded-sm border border-dashed border-brass" aria-hidden="true" />
        direct driver (Helm/Managed: no Git review)
      </span>
      <span>faded: already on the target or newer · click a node to open it</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Table (the accessible alternative to the graph)

function BlastTable({ b, oneWay }: { b: BlastRadius; oneWay: Set<string> }) {
  const rows: Cluster[] = b.environments.flatMap((e) => e.clusters);
  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-lg border border-line">
        <Table head={["Environment", "Cluster", "Driver", "Release", "Now", `→ ${b.target!.version}`, "Health", "Rollback"]} minWidth={900}>
          {rows.map((c) => (
            <tr key={`${c.clusterId}/${c.managedBy}/${c.namespace}/${c.name}`}>
              <td className="text-fg-2">{b.environments.find((e) => e.clusters.includes(c))?.name ?? <span className="text-muted">—</span>}</td>
              <td>
                <Link href={`/fleet/${c.clusterId}`} className="font-medium hover:text-brass">
                  {c.cluster}
                </Link>
              </td>
              <td>
                <Badge tone={c.direct ? "brass" : "muted"}>{DRIVER_LABEL[c.driver as Driver]}</Badge>
              </td>
              <td>
                <Link href={`/fleet/${c.clusterId}?release=${encodeURIComponent(`${c.managedBy}:${c.namespace}/${c.name}`)}#resources`} className="hover:text-brass">
                  {c.namespace}/{c.name}
                </Link>
              </td>
              <td className="font-mono">{c.version}</td>
              <td className={c.move === "moves" ? "" : "text-muted"}>{MOVE_LABEL[c.move]}</td>
              <td>
                <span className="inline-flex items-center gap-1.5">
                  <span className={`inline-block size-2 rounded-full ${HEALTH_BG[c.health]}`} aria-hidden="true" />
                  {c.health}
                </span>
              </td>
              <td>{c.move === "moves" ? oneWay.has(c.clusterId) ? <span className="text-warn">one-way</span> : <span className="text-muted">reversible</span> : <span className="text-muted">—</span>}</td>
            </tr>
          ))}
        </Table>
      </div>
      {b.crds.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-line">
          <Table head={["CRD", "Change", "Severity", "What", "From", <span key="o" className="block text-right">Objects</span>]} minWidth={860}>
            {b.crds.map((c: Crd) => (
              <tr key={c.name}>
                <td className="font-mono">
                  <Link href={`/crds/${c.name}`} className="hover:text-brass">
                    {c.name}
                  </Link>
                </td>
                <td>{c.status}</td>
                <td>
                  <SeverityBadge severity={c.severity} />
                </td>
                <td className="text-fg-2">
                  {c.summary}
                  {c.storageChange && <span className="block text-xs text-warn">storage version changes</span>}
                </td>
                <td className="font-mono text-muted">{c.fromVersions.join(", ")}</td>
                <td className="text-right tabular-nums">{c.objects === null ? <span className="text-muted">—</span> : fmt(c.objects)}</td>
              </tr>
            ))}
          </Table>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function CantRollBack({ b }: { b: BlastRadius }) {
  if (!b.cantRollBack.length) return null;
  return (
    <div className="space-y-2 rounded-lg border border-warn/40 bg-warn/5 px-4 py-3">
      <h3 className="text-sm font-medium text-warn">Can&apos;t be rolled back</h3>
      <ul className="space-y-1.5 text-sm">
        {b.cantRollBack.map((x) => (
          <li key={`${x.kind}-${x.crd ?? ""}`}>
            <span className="text-fg">{x.message}.</span>{" "}
            <span className="text-muted">
              {x.clusters.map((c, i) => (
                <span key={c.clusterId}>
                  {i > 0 && ", "}
                  <Link href={`/fleet/${c.clusterId}`} className="hover:text-brass">
                    {c.name}
                  </Link>
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The whole "Where it runs" section. `hrefFor` builds this tab's URL with a different view or target. */
export function BlastRadiusView({ b, view, hrefFor }: { b: BlastRadius; view: "graph" | "table"; hrefFor: (q: { view?: string; to?: string }) => string }) {
  const toggle = (v: "graph" | "table", label: string) => (
    <Link
      href={hrefFor({ view: v, to: b.target?.id })}
      aria-current={view === v ? "true" : undefined}
      className={`inline-flex min-h-8 items-center rounded-md border px-3 text-sm ${view === v ? "border-line-strong bg-hover text-fg" : "border-line text-muted hover:text-fg"}`}
    >
      {label}
    </Link>
  );
  if (!b.target) {
    return (
      <section className="rounded-lg border border-line bg-panel p-4 text-muted" aria-label="Blast radius">
        {b.chart.name} has no published version yet, so there&apos;s nothing to upgrade to.
      </section>
    );
  }
  const oneWay = new Set(b.cantRollBack.flatMap((x) => x.clusters.map((c) => c.clusterId)));
  return (
    <section className="space-y-4 rounded-lg border border-line bg-panel p-4" aria-label="Blast radius">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">
            Blast radius of upgrading to <span className="font-mono">{b.target.version}</span>
          </h2>
          <p className="text-xs text-muted">What changes if every release of {b.chart.name} moves to {b.target.version}. Read from the agents&apos; last reports.</p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <form method="get" className="flex items-center gap-2">
            <input type="hidden" name="tab" value="where" />
            <input type="hidden" name="view" value={view} />
            <label htmlFor="blast-target" className="text-sm text-muted">
              Target
            </label>
            <select id="blast-target" name="to" defaultValue={b.target.id} className={`${inputClass.replace("w-full", "w-auto")} py-1.5 font-mono`}>
              {b.versions.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.version}
                </option>
              ))}
            </select>
            <button type="submit" className="inline-flex min-h-8 items-center rounded-md border border-line-strong px-3 text-sm hover:bg-hover">
              Show
            </button>
          </form>
          <span className="flex gap-1.5" role="group" aria-label="View">
            {toggle("graph", "Graph")}
            {toggle("table", "Table")}
          </span>
          <Link href={`/rollouts/new?chart=${b.chart.id}&to=${b.target.id}`} className="inline-flex min-h-8 items-center rounded-md bg-accent px-3 text-sm font-medium text-on-accent hover:bg-accent/90">
            Plan a rollout
          </Link>
        </div>
      </div>

      <StatTiles b={b} />

      {b.totals.releases === 0 ? (
        <p className="text-muted">No agent reports a release of {b.chart.name} yet. Releases show up here once a cluster&apos;s agent sees one.</p>
      ) : view === "table" ? (
        <BlastTable b={b} oneWay={oneWay} />
      ) : (
        <>
          <BlastGraph b={b} oneWay={oneWay} />
          <Legend />
        </>
      )}

      <CantRollBack b={b} />
    </section>
  );
}
