import type { Topology } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { groupClusters, TOPOLOGY_GROUPS, type TopologyGroupBy } from "@charthouse/core/topology";
import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { LocalDateTime } from "@/components/time";
import { DRIVER_LABEL } from "@/components/fleet";
import { LiveRefresh } from "@/components/realtime";
import { Badge, Button, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { getHubVersion } from "@/lib/hub-version";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { DELIVERY_PATH } from "./delivery";
import { HighlightSearch } from "./highlight-search";
import { AddClusterEmpty, Lane, type LaneView, type Match } from "./lanes";
import { TopologyPanels } from "./topology-panels";

export const metadata: Metadata = { title: "Topology" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const GROUP_LABEL: Record<TopologyGroupBy, string> = { environment: "Environment", driver: "Delivery driver", repo: "GitOps repo", label: "Label" };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const bake = (m: number) => (m === 0 ? "no bake time" : m % 60 === 0 ? `bake ${m / 60} h` : `bake ${m} min`);

type Stage = Topology["stages"][number];

function stageRules(s: Stage): ReactNode {
  const approvals = s.approvalsRequired === null ? "default approvals (1, 2 if breaking)" : s.approvalsRequired === 0 ? "no approval" : `${plural(s.approvalsRequired, "approval")} (+1 if breaking)`;
  const promotion = s.promotion && s.promotionSource ? `healthy ${s.promotion.minHours} h on ≥${s.promotion.minClusters} in ${s.promotionSource} first` : "no promotion rule";
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <span>
        {approvals} · {bake(s.bakeMinutes)} · {promotion}
        {s.allowedDrivers && ` · drivers: ${s.allowedDrivers.map((d) => DRIVER_LABEL[d]).join(", ")}`}
      </span>
      {s.frozen && (
        <Badge tone="warning">
          frozen until <LocalDateTime iso={s.frozen.endsAt} />{s.frozen.reason ? `: ${s.frozen.reason}` : ""}
        </Badge>
      )}
    </span>
  );
}

function hrefWith(q: Record<string, string | undefined>, patch: Record<string, string | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...q, ...patch })) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `/topology?${s}` : "/topology";
}

export default async function TopologyPage({ searchParams }: Props) {
  const sp = await searchParams;
  const group = TOPOLOGY_GROUPS.find((g) => g === one(sp.group)) ?? "environment";
  const q = one(sp.q)?.slice(0, 200) ?? "";
  let t: Topology | null = null;
  let error: string | null = null;
  let canManage = false;
  let hub: string | null = null;
  try {
    [t, canManage, hub] = await Promise.all([api().topology.map({ highlight: q || undefined }), getViewer().then((v) => v.canManage), getHubVersion()]);
  } catch (err) {
    error = errorMessage(err);
  }
  const labelKey = t ? (t.labelKeys.find((k) => k === one(sp.label)) ?? t.labelKeys[0] ?? null) : null;
  const keep = { group: group === "environment" ? undefined : group, label: group === "label" && labelKey ? labelKey : undefined, q: q || undefined };

  return (
    <div className="space-y-5">
      <LiveRefresh match={{ clusters: true }} />
      <PageHeader
        crumbs={navCrumbs("/topology")}
        title="Topology"
        subtitle="Every cluster, which environment it serves, and the path its charts take to get there."
        actions={
          t && t.clusters.length > 0 ? (
            <div role="group" aria-label="Group clusters by" className="inline-flex overflow-hidden rounded-md border border-line-strong text-sm">
              {TOPOLOGY_GROUPS.map((g) => (
                <Link key={g} href={hrefWith(keep, { group: g === "environment" ? undefined : g, label: undefined })} aria-current={g === group ? "true" : undefined} className={`border-r border-line-strong px-3 py-1.5 last:border-r-0 ${g === group ? "bg-hover text-fg" : "text-muted hover:text-fg"}`}>
                  {GROUP_LABEL[g]}
                </Link>
              ))}
            </div>
          ) : undefined
        }
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {t && t.clusters.length === 0 && (
        <Panel>
          <div className="space-y-2">
            <p className="font-medium">No clusters yet.</p>
            <p className="text-muted">Register a cluster and install its agent; it shows up here in its environment, with the path its charts take.</p>
            <Button href="/fleet/new" variant="primary">
              Register cluster
            </Button>
          </div>
        </Panel>
      )}
      {t && t.clusters.length > 0 && <TopologyBody t={t} group={group} labelKey={labelKey} keep={keep} canManage={canManage} hub={hub} />}
    </div>
  );
}

