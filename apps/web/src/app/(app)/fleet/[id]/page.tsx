import type { ClusterDetail } from "@charthouse/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";

import { AgentSkewBadge } from "@/components/agent-version";
import { DriverBadge, LastSeen } from "@/components/fleet";
import { PinButton } from "@/components/pin-button";
import { LiveRefresh } from "@/components/realtime";
import { ResourceTreePanel } from "@/components/resource-tree";
import { Badge, Button, ErrorNotice, Panel, Tabs } from "@/components/ui";
import { errorMessage, isNotFound } from "@/lib/errors";
import { getHubVersion } from "@/lib/hub-version";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { Card } from "../../overview-sections";
import { ClusterPanels } from "./cluster-panels";
import { releaseKey, TABS, type Tab } from "./cluster-util";
import { CrdsTab, type CrdFilter } from "./crds-tab";
import { ReleasesTable } from "./releases-table";
import { RotateToken } from "./rotate-token";
import { ActivityTab, AgentDot, CoverageBanner, NeedsAttention, RolloutsTab, SettingsTab, SideColumn, SummaryTiles } from "./sections";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string; filter?: string; release?: string; object?: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MANAGED = ["helm", "flux", "argocd"] as const;
const CRD_FILTERS: CrdFilter[] = ["all", "drift", "behind", "untracked", "migration"];
const TAB_LABEL: Record<Tab, string> = { overview: "Overview", releases: "Releases", crds: "CRDs", rollouts: "Rollouts", activity: "Activity", settings: "Settings" };

/** `?release=<managedBy>:<namespace>/<name>` selects a release for the resource tree. */
function parseRelease(v: string | undefined): { managedBy: (typeof MANAGED)[number]; namespace: string; name: string } | null {
  const m = v?.match(/^(helm|flux|argocd):([^/]{1,253})\/(.{1,253})$/);
  return m ? { managedBy: m[1] as (typeof MANAGED)[number], namespace: m[2]!, name: m[3]! } : null;
}

async function load(id: string): Promise<ClusterDetail> {
  if (!UUID.test(id)) notFound();
  try {
    return await api().clusters.get({ id });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }
}

export async function generateMetadata({ params }: Props) {
  try {
    return { title: (await load((await params).id)).name };
  } catch {
    return { title: "Cluster" };
  }
}

