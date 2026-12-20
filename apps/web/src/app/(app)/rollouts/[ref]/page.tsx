import { plural } from "@charthouse/core/format";
import type { RolloutDetail, RolloutPreflight } from "@charthouse/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";

import { RelativeTime } from "@/components/time";
import { PinButton } from "@/components/pin-button";
import { LiveRefresh } from "@/components/realtime";
import { Badge, Initials, PageHeader, Panel, SeverityBadge } from "@/components/ui";
import { isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";
import { PlanSignaturesSection } from "@/components/signatures";

import { CommandList } from "../../fleet/command-list";
import { RolloutActions } from "../action-buttons";
import { buttonsFor } from "../buttons";
import { LiveObjectCheck } from "../live-check";
import { DriverCounts, KindBadge, PlanNotes, RollbackSummary, STATUS_TONE, UpgradePaths, WavesView } from "../plan-view";
import { RollbackLink, rollbackHref } from "../rollback-link";
import { RolloutAutomationForm } from "../../settings/automation/forms";
import { RollbackPlanView } from "../rollback-view";
import { RenderedChecksPanel } from "../rendered-view";
import { MigrationSteps } from "../migration-steps";

type Props = { params: Promise<{ ref: string }> };

export async function generateMetadata({ params }: Props) {
  return { title: `Rollout ${(await params).ref}` };
}
export const dynamic = "force-dynamic";

const when = (iso: string) => <RelativeTime iso={iso} />;

export default async function RolloutPage({ params }: Props) {
  const { ref } = await params;
  let r: RolloutDetail;
  try {
    r = await api().rollouts.get({ ref });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }
  const [viewer, preflight, automation] = await Promise.all([getViewer(), api().rollouts.preflight({ ref }).catch((): RolloutPreflight | null => null), api().automation.rollout({ ref }).catch(() => null)]);
  const healthy = r.targets.filter((t) => t.status === "healthy").length;
  const commands = r.targets.flatMap((t) => t.commands ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const failed = r.targets.filter((t) => t.status === "failed").length;
  const held = r.targets.filter((t) => t.status === "held").length;
  const delivered = r.targets.filter((t) => t.status === "delivered").length;
  const pct = (n: number) => `${(n / Math.max(1, r.targets.length)) * 100}%`;
  // Removals and adoptions have no upgrade paths or rendered checks: their plan is the notes.
  const removal = r.kind === "remove" || r.kind === "adopt";
  const doneWord = r.kind === "remove" ? "removed" : r.kind === "adopt" ? "adopted" : "healthy";

  return (
    <div className="space-y-6">
      {/* Live: this rollout's signals; polls while the stream is down only when it's still in flight. */}
      <LiveRefresh match={{ rollouts: [r.ref] }} poll={r.status !== "done" && r.status !== "aborted"} />
      <PageHeader
        crumbs={[
          { href: "/rollouts", label: "Rollouts" },
          { href: `/rollouts/${r.ref}`, label: r.ref },
        ]}
        title={
          r.kind === "rollback" ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <KindBadge kind={r.kind} />
              <span>
                <Link href={`/charts/${r.chart.id}`} className="hover:text-brass">
                  {r.chart.name}
                </Link>{" "}
                {r.rollback?.fromVersion ?? ""} → <span className="font-mono">{r.toVersion.version}</span> on {plural(r.targets.length, "cluster")}
              </span>
            </span>
          ) : r.kind === "adopt" ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <KindBadge kind={r.kind} />
              <span>
                {r.targets[0]?.release.namespace}/{r.targets[0]?.release.name} ({r.chart.name} {r.toVersion.version}) on {r.targets[0]?.name}
              </span>
            </span>
          ) : removal ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <KindBadge kind={r.kind} />
              <span>
                <Link href={`/charts/${r.chart.id}`} className="hover:text-brass">
                  {r.chart.name}
                </Link>{" "}
                from {r.targets.length} {r.targets.length === 1 ? "cluster" : "clusters"}
              </span>
            </span>
          ) : (
            <span>
              <Link href={`/charts/${r.chart.id}`} className="hover:text-brass">
                {r.chart.name}
              </Link>{" "}
              → <Link href={`/charts/${r.chart.id}/versions/${r.toVersion.id}`} className="font-mono hover:text-brass">{r.toVersion.version}</Link> across {plural(r.targets.length, "cluster")}
            </span>
          )
        }
        subtitle={
          <>
            Slice <span className="text-fg-2">{r.slice}</span> · planned by {r.createdBy.name} · {when(r.createdAt)}
          </>
        }
        actions={
          <>
            <PinButton pin={{ kind: "rollout", id: r.ref, label: `${r.ref} ${r.chart.name}` }} />
            {viewer.canManage && r.rollbackOffer && <RollbackLink href={rollbackHref(r.ref)} toVersion={r.rollbackOffer.toVersion} available={r.rollbackOffer.available} reason={r.rollbackOffer.reason} />}
            <RolloutActions rolloutRef={r.ref} buttons={buttonsFor(r, viewer)} />
          </>
        }
      />

      {r.singleOperator && (
        <div role="alert" className="rounded-lg border border-break/40 bg-break/10 px-4 py-3 text-fg-2">
          <span className="font-semibold text-break">Single-operator mode is on.</span> This plan sends signed commands to helm or managed clusters, and the organization&apos;s only member may approve their own plan: no second person reviews it, and there&apos;s no Git review behind direct drivers. Each such approval needs the password and the cluster names, and is recorded as a single-operator approval. Turn the mode off in Settings → Members once someone else can approve.
        </div>
      )}
      {r.outcome === "done_with_skipped" && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-fg-2">
          <span className="font-semibold text-warn">Done with skipped clusters.</span>{" "}
          {r.skipped.map((s) => `${s.clusters.join(", ")} (wave ${s.wave}, skipped by ${s.by})`).join("; ")} {r.skipped.flatMap((s) => s.clusters).length === 1 ? "never got this change and still runs" : "never got this change and still run"}{" "}
          {r.kind === "remove" ? "the release" : r.skipped.flatMap((s) => s.clusters).length === 1 ? "what it ran before" : "what they ran before"}. Plan another rollout for {r.skipped.flatMap((s) => s.clusters).length === 1 ? "it" : "them"} once {r.skipped.flatMap((s) => s.clusters).length === 1 ? "it's" : "they're"} ready.
        </div>
      )}
      {r.status !== "done" && r.skipped.length > 0 && (
        <div className="rounded-lg border border-line bg-panel px-4 py-3 text-fg-2">
          Skipped so far: {r.skipped.map((s) => `${s.clusters.join(", ")} in wave ${s.wave} by ${s.by}`).join("; ")}. {r.skipped.flatMap((s) => s.clusters).length === 1 ? "It isn't" : "They aren't"} delivered; the rollout will end done with skipped clusters.
        </div>
      )}

      {r.keepCurrent && <KeepCurrentOrigin k={r.keepCurrent} status={r.status} />}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
          <div className="text-xs text-muted">Status</div>
          <div className="mt-1.5">
            <Badge tone={r.outcome === "done_with_skipped" ? "warning" : STATUS_TONE[r.status]} className="text-sm">
              {r.status === "planned" ? "awaiting approval" : r.outcome === "done_with_skipped" ? "done with skipped clusters" : r.status}
            </Badge>
          </div>
        </div>
        <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
          <div className="text-xs text-muted">Progress</div>
          <div className="mt-0.5 text-2xl font-semibold tabular-nums">
            {healthy} <span className="text-sm font-normal text-muted">of {r.targets.length} {doneWord}</span>
          </div>
          <div role="img" aria-label={`${healthy} ${doneWord}, ${delivered} delivered, ${failed} failed, ${held} held`} className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-line">
            <span className="bg-safe" style={{ width: pct(healthy) }} />
            <span className="bg-info" style={{ width: pct(delivered) }} />
            <span className="bg-warn" style={{ width: pct(held) }} />
            <span className="bg-break" style={{ width: pct(failed) }} />
          </div>
        </div>
        <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
          <div className="text-xs text-muted">Wave</div>
          <div className="mt-0.5 text-2xl font-semibold tabular-nums">
            {r.currentWave || "—"} <span className="text-sm font-normal text-muted">of {r.waves.length}</span>
          </div>
          <div className="truncate text-muted">{r.waves.find((w) => w.n === r.currentWave)?.name ?? "not started"}</div>
        </div>
        <div className="rounded-lg border border-line bg-panel px-4 py-3.5">
          <div className="text-xs text-muted">{removal ? "Severity · drivers" : "CRD plan · drivers"}</div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <SeverityBadge severity={r.severity} />
            <DriverCounts targets={r.targets} />
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-start gap-6">
        <div className="min-w-0 flex-[999_1_36rem] space-y-6">
          {removal && <PlanNotes notes={r.notes} kind={r.kind} />}
          {r.rollback && <RollbackSummary rollback={r.rollback} />}
          {!removal && r.kind !== "rollback" && <UpgradePaths paths={r.paths} excluded={r.excluded} notRunning={r.notRunning} toVersion={r.toVersion.version} install={r.install} />}
          {!removal && <RenderedChecksPanel checks={r.renderedChecks} />}
          {!removal && r.kind !== "adopt" && <PlanSignaturesSection section={r.signatures} rolloutRef={r.ref} />}
          {!removal && <MigrationSteps targets={r.targets} live />}
          <WavesView waves={r.waves} targets={r.targets} currentWave={r.currentWave} status={r.status} kind={r.kind} />
          {r.paths.some((p) => p.crds.length > 0) && <LiveObjectCheck preflight={preflight} />}
          <RollbackPlanView rows={r.rollbackPlan} />
          {commands.length > 0 && (
            <Panel title={`Agent commands (${commands.length})`} action={<span className="text-xs text-muted">the spoke agents · signed, single use</span>} flush>
              <CommandList commands={commands} showCluster />
            </Panel>
          )}
        </div>

        <aside className="flex-[1_1_20rem] space-y-6">
          <Panel
            title="Approvals"
            action={
              r.soloApproved ? (
                <span className="text-xs text-safe">Approved by solo-owner approval (stands in for {r.approvalsRequired})</span>
              ) : r.keepCurrent?.decision === "auto" && r.status !== "planned" && r.approvals.length === 0 ? (
                <span className="text-xs text-safe">auto-approved by keep-current (system)</span>
              ) : (
                <span className={`text-xs ${r.approvals.length >= r.approvalsRequired ? "text-safe" : "text-muted"}`}>
                  {r.approvals.length} of {r.approvalsRequired}
                </span>
              )
            }
          >
            <div className="space-y-2.5">
              {r.severity === "breaking" && (
                <p className={r.acknowledged ? "text-fg-2" : "text-break"}>
                  {r.acknowledged ? `Breaking changes acknowledged by ${r.acknowledged.by}.` : "Breaking CRD changes: someone who can approve this plan must acknowledge them before anyone approves."}
                </p>
              )}
              {r.approvals.map((a) => (
                <div key={a.userId} className="flex items-center gap-2">
                  <Initials name={a.name} size="sm" />
                  {a.name}
                  <span className="text-muted">· {when(a.at)}</span>
                </div>
              ))}
              {r.approvals.length === 0 && (r.keepCurrent?.decision === "auto" && r.status !== "planned" ? <p className="text-fg-2">No person approved this rollout: keep-current approved it as a system actor ({r.keepCurrent.reasons.join("; ")}). Waves, bake time, freezes and failures still stop it.</p> : <p className="text-muted">No approvals yet.</p>)}
              {r.soloApproved && <p className="text-fg-2">The organization has one member, so the drafter&apos;s approval completed the plan.</p>}
              {r.directApprovalFloor && <p className="text-fg-2">Direct delivery needs at least one approval: helm and managed clusters have no Git review behind them, so this one approval is their only gate, even where the environment asks for none.</p>}
              <p className="text-xs text-muted">
                Approvers, admins and owners with the role on every target cluster approve; the drafter ({r.createdBy.name}) can&apos;t approve their own plan, except as the organization&apos;s only member (owner): on GitOps clusters as solo-owner approval, on helm/managed clusters only in single-operator mode with their password and the cluster names. Both are recorded in the audit log.
              </p>
            </div>
          </Panel>
          {!removal && <PlanNotes notes={r.notes} kind={r.kind} />}
          {automation && r.status !== "done" && r.status !== "aborted" && (
            <Panel title="Automation">
              <RolloutAutomationForm rolloutRef={r.ref} autoAdvance={automation.autoAdvance} autoStart={automation.autoStart} stoppedReason={automation.stoppedReason} canManage={viewer.canManage} />
            </Panel>
          )}
          <Panel title={r.kind === "adopt" ? "How each driver adopts it" : removal ? "How each driver removes it" : r.kind === "rollback" ? "How each driver rolls back" : "How each driver gets it"}>
            {r.kind === "rollback" ? (
              <ul className="space-y-3 text-fg-2">
                <li>
                  <span className="font-semibold text-fg">Flux, Argo CD</span>
                  <p className="mt-0.5 text-muted">
                    One <code className="font-mono">charthouse/…</code> pull request per GitOps repo and wave restores each cluster&apos;s files as Charthouse delivered them when it last ran {r.toVersion.version} healthy (re-rendered with today&apos;s layers when none are on record). CRDs keep pointing at the newer version&apos;s. Merging deploys; never a commit to the base branch.
                  </p>
                </li>
                <li>
                  <span className="font-semibold text-brass">Helm, Managed</span>
                  <p className="mt-0.5 text-muted">
                    The spoke agent runs a signed, single-use <code className="font-mono">helm rollback</code> to the revision that ran {r.toVersion.version} (its values as they were), or <code className="font-mono">helm upgrade --skip-crds</code> back to it when no revision is on record. Only on clusters opted into direct apply. helm rollback doesn&apos;t revert CRDs.
                  </p>
                </li>
              </ul>
            ) : r.kind === "adopt" ? (
              <ul className="space-y-3 text-fg-2">
                <li>
                  <span className="font-semibold text-fg">Flux</span>
                  <p className="mt-0.5 text-muted">
                    A <code className="font-mono">charthouse/…</code> pull request moves the HelmRelease, word for word, under Charthouse&apos;s path and removes it from where it was, in the same change. When the Kustomization that applies it today prunes, a first PR adds the prune guard and the move waits for the agent to report it live. Done when the agent reports it applied by Charthouse&apos;s Kustomization.
                  </p>
                </li>
                <li>
                  <span className="font-semibold text-fg">Argo CD</span>
                  <p className="mt-0.5 text-muted">
                    A <code className="font-mono">charthouse/…</code> pull request moves the Application, word for word, under Charthouse&apos;s path and removes it from where it was, in the same change. Done when the agent reports it applied by Charthouse&apos;s app-of-apps; its name, project, destination and sync policy are kept on every later upgrade.
                  </p>
                </li>
                <li>
                  <span className="font-semibold text-brass">Helm, Managed</span>
                  <p className="mt-0.5 text-muted">Ownership is recorded; nothing is sent to the cluster.</p>
                </li>
              </ul>
            ) : removal ? (
              <ul className="space-y-3 text-fg-2">
                <li>
                  <span className="font-semibold text-fg">Flux, Argo CD</span>
                  <p className="mt-0.5 text-muted">
                    Each wave becomes one <code className="font-mono">charthouse/…</code> pull request per GitOps repo deleting each cluster&apos;s files for the chart (and its Flux index
                    entry); shared version bases stay while another cluster uses them. Merging removes the release; it&apos;s done once the agent stops reporting it.
                  </p>
                </li>
                <li>
                  <span className="font-semibold text-brass">Helm, Managed</span>
                  <p className="mt-0.5 text-muted">
                    The spoke agent runs a signed, single-use <code className="font-mono">helm uninstall --wait</code> (hooks run), only on clusters opted into direct apply. CRDs stay.
                  </p>
                </li>
              </ul>
            ) : (
            <ul className="space-y-3 text-fg-2">
              <li>
                <span className="font-semibold text-fg">Flux, Argo CD</span>
                <p className="mt-0.5 text-muted">
                  Each wave becomes one <code className="font-mono">charthouse/…</code> branch and pull request per GitOps repo: the version&apos;s CRDs (applied first) and each cluster&apos;s release
                  (Flux: the release base and overlay; Argo CD: the Application and its value files). Never a commit to the base branch. Merging deploys (Argo CD with manual sync: once a person syncs);
                  health comes from the agent, and an Argo CD target is healthy only when Argo CD reports it Synced at the new version and Healthy.
                </p>
              </li>
              <li>
                <span className="font-semibold text-brass">Helm, Managed</span>
                <p className="mt-0.5 text-muted">
                  Applied by the spoke agent with Ed25519-signed, single-use commands, only on clusters an owner or admin opted in (direct apply, and separately apply CRDs). CRDs are
                  server-side applied first, then <code className="font-mono">helm upgrade --install --skip-crds</code> with rollback on failure. Clusters not opted in are held with the
                  reason.
                </p>
              </li>
            </ul>
            )}
          </Panel>
          <Panel title="Activity">
            <ul className="space-y-2.5 text-fg-2">
              {r.events.map((e, i) => (
                <li key={i}>
                  <span className={e.tone === "breaking" ? "text-break" : e.tone === "safe" ? "text-safe" : ""}>{e.message}</span>
                  <span className="text-muted">
                    {" "}
                    · {e.actor} · {when(e.at)}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>
        </aside>
      </div>
    </div>
  );
}

type KeepOrigin = NonNullable<Awaited<ReturnType<ReturnType<typeof api>["rollouts"]["get"]>>["keepCurrent"]>;

/** How keep-current started this rollout: the trigger, why it was auto-approved (or proposed), what it skipped and left alone. */
function KeepCurrentOrigin({ k, status }: { k: KeepOrigin; status: string }) {
  const pinned = k.images.flatMap((i) => i.pinned.map((p) => `${i.cluster} ${p.path}=${p.value} (new default ${p.newDefault})`));
  const moved = k.images.flatMap((i) => i.updates.map((u) => `${i.cluster} ${u.path} ${u.from} → ${u.to}`));
  const automation = k.images.filter((i) => i.automation);
  return (
    <section aria-label="Keep current" className="rounded-lg border border-info/40 bg-info/5 px-4 py-3 text-sm">
      <p className="font-medium text-fg">Started by keep-current: {k.triggerText}</p>
      <p className="mt-1 text-fg-2">
        {k.decision === "auto" ? (status === "planned" ? "Auto-start: " : "Auto-approved by the keep-current system actor (not a person): ") : `Proposed: waits for approval (${k.mode === "auto" ? "falls back from Auto-start: " : ""}`}
        {k.reasons.join("; ")}
        {k.decision === "auto" ? "" : ")"}. {k.environment}, follow {k.follow === "patch" ? "patch only" : k.follow === "minor" ? "patch and minor" : "any version"}.
        {k.autoMerge ? ` ${k.environment} merges keep-current PRs once the forge reports the required checks passing.` : " Its pull requests wait for review."}
      </p>
      <ul className="mt-1.5 space-y-0.5 text-xs text-muted">
        {k.skipped.length > 0 && <li>Skipped: {k.skipped.map((x) => `${x.cluster} (${x.reason})`).join("; ")}</li>}
        {moved.length > 0 && <li>Image overrides moved to the new defaults: {moved.join(", ")}</li>}
        {pinned.length > 0 && <li className="text-warn">Pinned image overrides left alone: {pinned.join(", ")}</li>}
        {automation.length > 0 && <li>Moves only the chart on {automation.map((i) => `${i.cluster} (images by ${i.automation === "flux" ? "Flux image automation" : "Argo CD Image Updater"})`).join(", ")}</li>}
      </ul>
    </section>
  );
}