function TopologyBody({ t, group, labelKey, keep, canManage, hub }: { t: Topology; group: TopologyGroupBy; labelKey: string | null; keep: Record<string, string | undefined>; canManage: boolean; hub: string | null }) {
  const stages = new Map(t.stages.map((s) => [s.name, s]));
  const clusters = t.clusters.map((c) => ({ ...c, repo: c.gitops?.repo ?? null }));
  const lanes = groupClusters(clusters, group, { stages: t.stages.map((s) => s.name), labelKey });
  const matches: Record<string, Match[]> = Object.fromEntries((t.highlight?.matches ?? []).map((m) => [m.clusterId, m.items]));
  const highlighting = !!t.highlight;
  const names = Object.fromEntries(t.clusters.map((c) => [c.id, c.name]));
  const drivers = new Set(t.clusters.map((c) => c.driver));
  const gitops = drivers.has("flux") || drivers.has("argocd");
  const direct = drivers.has("helm") || drivers.has("managed");

  const views: LaneView[] = lanes.map((l) => {
    const stage = l.kind === "stage" ? stages.get(l.key) : undefined;
    const rules: ReactNode = stage ? (
      stageRules(stage)
    ) : l.kind === "unstaged" ? (
      <>
        No promotion rule, bake time or approval override applies here.{" "}
        <Link href="/settings/environments" className="text-brass hover:underline">
          Add {l.title} to the pipeline
        </Link>
      </>
    ) : l.kind === "none" && group === "environment" ? (
      "Set an environment on these clusters so the pipeline's rules apply."
    ) : group === "driver" ? (
      DELIVERY_PATH[l.key as keyof typeof DELIVERY_PATH]
    ) : group === "repo" && l.kind === "value" ? (
      "Charthouse proposes changes for these clusters on a branch of this repo and opens a pull request."
    ) : group === "repo" ? (
      "Direct drivers, or GitOps clusters with no repo linked yet."
    ) : (
      ""
    );
    const empty =
      l.kind === "stage" ? (
        <AddClusterEmpty>
          No clusters in {l.title} yet.
          {t.stages.some((s) => s.promotionSource === l.title) && ` Promotions use ${l.title} as evidence for the next stage.`}
        </AddClusterEmpty>
      ) : undefined;
    return { key: `${l.kind}:${l.key}`, title: l.title, kind: l.kind, rules, clusters: l.clusters, empty };
  });

  return (
    <TopologyPanels names={names}>
      <HighlightSearch initial={t.highlight?.query ?? ""} />
      {group === "label" && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted">Label key</span>
          {t.labelKeys.length === 0 ? (
            <span className="text-muted">No cluster has a label yet: add them on a cluster&apos;s settings, or in bulk from the fleet table.</span>
          ) : (
            t.labelKeys.slice(0, 12).map((k) => (
              <Link key={k} href={hrefWith(keep, { label: k })} aria-current={k === labelKey ? "true" : undefined} className={`rounded-full border px-2.5 py-0.5 font-mono text-xs ${k === labelKey ? "border-info/50 bg-info/10 text-fg" : "border-line-strong text-muted hover:text-fg"}`}>
                {k}
              </Link>
            ))
          )}
        </div>
      )}
      {highlighting && (
        <p className="text-sm" role="status">
          {t.highlight!.matches.length === 0 ? (
            <span className="text-muted">No cluster runs a chart or CRD matching “{t.highlight!.query}”.</span>
          ) : (
            <>
              {plural(t.highlight!.matches.length, "cluster")} of {t.clusters.length} run{t.highlight!.matches.length === 1 ? "s" : ""} something matching “{t.highlight!.query}”.
            </>
          )}
        </p>
      )}

      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
        <section aria-label="Topology map" className="grid gap-3.5 rounded-xl border border-line bg-panel p-4">
          <div className="flex justify-center">
            <div className="grid w-full max-w-md gap-1.5 rounded-lg border border-brand/50 bg-brand/5 px-3 py-2.5 text-xs">
              <span className="flex items-center gap-2">
                <span className="text-[13px] font-semibold">Charthouse hub</span>
                {hub && <span className="ml-auto font-mono text-[11px] text-muted">{hub}</span>}
              </span>
              <span className="text-muted">Plans, approvals and signed commands. Agents connect out to it; it never connects in to a cluster.</span>
            </div>
          </div>
          <div className="flex flex-wrap justify-center gap-x-6 gap-y-1 text-center text-[11px] text-muted">
            <span>↑ agent reports from every cluster</span>
            {gitops && <span>↓ pull requests to GitOps repos (Flux, Argo CD)</span>}
            {direct && <span>↓ signed commands to agents (Helm, managed)</span>}
          </div>
          <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {views.map((l) => (
              <Lane key={l.key} lane={l} matches={matches} highlighting={highlighting} hub={hub} />
            ))}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-line pt-3 text-xs text-muted">
            <span>
              <b className="font-medium text-fg">Flux, Argo CD:</b> Charthouse opens a PR; the cluster pulls
            </span>
            <span>
              <b className="font-medium text-fg">Helm, managed:</b> the agent applies signed commands
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2 rounded-full bg-safe" /> agent reporting
              <span aria-hidden="true" className="ml-2 size-2 rounded-full bg-warn" /> silent over an hour
              <span aria-hidden="true" className="ml-2 size-2 rounded-full bg-muted" /> never reported
            </span>
          </div>
        </section>

        <aside className="grid gap-3.5">
          <FleetCard t={t} canManage={canManage} />
          <SharedCard t={t} />
        </aside>
      </div>
    </TopologyPanels>
  );
}

