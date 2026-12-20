"use client";

import { clusterHealth } from "@charthouse/core/fleet";
import { parseClusterPanelId, releasePanel } from "@charthouse/core/panel-stack";
import { useEffect, useState, type ReactNode } from "react";

import { AgentVersion } from "@/components/agent-version";
import { DRIVER_LABEL, DriverBadge, HealthDot, isDirect, LastSeen } from "@/components/fleet";
import { useLiveVersion } from "@/components/realtime";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { Badge, Button, ErrorNotice } from "@/components/ui";

import { loadClusterPanel, type ClusterPanelData } from "./actions";
import { DELIVERY_PATH } from "./delivery";

function Kv({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border border-line p-3.5">
      <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{title}</h3>
      {children}
    </section>
  );
}

/** A cluster opened from the topology map: where it sits, how changes reach it, what it runs. */
export function ClusterPanel({ id, seedName }: { id: string; seedName?: string }) {
  const clusterId = parseClusterPanelId(id);
  const version = useLiveVersion(clusterId ? { cluster: clusterId } : null);
  const [d, setD] = useState<ClusterPanelData | null>(null);
  useEffect(() => {
    if (!clusterId) return;
    let live = true;
    loadClusterPanel(clusterId).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [clusterId, version]);

  const title = d?.ok ? d.cluster.name : (seedName ?? "Cluster");
  const crumbs = <>Topology</>;
  if (!clusterId) return <SlidePanel title="Cluster">{<ErrorNotice>That cluster link isn&apos;t valid.</ErrorNotice>}</SlidePanel>;
  if (d && !d.ok) return <SlidePanel title={title} crumbs={crumbs}>{<ErrorNotice>{d.error}</ErrorNotice>}</SlidePanel>;
  if (!d) {
    return (
      <SlidePanel title={title} crumbs={crumbs} fullPageHref={`/fleet/${clusterId}`}>
        <p className="text-sm text-muted" role="status">
          Loading…
        </p>
      </SlidePanel>
    );
  }
  const c = d.cluster;
  const delivered = { charthouse: 0, gitops: 0, outside: 0 };
  for (const r of c.releases) delivered[r.deliveredBy.kind]++;
  const health = clusterHealth(c.releases.map((r) => r.health.state));
  const v = c.vulnerabilities;
  const gitops = !isDirect(c.driver);

  return (
    <SlidePanel
      title={title}
      crumbs={crumbs}
      fullPageHref={`/fleet/${c.id}`}
      meta={
        <>
          <DriverBadge driver={c.driver} />
          {c.environment ? <Badge>{c.environment}</Badge> : <Badge tone="warning">no environment</Badge>}
          <Badge>
            <HealthDot state={health} />
          </Badge>
        </>
      }
      footer={
        <>
          <Button href={`/fleet/${c.id}`} variant="primary">
            Open cluster
          </Button>
          {d.canManage && <Button href={`/rollouts/new?cluster=${c.id}`}>Plan a rollout</Button>}
        </>
      }
    >
      <div className="space-y-4">
        <Kv
          rows={[
            ["Environment", c.environment ?? <span className="text-muted">none set</span>],
            ["Region", c.region ?? <span className="text-muted">none set</span>],
            ["Kubernetes", c.kubeVersion ?? <span className="text-muted">not reported yet</span>],
            [
              "Agent",
              <span key="a" className="inline-flex flex-wrap items-center gap-1.5">
                {c.agentVersion ? <AgentVersion version={c.agentVersion} hub={d.hubVersion} detail /> : "no report yet"} · last report <LastSeen at={c.lastSeenAt} />
              </span>,
            ],
            ["Driver", `${DRIVER_LABEL[c.driver]} (${gitops ? "GitOps" : "direct, through the spoke agent"})`],
            [
              "Repo",
              gitops ? (
                c.gitopsRepo ? (
                  <span key="r">
                    {c.gitopsRepo.name} · {c.gitopsRepo.baseBranch}
                    <span className="block font-mono text-xs text-muted">{c.gitopsRepo.clusterPath}</span>
                  </span>
                ) : (
                  <span className="text-warn">no GitOps repo linked: rollouts can&apos;t open a pull request yet</span>
                )
              ) : (
                <span className="text-muted">not used by the {DRIVER_LABEL[c.driver]} driver</span>
              ),
            ],
            ["Delivered by", `${delivered.gitops} from the repo · ${delivered.charthouse} by Charthouse · ${delivered.outside} outside Git`],
          ]}
        />

        <Section title="How changes get here">
          <p className="text-sm">{DELIVERY_PATH[c.driver]}</p>
        </Section>

        <Section title="Security">
          {v ? (
            <p className="text-sm">
              {v.critical} critical · {v.high} high{v.kev > 0 && <span className="text-break"> · {v.kev} known exploited</span>}
              <span className="block text-xs text-muted">
                From the images of {v.releasesScanned} scanned release{v.releasesScanned === 1 ? "" : "s"}.
              </span>
            </p>
          ) : (
            <p className="text-sm text-muted">No running image has been scanned on this cluster yet.</p>
          )}
        </Section>

        <Section title={`Releases (${c.releases.length})`}>
          {c.releases.length === 0 ? (
            <p className="text-sm text-muted">The agent hasn&apos;t reported any release here.</p>
          ) : (
            <ul className="divide-y divide-line/70 text-sm">
              {c.releases.slice(0, 12).map((r) => (
                <li key={`${r.managedBy}:${r.namespace}/${r.name}`} className="flex items-center gap-2 py-1.5">
                  <HealthDot state={r.health.state} />
                  <PanelLink entry={releasePanel({ clusterId: c.id, managedBy: r.managedBy, namespace: r.namespace, name: r.name })} className="min-w-0 flex-1 truncate hover:text-brass">
                    {r.name} <span className="text-xs text-muted">{r.namespace}</span>
                  </PanelLink>
                  <span className="font-mono text-xs text-muted">
                    {r.chart} {r.version}
                  </span>
                </li>
              ))}
              {c.releases.length > 12 && <li className="pt-2 text-xs text-muted">{c.releases.length - 12} more on the cluster page.</li>}
            </ul>
          )}
        </Section>
      </div>
    </SlidePanel>
  );
}
