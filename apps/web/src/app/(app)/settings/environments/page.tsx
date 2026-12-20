import { plural } from "@charthouse/core/format";
import type { Pipeline } from "@charthouse/contracts";
import type { Metadata } from "next";

import { Badge, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { StageForm, StageRowActions } from "./forms";

export const metadata: Metadata = { title: "Environments" };
export const dynamic = "force-dynamic";

const bake = (m: number) => (m === 0 ? "none" : m % 60 === 0 ? `${m / 60} h` : `${m} min`);

export default async function EnvironmentsPage() {
  const viewer = await getViewer();
  let pipeline: Pipeline = { stages: [], unstaged: [] };
  let error: string | null = null;
  try {
    pipeline = await api().lifecycle.environments();
  } catch (err) {
    error = errorMessage(err);
  }
  const names = pipeline.stages.map((s) => s.name);
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={navCrumbs("/settings/environments")}
        title="Environments"
        subtitle="The pipeline chart versions travel through. Each stage sets its approvals, bake time and allowed drivers, and can require evidence from an earlier stage before a version may enter. Charthouse assembles the evidence; people still approve."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {pipeline.stages.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 font-mono text-sm" aria-label="Pipeline order">
          {pipeline.stages.map((s, i) => (
            <span key={s.id} className="flex items-center gap-2">
              {i > 0 && <span className="text-muted">→</span>}
              <Badge tone={s.promotion ? "brass" : "muted"}>{s.name}</Badge>
            </span>
          ))}
        </div>
      )}

      <Panel title={`Pipeline (${pipeline.stages.length})`} flush>
        {pipeline.stages.length === 0 ? (
          <p className="p-4 text-muted">No environments yet.</p>
        ) : (
          <ol className="divide-y divide-line/70">
            {pipeline.stages.map((s, i) => (
              <li key={s.id} className="flex flex-wrap items-start justify-between gap-4 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs tabular-nums text-muted">{i + 1}.</span>
                    <span className="font-mono font-medium">{s.name}</span>
                    <span className="text-xs text-muted">{plural(s.clusters, "cluster")}</span>
                  </div>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
                    <dt className="text-muted">Approvals</dt>
                    <dd>
                      {s.approvalsRequired === null ? "default rule (1, or 2 for breaking)" : `${s.approvalsRequired}, plus 1 for breaking CRD changes`}
                      {s.approvalsRequired === 0 && (!s.allowedDrivers || s.allowedDrivers.some((d) => d === "helm" || d === "managed")) && <span className="block text-xs text-warn">helm and managed clusters: at least 1 (direct delivery has no Git review)</span>}
                    </dd>
                    <dt className="text-muted">Bake time</dt>
                    <dd>{bake(s.bakeMinutes)}</dd>
                    <dt className="text-muted">Drivers</dt>
                    <dd className="font-mono">{s.allowedDrivers ? s.allowedDrivers.join(", ") : <span className="font-sans">all</span>}</dd>
                    <dt className="text-muted">Promotion</dt>
                    <dd>
                      {s.promotion && s.promotionSource ? (
                        <>
                          healthy in <span className="font-mono">{s.promotionSource}</span> on ≥{plural(s.promotion.minClusters, "cluster")} for ≥{s.promotion.minHours} h
                          {s.promotion.noFailures && ", no failed target"}
                        </>
                      ) : s.promotion ? (
                        <span className="text-muted">set, but this is the first stage: nothing to take evidence from</span>
                      ) : (
                        <span className="text-muted">none</span>
                      )}
                    </dd>
                    <dt className="text-muted">Keep-current PRs</dt>
                    <dd>{s.autoMergeKeepCurrent ? "merged by Charthouse once checks pass" : <span className="text-muted">wait for review</span>}</dd>
                  </dl>
                  {s.updatedBy && <div className="text-xs text-muted">Last changed by {s.updatedBy}</div>}
                </div>
                {viewer.canManage && <StageRowActions stage={s} others={names.filter((n) => n !== s.name)} first={i === 0} last={i === pipeline.stages.length - 1} />}
              </li>
            ))}
          </ol>
        )}
      </Panel>

      {pipeline.unstaged.length > 0 && (
        <Panel title="Environments not in the pipeline">
          <p className="mb-2 text-muted">Clusters use these environments, but no stage matches them, so no promotion policy, bake time or approval override applies there.</p>
          <ul className="flex flex-wrap gap-2">
            {pipeline.unstaged.map((u) => (
              <li key={u.name}>
                <Badge tone="warning">
                  <span className="font-mono">{u.name}</span>&nbsp;· {u.clusters}
                </Badge>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {viewer.canManage ? (
        <Panel title="Add an environment">
          <StageForm others={names} />
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins change the pipeline.</p>
      )}
    </div>
  );
}
