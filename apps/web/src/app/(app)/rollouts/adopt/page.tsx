import type { AdoptionFile, AdoptionImageAutomation, AdoptionImageChoice, AdoptionPlan } from "@charthouse/contracts";
import { lineDiff } from "@charthouse/core/adoption";
import { importHref } from "@charthouse/core/import-prefill";
import type { Metadata } from "next";
import Link from "next/link";

import { DriverBadge } from "@/components/fleet";
import { Badge, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { CreateAdoptionButton } from "../action-buttons";

export const metadata: Metadata = { title: "Adopt a release" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ cluster?: string; ns?: string; name?: string; managedBy?: string; images?: string }> };
const MANAGED = ["helm", "flux", "argocd"] as const;
const IMAGE_CHOICES = ["update-path", "hand-over"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One file of the PR as a line diff (context lines folded down to 3 around each change). */
function FileDiff({ f }: { f: AdoptionFile }) {
  const lines = lineDiff(f.before, f.after);
  const near = (i: number) => lines.slice(Math.max(0, i - 3), i + 4).some((l) => l.kind !== " ");
  const what = f.before === null ? "added" : f.after === null ? "deleted" : "changed";
  let skipped = false;
  return (
    <section className="overflow-hidden rounded-lg border border-line">
      <header className="flex flex-wrap items-center gap-2 border-b border-line bg-panel-2 px-3 py-2 text-sm">
        <span className="min-w-0 break-all font-mono text-[13px]">{f.path}</span>
        <Badge tone={what === "deleted" ? "breaking" : what === "added" ? "safe" : "muted"}>{what}</Badge>
        <span className="w-full text-xs text-muted">{f.note}</span>
      </header>
      <pre className="overflow-x-auto py-1 font-mono text-[12px] leading-5">
        {lines.map((l, i) => {
          if (l.kind === " " && !near(i)) {
            if (skipped) return null;
            skipped = true;
            return (
              <div key={i} className="px-3 text-muted">
                ⋯
              </div>
            );
          }
          skipped = false;
          return (
            <div key={i} className={`px-3 ${l.kind === "+" ? "bg-safe/10 text-safe" : l.kind === "-" ? "bg-break/10 text-break" : ""}`}>
              <span aria-hidden="true" className="mr-2 select-none text-muted">
                {l.kind}
              </span>
              <span className="sr-only">{l.kind === "+" ? "added: " : l.kind === "-" ? "removed: " : ""}</span>
              {l.text}
            </div>
          );
        })}
      </pre>
    </section>
  );
}

/**
 * Flux: the moved HelmRelease would leave the path of the ImageUpdateAutomation that advances its tags. A warning
 * step with the two ways out; the chosen one shapes the move PR below (links re-plan with ?images=…).
 */
function ImageAutomationStep({ step, hrefFor }: { step: AdoptionImageAutomation; hrefFor: (c: AdoptionImageChoice) => string }) {
  const u = step.updatePath;
  const choices: { id: AdoptionImageChoice; title: string; body: string; disabled?: string }[] = [
    {
      id: "update-path",
      title: `Change ${step.automation}'s update.path in the move PR`,
      body: u.available ? `${u.file}: update.path ${u.from} → ${u.to}. ${u.note}` : "",
      disabled: u.available ? undefined : u.reason,
    },
    {
      id: "hand-over",
      title: "Hand the images over to Charthouse",
      body: `Keep-current moves the image tags from then on. The move removes the $imagepolicy markers in Charthouse's files; ${step.automation} and the ImagePolicies (${step.handOver.policies.join(", ")}) stay until you delete them. Recorded when the move is delivered.`,
    },
  ];
  return (
    <section role="alert" aria-labelledby="image-automation-title" className="space-y-3 rounded-lg border border-warn/40 bg-warn/5 px-4 py-3">
      <div className="space-y-1">
        <h2 id="image-automation-title" className="font-medium text-warn">
          Image tags would stop advancing after the move
        </h2>
        <p className="text-sm">{step.warning}</p>
      </div>
      <ul className="grid gap-2 md:grid-cols-2" aria-label="How to keep the images advancing">
        {choices.map((c) => {
          const on = step.choice === c.id;
          const inner = (
            <>
              <span className="flex items-start gap-2 font-medium">
                <span aria-hidden="true" className={`mt-1 inline-block size-3 shrink-0 rounded-full border ${on ? "border-brass bg-brass" : "border-line-strong"}`} />
                <span className="min-w-0 break-words">{c.title}</span>
                {c.id === "update-path" && u.available && <Badge tone="safe">default</Badge>}
              </span>
              <span className="mt-1 block pl-5 text-fg-2">{c.disabled ?? c.body}</span>
            </>
          );
          const box = `block h-full rounded-md border px-3 py-2 text-sm ${on ? "border-brass bg-panel" : "border-line bg-panel/60"}`;
          return (
            <li key={c.id}>
              {c.disabled ? (
                <div className={`${box} opacity-70`} aria-disabled="true">
                  {inner}
                </div>
              ) : (
                <Link href={hrefFor(c.id)} scroll={false} aria-current={on ? "true" : undefined} className={`${box} hover:bg-hover`}>
                  {inner}
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default async function AdoptPage({ searchParams }: Props) {
  const q = await searchParams;
  const managedBy = MANAGED.find((m) => m === q.managedBy);
  const images = IMAGE_CHOICES.find((c) => c === q.images);
  const input = q.cluster && UUID.test(q.cluster) && q.ns && q.name && managedBy ? { clusterId: q.cluster, namespace: q.ns, name: q.name, managedBy, ...(images ? { images } : {}) } : null;
  const hrefFor = (c: AdoptionImageChoice) => `/rollouts/adopt?${new URLSearchParams({ cluster: q.cluster ?? "", ns: q.ns ?? "", name: q.name ?? "", managedBy: q.managedBy ?? "", images: c })}`;
  let plan: AdoptionPlan | null = null;
  let error: string | null = null;
  if (!input) error = "That adoption link is missing the cluster, namespace, release name or controller. Open it from the release's panel.";
  // The API allows owners and admins only (planning reads the GitOps repo with the organization's credentials) and says so.
  else {
    try {
      plan = await api().adoption.plan(input);
    } catch (err) {
      error = errorMessage(err);
    }
  }
  const r = plan?.release;
  const object = r?.managedBy === "flux" ? "HelmRelease" : r?.managedBy === "argocd" ? "Application" : "release";

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/rollouts", label: "Rollouts" },
          { href: "/rollouts/adopt", label: "Adopt a release" },
        ]}
        title={r ? `Adopt ${r.name} into Charthouse` : "Adopt a release"}
        subtitle="Charthouse takes over delivering a running release without changing it: same name, namespace, chart and values. Then it can be upgraded and removed here. An adoption is a rollout: it needs approval before anything is proposed."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {plan && r && input && (
        <>
          <Panel title="The release">
            <dl className="grid grid-cols-[9rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
              <dt className="text-muted">Cluster</dt>
              <dd className="flex items-center gap-2">
                <Link href={`/fleet/${r.clusterId}?tab=releases`} className="font-mono hover:text-brass">
                  {r.cluster}
                </Link>
                <DriverBadge driver={r.driver} />
              </dd>
              <dt className="text-muted">Release</dt>
              <dd className="font-mono">
                {r.namespace}/{r.name}
              </dd>
              <dt className="text-muted">Chart</dt>
              <dd className="font-mono">
                {plan.chart ? (
                  <Link href={`/charts/${plan.chart.id}`} className="hover:text-brass">
                    {r.chart} {r.version}
                  </Link>
                ) : (
                  `${r.chart} ${r.version}`
                )}
              </dd>
              <dt className="text-muted">How</dt>
              <dd>
                {plan.method === "record"
                  ? "Ownership is recorded. Nothing is sent to the cluster."
                  : plan.steps === 2
                    ? `Two pull requests to ${plan.repo?.name}: the prune guard, then the move.`
                    : `One pull request to ${plan.repo?.name}: the move and the removal from the old place together.`}
              </dd>
              {plan.source && (
                <>
                  <dt className="text-muted">Defined now in</dt>
                  <dd className="break-all font-mono text-[13px]">{plan.source.path}</dd>
                </>
              )}
              <dt className="text-muted">Approvals</dt>
              <dd>{plan.approvalsRequired} besides the person who saves the plan (in a one-member organization, the owner&apos;s own approval stands in)</dd>
            </dl>
          </Panel>

          {plan.refusals.length > 0 && (
            <div role="alert" className="space-y-2 rounded-lg border border-break/40 bg-break/5 px-4 py-3">
              <p className="font-medium text-break">Charthouse won&apos;t adopt this release as it is</p>
              <ul className="list-disc space-y-1.5 pl-5 text-sm">
                {plan.refusals.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
              {!plan.chart && (
                <Link href={importHref({ chart: r.chart, version: r.version })} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 text-sm font-medium hover:bg-hover">
                  Import {r.chart} {r.version}…
                </Link>
              )}
            </div>
          )}
          {plan.blockedBy.length > 0 && <ErrorNotice>Blocked by policy: {plan.blockedBy.join("; ")}</ErrorNotice>}
          {plan.imageAutomation && <ImageAutomationStep step={plan.imageAutomation} hrefFor={hrefFor} />}

          <Panel title="Stays identical">
            <ul className="space-y-1 text-sm">
              {plan.identical.map((x) => (
                <li key={x} className="flex gap-2">
                  <span aria-hidden="true" className="text-safe">
                    ✓
                  </span>
                  {x}
                </li>
              ))}
            </ul>
          </Panel>

          <Panel title="What to know">
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-fg-2">
              {plan.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </Panel>

          {plan.files.length > 0 && (
            <Panel title={plan.steps === 2 ? "Pull request 1: the prune guard" : "The pull request"}>
              <div className="space-y-3">
                {plan.files.map((f) => (
                  <FileDiff key={f.path} f={f} />
                ))}
              </div>
            </Panel>
          )}
          {plan.moveFiles.length > 0 && (
            <Panel title="Pull request 2: the move (proposed once the guard is live)">
              <div className="space-y-3">
                {plan.moveFiles.map((f) => (
                  <FileDiff key={f.path} f={f} />
                ))}
              </div>
            </Panel>
          )}

          <div className="flex justify-end">
            <CreateAdoptionButton
              input={plan.imageAutomation ? { ...input, images: plan.imageAutomation.choice } : input}
              disabled={plan.refusals.length > 0 || plan.blockedBy.length > 0}
              label="Save adoption plan for approval"
              summary={`Save a plan to adopt ${r.namespace}/${r.name} on ${r.cluster}? Nothing is proposed until ${plan.approvalsRequired === 1 ? "it's approved" : `${plan.approvalsRequired} people approve it`}; the ${object} keeps its name, namespace, chart and values.${plan.imageAutomation ? (plan.imageAutomation.choice === "update-path" ? ` The move also changes ${plan.imageAutomation.automation}'s update.path.` : " Its images are handed over to Charthouse with the move.") : ""}`}
            />
          </div>
        </>
      )}
    </div>
  );
}