export default async function ClusterPage({ params, searchParams }: Props) {
  const { id } = await params;
  const q = await searchParams;
  const c = await load(id);
  const tab: Tab = TABS.includes(q.tab as Tab) ? (q.tab as Tab) : "overview";
  const hubUrl = process.env.AGENT_HUB_URL ?? process.env.API_URL ?? "http://localhost:3001";
  const gitopsDriver = c.driver === "flux" || c.driver === "argocd";
  const viewer = await getViewer();
  const [repos, settings, hub] = await Promise.all([
    // Owners and admins pick a repo when assigning one, or when switching the driver to Flux / Argo CD.
    viewer.canManage && tab === "settings" ? api().gitops.list() : Promise.resolve([]),
    // Agent opt-ins: direct apply for Helm / Managed clusters, storage-version migrations for every driver.
    api().commands.settings({ clusterId: c.id }).catch(() => null),
    getHubVersion(),
  ]);
  const direct = gitopsDriver ? null : settings;
  // Agents that run signed commands (direct drivers, or storage-version migrations on any driver) need the hub's public key and pin their cluster id.
  const install = settings?.signing.publicKey && (direct || settings.migrateStorage.on) ? { publicKey: settings.signing.publicKey, clusterId: c.id } : undefined;

  const tabHref = (t: string, extra: Record<string, string> = {}) => {
    const p = new URLSearchParams({ ...(t === "overview" ? {} : { tab: t }), ...extra });
    return `/fleet/${c.id}${p.size ? `?${p}` : ""}`;
  };

  // Resource tree for the selected release (read-only, from the agent's last report), on the Releases tab.
  const picked = tab === "releases" ? parseRelease(q.release) : null;
  let tree: Awaited<ReturnType<ReturnType<typeof api>["relations"]["releaseTree"]>> | null = null;
  let treeError: string | null = null;
  if (picked) {
    try {
      tree = await api().relations.releaseTree({ clusterId: c.id, ...picked });
    } catch (err) {
      treeError = errorMessage(err);
    }
  }

  const count = (v: number) => <span className="ml-1.5 rounded bg-panel-2 px-1.5 text-xs tabular-nums text-muted">{v}</span>;
  const tabs = [
    { id: "overview", label: "Overview" },
    { id: "releases", label: <>Releases{count(c.releases.length)}</> },
    { id: "crds", label: <>CRDs{count(c.crds.length)}</> },
    { id: "rollouts", label: <>Rollouts{count(new Set(c.rollouts.map((r) => r.ref)).size)}</> },
    { id: "activity", label: "Activity" },
    { id: "settings", label: "Settings" },
  ];
  const reporting = !!c.lastSeenAt;

  return (
    <ClusterPanels clusterId={c.id} clusterName={c.name} releases={c.releases}>
    <div className="space-y-5">
      {/* Live: this cluster's reports and the rollouts that target it; polls while the stream is down only with a rollout in flight. */}
      <LiveRefresh match={{ cluster: c.id }} poll={c.rollouts.some((r) => r.status === "running" || r.status === "paused")} />
      <header className="space-y-2">
        <nav aria-label="Breadcrumb" className="flex flex-wrap gap-1.5 text-xs text-muted">
          <Link href="/fleet" className="hover:text-fg">
            Fleet
          </Link>
          <span aria-hidden="true">/</span>
          <span aria-current="page">{c.name}</span>
        </nav>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-semibold">{c.name}</h1>
              {c.environment && <Badge tone="info">{c.environment}</Badge>}
              <DriverBadge driver={c.driver} />
            </div>
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
              <span className="inline-flex items-center gap-1.5">
                <AgentDot c={c} />
                {c.agentVersion ? `Agent ${c.agentVersion}` : "Agent not reporting"} <AgentSkewBadge version={c.agentVersion} hub={hub} /> · reported <LastSeen at={c.lastSeenAt} />
              </span>
              <span>Kubernetes {c.kubeVersion ?? "unknown"}</span>
              {c.region && <span>{c.region}</span>}
              {gitopsDriver &&
                (c.gitopsRepo ? (
                  <span>
                    GitOps:{" "}
                    <Link href={tabHref("settings")} className="font-medium text-fg-2 hover:text-brass">
                      {c.gitopsRepo.name}
                    </Link>{" "}
                    <span className="font-mono text-xs">/{c.gitopsRepo.clusterPath}</span>
                  </span>
                ) : (
                  <Link href={tabHref("settings")} className="text-warn hover:underline">
                    GitOps repo not connected
                  </Link>
                ))}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <PinButton pin={{ kind: "cluster", id: c.id, label: c.name }} />
            <Button href={`/vulnerabilities?cluster=${c.id}`}>Vulnerabilities</Button>
            <Button href={`/images?cluster=${c.id}`}>Images</Button>
            {viewer.canManage && (
              <>
                <Button href={`/rollouts/new?cluster=${c.id}&install=on`}>Install a chart</Button>
                <Button href={`/rollouts/new?cluster=${c.id}`} variant="primary">
                  Plan a rollout
                </Button>
              </>
            )}
          </div>
        </div>
      </header>

      <nav aria-label="Cluster sections">
        <Tabs tabs={tabs} active={tab} hrefFor={(t) => tabHref(t)} />
      </nav>

      <div role="tabpanel" aria-label={TAB_LABEL[tab]} className="space-y-5">
        {!reporting && tab !== "settings" && tab !== "activity" && tab !== "rollouts" && (
          <Panel title="Waiting for the agent">
            <div className="space-y-4">
              <p className="text-muted">No report yet. Install the agent with this cluster&apos;s token; its releases and CRDs show up here after its first report.</p>
              <RotateToken id={c.id} name={c.name} hubUrl={hubUrl} direct={install} />
            </div>
          </Panel>
        )}

        {tab === "overview" && reporting && (
          <>
            <SummaryTiles c={c} tabHref={tabHref} />
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
              <div className="min-w-0 space-y-4">
                <NeedsAttention c={c} tabHref={tabHref} canManage={viewer.canManage} />
                <Card title="Releases" flush>
                  <ReleasesTable clusterId={c.id} releases={c.releases} canManage={viewer.canManage} />
                </Card>
              </div>
              <SideColumn c={c} direct={direct} tabHref={tabHref} hub={hub} />
            </div>
          </>
        )}

        {tab === "releases" && reporting && (
          <>
            <Card title="Releases" note="Select a release for its details" flush>
              <ReleasesTable clusterId={c.id} releases={c.releases} canManage={viewer.canManage} selected={picked ? releaseKey(picked) : null} />
            </Card>
            {tree && <ResourceTreePanel tree={tree} selectedUid={q.object ?? null} hrefFor={(uid) => `${tabHref("releases", { release: q.release ?? "", object: uid })}#resources`} closeHref={tabHref("releases")} />}
            {treeError && <ErrorNotice>{treeError}</ErrorNotice>}
          </>
        )}

        {tab === "crds" && reporting && (
          <>
            <CoverageBanner c={c} canManage={viewer.canManage} />
            <CrdsTab key={q.filter ?? "all"} crds={c.crds} initialFilter={CRD_FILTERS.includes(q.filter as CrdFilter) ? (q.filter as CrdFilter) : "all"} />
          </>
        )}

        {tab === "rollouts" && <RolloutsTab c={c} canManage={viewer.canManage} />}
        {tab === "activity" && <ActivityTab c={c} />}
        {tab === "settings" && <SettingsTab c={c} canManage={viewer.canManage} repos={repos.map((r) => ({ id: r.id, name: r.name, url: r.url }))} direct={direct} settings={settings} hubUrl={hubUrl} hub={hub} />}
      </div>
    </div>
    </ClusterPanels>
  );
}
