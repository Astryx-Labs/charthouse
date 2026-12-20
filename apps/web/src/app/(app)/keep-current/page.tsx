import type { KeepCurrentOverview } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import type { Metadata } from "next";
import Link from "next/link";

import { LiveRefresh } from "@/components/realtime";
import { Button, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { navCrumbs } from "@/lib/nav";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { gateText } from "./gate";
import { KeepTable } from "./keep-table";

export const metadata: Metadata = { title: "Keep current" };
export const dynamic = "force-dynamic";

export default async function KeepCurrentPage() {
  let data: KeepCurrentOverview | null = null;
  let error: string | null = null;
  const [viewer] = await Promise.all([
    getViewer(),
    api()
      .keepCurrent.list({})
      .then(
        (d) => void (data = d),
        (err: unknown) => void (error = errorMessage(err)),
      ),
  ]);
  const d = data as KeepCurrentOverview | null;
  const automated = d?.rows.filter((r) => r.imageAutomation.some((a) => a.owner !== "charthouse")) ?? [];
  const notAdopted = d?.rows.filter((r) => r.notDelivered > 0) ?? [];

  return (
    <div className="space-y-5">
      <LiveRefresh match={{ rollouts: true, clusters: true }} />
      <PageHeader
        crumbs={navCrumbs("/keep-current")}
        title="Keep current"
        subtitle="When a new chart version reaches the catalog, Charthouse plans the rollout for every cluster that runs it, under each environment's rules. One version carries templates and images together, on every driver."
        actions={<Button href="/settings/environments">Environment rules</Button>}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {d && (
        <>
          {(automated.length > 0 || notAdopted.length > 0) && (
            <div className="rounded-md border border-info/40 bg-info/5 px-4 py-3 text-sm text-fg-2">
              {automated.length > 0 && (
                <p>
                  <span className="font-medium text-fg">{plural(automated.length, "chart")} follow new images through image automation</span> while their charts stay where they are ({automated.map((r) => `${r.chart} in ${r.environment}${r.running.length ? ` runs chart ${r.running.join(", ")}` : ""}${r.runningImages.length ? ` with images ${r.runningImages.join(", ")}` : ""}`).join("; ")}). Keep-current replaces that with one versioned path Charthouse can show, gate and roll back, for Flux, Argo CD, Helm and the agent alike: adopt the release and hand its images over from the cluster&apos;s release panel.
                </p>
              )}
              {notAdopted.length > 0 && automated.length === 0 && (
                <p>
                  {plural(notAdopted.length, "chart and environment")} {notAdopted.length === 1 ? "has" : "have"} releases a repo Charthouse doesn&apos;t own delivers. Keep-current skips those until they&apos;re adopted (the cluster&apos;s release panel: Adopt and keep current).
                </p>
              )}
            </div>
          )}
          <section aria-label="Policy per chart and environment" className="space-y-2">
            {d.rows.length === 0 ? (
              <Panel>
                <p className="text-muted">
                  No application chart runs in an environment yet.{" "}
                  <Link href="/charts/import" className="text-brass hover:underline">
                    Import a chart
                  </Link>{" "}
                  and deploy it, or register clusters with an environment.
                </p>
              </Panel>
            ) : (
              <KeepTable rows={d.rows} environments={d.environments} canManage={viewer.canManage} />
            )}
            {d.notDeployed.length > 0 && <p className="text-xs text-muted">Not deployed anywhere: {d.notDeployed.map((c) => `${c.chart}${c.latest ? ` ${c.latest}` : ""}`).join(", ")}.</p>}
            <p className="text-xs text-muted">
              Off: nothing happens. Propose: a planned rollout waits for approval. Auto-start: approved automatically by the keep-current system actor, then started; waves, bake time, freezes and scan policies still apply and still stop it. Auto-start isn&apos;t available for Argo CD, Helm or managed clusters yet: plans that include them are proposed.
            </p>
          </section>
          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="Environment rules used">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                {d.environments.map((e) => (
                  <div key={e.name} className="contents">
                    <dt className="font-mono">{e.name}</dt>
                    <dd className="text-fg-2">{gateText(e)}</dd>
                  </div>
                ))}
                <dt className="text-muted">Auto-start allowed</dt>
                <dd className="text-fg-2">Only for non-breaking versions with no CRD changes and a passing scan policy</dd>
                <dt className="text-muted">Argo CD clusters</dt>
                <dd className="text-fg-2">Auto-start and auto-merge aren&apos;t available for Argo CD clusters yet (Charthouse can&apos;t tell a merged PR from a synced one there): their plans are proposed and their PRs wait for review</dd>
                <dt className="text-muted">Helm and managed clusters</dt>
                <dd className="text-fg-2">Always proposed: a person approves, since there&apos;s no Git review behind direct drivers</dd>
                <dt className="text-muted">Held clusters</dt>
                <dd className="text-fg-2">An auto-started rollout stops at a wave with held clusters instead of moving on</dd>
                <dt className="text-muted">Breaking or CRD changes</dt>
                <dd className="text-fg-2">Always Propose, whatever the mode</dd>
                <dt className="text-muted">Merging PRs</dt>
                <dd className="text-fg-2">Keep-current PRs wait for review unless the environment allows auto-merge (then only once the forge reports the required checks passing)</dd>
              </dl>
            </Panel>
            <Panel title="Follow">
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="text-muted">Patch only</dt>
                <dd className="text-fg-2">the same major.minor (0.99.x stays on 0.99)</dd>
                <dt className="text-muted">Patch and minor</dt>
                <dd className="text-fg-2">up to the next major</dd>
                <dt className="text-muted">Any</dt>
                <dd className="text-fg-2">every newer stable version</dd>
                <dt className="text-muted">Prereleases</dt>
                <dd className="text-fg-2">never, unless the version a cluster runs is a prerelease of the same release</dd>
                <dt className="text-muted">Skipped versions</dt>
                <dd className="text-fg-2">a newer version replaces a pending keep-current plan instead of queueing</dd>
                <dt className="text-muted">Who it plans for</dt>
                <dd className="text-fg-2">clusters whose release Charthouse delivers (its own or adopted); the others are listed as skipped: adopt first</dd>
              </dl>
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
