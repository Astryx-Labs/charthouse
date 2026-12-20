"use client";

import type { DriftStatus } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { releasePanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { useEffect, useState } from "react";

import { loadCrdPanel, type CrdPanelData } from "@/app/(app)/panel-actions";
import { DRIVER_LABEL } from "@/components/fleet";
import { DeepLinks, Kv, PanelLoading, Section } from "@/components/panel-parts";
import { PanelLink, SlidePanel } from "@/components/slide-panel";
import { RelativeTime } from "@/components/time";
import { Badge, ErrorNotice, SeverityBadge, fmtDate } from "@/components/ui";

type Loaded = Extract<CrdPanelData, { ok: true }>;

const DRIFT: Record<DriftStatus, { label: string; tone: "safe" | "warning" | "breaking" | "muted" }> = {
  in_sync: { label: "in sync", tone: "safe" },
  behind: { label: "behind its chart", tone: "warning" },
  ahead: { label: "ahead of its chart", tone: "breaking" },
  modified: { label: "modified live", tone: "breaking" },
  untracked: { label: "untracked", tone: "muted" },
};
const DRIFT_ORDER: DriftStatus[] = ["modified", "ahead", "behind", "untracked", "in_sync"];

function Body({ d }: { d: Loaded }) {
  const c = d.crd;
  const base = `/crds/${encodeURIComponent(c.name)}`;
  const latest = c.revisions[0];
  const counts = DRIFT_ORDER.map((s) => [s, d.clusters.filter((x) => x.drift === s).length] as const).filter(([, n]) => n > 0);
  const drifting = d.clusters.filter((x) => x.drift !== "in_sync" && x.drift !== "untracked").length;
  const rows = [...d.clusters].sort((a, b) => DRIFT_ORDER.indexOf(a.drift) - DRIFT_ORDER.indexOf(b.drift) || a.cluster.localeCompare(b.cluster));
  return (
    <div className="space-y-4">
      <Kv
        rows={[
          ["Kind", `${c.kind} · ${c.scope}`],
          ["Group", <span key="g" className="font-mono text-[13px]">{c.group}</span>],
          ["Storage version", <span key="s" className="font-mono text-[13px] text-brass">{c.storageVersion ?? "—"}</span>],
          ["Served", <span key="v" className="font-mono text-[13px]">{c.servedVersions.join(", ") || "—"}</span>],
          ["Revisions", plural(c.revisionCount, "revision")],
        ]}
      />

      <Section title="Latest revision" action={<Link href={base} className="text-xs text-brass hover:underline">Every revision</Link>}>
        {!latest ? (
          <p className="text-sm text-muted">No revisions recorded.</p>
        ) : (
          <div className="space-y-1.5 text-sm">
            <p>
              {latest.chart ? (
                <>
                  Shipped by <span className="font-medium">{latest.chart}</span> <span className="font-mono">{latest.chartVersion}</span>
                  {latest.subchart && <span className="text-muted"> (subchart {latest.subchart})</span>}
                </>
              ) : (
                "Imported on its own"
              )}
              <span className="text-muted"> · {fmtDate(latest.createdAt)}</span>
              {latest.templated && <Badge className="ml-2">from a template</Badge>}
            </p>
            {d.diff ? (
              <p className="flex flex-wrap items-center gap-2">
                <SeverityBadge severity={d.diff.severity} />
                <span className="text-muted">
                  {d.diff.changes.length ? `${plural(d.diff.changes.length, "change")} from the revision before` : "no schema changes from the revision before"}
                </span>
                <Link href={`${base}?to=${latest.id}`} className="text-xs text-brass hover:underline">
                  See the diff
                </Link>
              </p>
            ) : (
              c.revisions.length === 1 && <p className="text-muted">The first revision Charthouse has of this CRD.</p>
            )}
          </div>
        )}
      </Section>

      <Section title="Charts that ship it">
        {c.charts.length === 0 ? (
          <p className="text-sm text-muted">No chart in the catalog ships it.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {c.charts.map((name) => (
              <li key={name}>
                <Badge>{name}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Clusters running it">
        {d.clustersError ? (
          <p className="text-sm text-break">{d.clustersError}</p>
        ) : d.clusters.length === 0 ? (
          <p className="text-sm text-muted">No agent reports this CRD on a cluster.</p>
        ) : (
          <>
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
              {plural(d.clusters.length, "cluster")}
              {drifting > 0 ? `, ${drifting} drifting:` : ":"}
              {counts.map(([s, n]) => (
                <Badge key={s} tone={DRIFT[s].tone}>
                  {n} {DRIFT[s].label}
                </Badge>
              ))}
            </p>
            <ul className="divide-y divide-line/70 text-sm">
              {rows.map((x) => (
                <li key={x.clusterId} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
                  <Link href={`/fleet/${x.clusterId}?tab=crds`} className="font-medium hover:text-brass">
                    {x.cluster}
                  </Link>
                  <span className="text-xs text-muted">
                    {[x.environment, DRIVER_LABEL[x.driver]].filter(Boolean).join(" · ")}
                    {x.objects !== null && ` · ${plural(x.objects, "object")}`}
                  </span>
                  <span className="ml-auto flex items-center gap-1.5">
                    {x.storedVersions.length > 1 && <span className="font-mono text-xs text-warn">stored {x.storedVersions.join(", ")}</span>}
                    <Badge tone={DRIFT[x.drift].tone}>{DRIFT[x.drift].label}</Badge>
                  </span>
                  {x.ownedBy && (
                    <span className="w-full text-xs text-muted">
                      from{" "}
                      <PanelLink entry={releasePanel({ clusterId: x.clusterId, managedBy: x.ownedBy.managedBy, namespace: x.ownedBy.namespace, name: x.ownedBy.release })} className="hover:text-brass">
                        {x.ownedBy.namespace}/{x.ownedBy.release}
                      </PanelLink>{" "}
                      ({x.ownedBy.chart} {x.ownedBy.version}) · reported <RelativeTime iso={x.observedAt} />
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>

      <DeepLinks links={[{ href: base, label: "Revisions and diffs" }, ...c.charts.slice(0, 3).map((n) => ({ href: `/fleet?chart=${encodeURIComponent(n)}`, label: `Clusters running ${n}` }))]} />
    </div>
  );
}

/** A CRD's slide-in panel (`?panel=crd:<name>`): latest revision, which charts ship it, the clusters running it and their drift. */
export function CrdPanel({ name }: { name: string }) {
  const [d, setD] = useState<CrdPanelData | null>(null);
  useEffect(() => {
    let live = true;
    loadCrdPanel(name).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [name]);
  const crd = d?.ok ? d.crd : null;
  return (
    <SlidePanel
      title={<span className="break-all font-mono text-base">{name}</span>}
      crumbs={
        <>
          CRDs {crd && <><span aria-hidden="true">/</span> {crd.kind}</>}
        </>
      }
      fullPageHref={`/crds/${encodeURIComponent(name)}`}
    >
      {!d ? <PanelLoading /> : !d.ok ? <ErrorNotice>{d.error}</ErrorNotice> : <Body d={d} />}
    </SlidePanel>
  );
}
