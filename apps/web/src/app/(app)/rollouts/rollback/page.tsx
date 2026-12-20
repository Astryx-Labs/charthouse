import type { RolloutPlan } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import type { Metadata } from "next";
import Link from "next/link";

import { ErrorNotice, PageHeader, Panel, SeverityBadge } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { CreateRollbackButton } from "../action-buttons";
import { DriverCounts, PlanNotes, RollbackSummary, WavesView } from "../plan-view";
import { RenderedChecksPanel } from "../rendered-view";

export const metadata: Metadata = { title: "Roll back" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ ref?: string; cluster?: string }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF = /^R-\d{1,8}$/;

/**
 * The rollback plan of a done rollout (all its clusters, or one from the release panel / cluster page):
 * what it can't undo, what each driver does, the waves. Saving it asks first (in-page dialog), then it
 * waits for approval like any rollout.
 */
export default async function RollbackPage({ searchParams }: Props) {
  const q = await searchParams;
  const input = q.ref && REF.test(q.ref) ? { ref: q.ref, ...(q.cluster && UUID.test(q.cluster) ? { clusterIds: [q.cluster] } : {}) } : null;
  let plan: RolloutPlan | null = null;
  let error: string | null = null;
  if (!input) error = "That rollback link is missing the rollout it rolls back. Open it from the rollout page, the release panel or the cluster's releases.";
  else {
    try {
      plan = await api().rollouts.planRollback(input);
    } catch (err) {
      error = errorMessage(err);
    }
  }
  const viewer = await getViewer();
  const rb = plan?.rollback ?? null;
  const blocked = plan ? plan.blockedBy.length > 0 || plan.targets.length === 0 : true;

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/rollouts", label: "Rollouts" },
          ...(input ? [{ href: `/rollouts/${input.ref}`, label: input.ref }] : []),
          { href: input ? `/rollouts/rollback?ref=${input.ref}` : "/rollouts/rollback", label: "Roll back" },
        ]}
        title={plan && rb ? `Roll back ${plan.chart.name} to ${rb.toVersion}` : "Roll back"}
        subtitle={
          rb ? (
            <>
              From {rb.fromVersion}, undoing <Link href={`/rollouts/${rb.rollsBack}`} className="font-mono hover:text-brass">{rb.rollsBack}</Link>. A rollback is a new rollout: it needs approval, respects freezes and policies, and goes wave by wave.
            </>
          ) : (
            "A rollback is a new rollout: it needs approval, respects freezes and policies, and goes wave by wave."
          )
        }
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {plan && rb && input && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
              <div className="text-xs text-muted">Clusters</div>
              <div className="mt-0.5 text-2xl font-semibold tabular-nums">{plan.targets.length}</div>
              <div className="mt-1">
                <DriverCounts targets={plan.targets} />
              </div>
            </div>
            <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
              <div className="text-xs text-muted">Can&apos;t undo</div>
              <div className="mt-0.5 flex items-center gap-2 text-2xl font-semibold tabular-nums">
                {rb.irreversible.length} <SeverityBadge severity={plan.severity} />
              </div>
            </div>
            <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
              <div className="text-xs text-muted">Approvals</div>
              <div className="mt-0.5 text-2xl font-semibold tabular-nums">{plan.approvalsRequired}</div>
              <div className="text-xs text-muted">{plan.severity === "breaking" ? "and an acknowledgement of the one-way steps" : "besides whoever saves the plan"}</div>
            </div>
          </div>

          <RollbackSummary rollback={rb} />
          {plan.blockedBy.length > 0 && <ErrorNotice>Blocked by policy: {plan.blockedBy.join("; ")}</ErrorNotice>}
          {plan.excluded.length > 0 && (
            <Panel title={`Not rolled back here (${plan.excluded.length})`}>
              <ul className="space-y-1.5 text-sm">
                {plan.excluded.map((e) => (
                  <li key={e.clusterId}>
                    <Link href={`/fleet/${e.clusterId}`} className="font-medium hover:text-brass">
                      {e.name}
                    </Link>
                    <span className={e.blocked ? "text-break" : "text-muted"}>: {e.reason}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
          <PlanNotes notes={plan.notes} kind="rollback" />
          <RenderedChecksPanel checks={plan.renderedChecks ?? null} />
          {plan.targets.length > 0 && <WavesView waves={plan.waves} targets={plan.targets} kind="rollback" />}

          <div className="flex justify-end">
            {viewer.can.deliver.allowed ? (
              <CreateRollbackButton
                rolloutRef={input.ref}
                clusterIds={input.clusterIds ?? null}
                disabled={blocked}
                summary={`Save a plan to roll ${plan.chart.name} back from ${rb.fromVersion} to ${rb.toVersion} on ${plural(plan.targets.length, "cluster")}? Nothing runs until it's approved.${rb.irreversible.length ? ` It can't undo ${plural(rb.irreversible.length, "thing")}: ${rb.irreversible.slice(0, 2).join("; ")}${rb.irreversible.length > 2 ? "; …" : ""}.` : ""}`}
              />
            ) : (
              <p className="text-sm text-muted">{viewer.can.deliver.reason}</p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