function FleetCard({ t, canManage }: { t: Topology; canManage: boolean }) {
  const n = (f: (c: Topology["clusters"][number]) => boolean) => t.clusters.filter(f).length;
  if (t.clusters.length === 1) {
    const c = t.clusters[0]!;
    return (
      <section aria-labelledby="topo-one" className="grid gap-2.5 rounded-xl border border-line bg-panel p-4">
        <h2 id="topo-one" className="text-sm font-semibold">
          {c.name}
        </h2>
        <dl className="grid grid-cols-[100px_1fr] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-muted">Environment</dt>
          <dd>{c.environment ?? <span className="text-muted">none set</span>}</dd>
          <dt className="text-muted">Driver</dt>
          <dd>
            {DRIVER_LABEL[c.driver]} ({c.driver === "flux" || c.driver === "argocd" ? "GitOps" : "direct"})
          </dd>
          <dt className="text-muted">Repo</dt>
          <dd>{c.gitops ? c.gitops.repo : <span className="text-muted">none</span>}</dd>
          <dt className="text-muted">Releases</dt>
          <dd>{c.releaseCount}</dd>
        </dl>
        <div className="flex flex-wrap gap-2">
          <Button href={`/fleet/${c.id}`}>Open cluster</Button>
          {canManage && <Button href={`/rollouts/new?cluster=${c.id}`}>Plan a rollout</Button>}
        </div>
      </section>
    );
  }
  return (
    <section aria-labelledby="topo-fleet" className="grid gap-2 rounded-xl border border-line bg-panel p-4">
      <h2 id="topo-fleet" className="text-sm font-semibold">
        {plural(t.clusters.length, "cluster")}
      </h2>
      <p className="text-xs text-muted">Click a cluster to open it here without leaving the map.</p>
      <ul className="divide-y divide-line/70 text-sm">
        <li className="flex justify-between py-1.5">
          <span>Agents reporting</span>
          <span className="tabular-nums text-muted">{n((c) => c.agent === "reporting")}</span>
        </li>
        <li className="flex justify-between py-1.5">
          <span>Silent or never reported</span>
          <span className="tabular-nums text-muted">{n((c) => c.agent !== "reporting")}</span>
        </li>
        {(Object.keys(DRIVER_LABEL) as (keyof typeof DRIVER_LABEL)[]).map((d) => (
          <li key={d} className="flex justify-between py-1.5">
            <span>{DRIVER_LABEL[d]}</span>
            <span className="tabular-nums text-muted">{n((c) => c.driver === d)}</span>
          </li>
        ))}
        <li className="flex justify-between py-1.5">
          <span>No environment</span>
          <span className="tabular-nums text-muted">{n((c) => !c.environment)}</span>
        </li>
      </ul>
    </section>
  );
}

function SharedList({ title, items, href }: { title: string; items: { name: string; clusters: number }[]; href?: (name: string) => string }) {
  if (!items.length) {
    return (
      <div className="flex justify-between border-t border-line py-2 text-sm">
        <span>{title}</span>
        <span className="text-muted">0</span>
      </div>
    );
  }
  return (
    <details className="border-t border-line py-2 text-sm">
      <summary className="flex cursor-pointer justify-between">
        <span>{title}</span>
        <span className="text-muted">{items.length}</span>
      </summary>
      <ul className="mt-1.5 grid gap-1 text-xs">
        {items.slice(0, 20).map((i) => (
          <li key={i.name} className="flex justify-between gap-2">
            {href ? (
              <Link href={href(i.name)} className="min-w-0 truncate font-mono hover:text-brass">
                {i.name}
              </Link>
            ) : (
              <span className="min-w-0 truncate font-mono">{i.name}</span>
            )}
            <span className="shrink-0 text-muted">{plural(i.clusters, "cluster")}</span>
          </li>
        ))}
        {items.length > 20 && <li className="text-muted">{items.length - 20} more</li>}
      </ul>
    </details>
  );
}

function SharedCard({ t }: { t: Topology }) {
  return (
    <section aria-labelledby="topo-shared" className="grid gap-1 rounded-xl border border-line bg-panel p-4">
      <h2 id="topo-shared" className="text-sm font-semibold">
        Shared across clusters
      </h2>
      <p className="pb-1 text-xs text-muted">
        {t.clusters.length > 1 ? "The same GitOps repo, chart or CRD group in more than one cluster: one change there reaches all of them. Pick one to highlight it." : "With more than one cluster, this lists what they share, so one change's reach is visible before you plan it."}
      </p>
      <div className="flex justify-between border-t border-line py-2 text-sm">
        <span>GitOps repos in use</span>
        <span className="text-muted">{t.shared.reposInUse}</span>
      </div>
      <SharedList title="Repos with more than one cluster" items={t.shared.repos} href={() => "/topology?group=repo"} />
      <SharedList title="Charts in more than one cluster" items={t.shared.charts} href={(name) => `/topology?q=${encodeURIComponent(name)}`} />
      <SharedList title="CRD groups in more than one cluster" items={t.shared.crdGroups} href={(name) => `/topology?q=${encodeURIComponent(name)}`} />
    </section>
  );
}
