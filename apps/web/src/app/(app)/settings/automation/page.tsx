import type { ChartSummary } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";

import { Badge, ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { RelativeTime } from "@/components/time";
import { AutoPublishForm, JobControls, SourceForm } from "./forms";

export const metadata: Metadata = { title: "Automation" };
export const dynamic = "force-dynamic";

type Overview = Awaited<ReturnType<ReturnType<typeof api>["automation"]["overview"]>>;

const OUTCOME = { done: "safe", skipped: "warning", failed: "breaking" } as const;
const SOURCE_KIND = { helm_repo: "Helm repo", oci: "OCI", git: "Git" } as const;

const every = (s: number) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);

export default async function AutomationPage() {
  const viewer = await getViewer();
  let overview: Overview = { jobs: [], sources: [], rollouts: [], log: [] };
  let authored: (ChartSummary & { autoPublish: string[] })[] = [];
  let registries: { id: string; name: string }[] = [];
  let error: string | null = null;
  try {
    const client = api();
    const [o, charts, regs] = await Promise.all([client.automation.overview(), client.charts.list({ includeArchived: false }), client.registries.list()]);
    overview = o;
    registries = regs.map((r) => ({ id: r.id, name: r.name }));
    authored = await Promise.all(charts.filter((c) => !c.source).map(async (c) => ({ ...c, autoPublish: (await client.automation.chart({ chartId: c.id })).autoPublishRegistryIds })));
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Automation"
        subtitle="Deterministic rules Charthouse runs on a schedule. Automation never approves a rollout and never works around policies, approvals, locks or freezes; everything it does is logged below with its rule, as the actor “automation”."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      <Panel title="Jobs" flush>
        {overview.jobs.length === 0 ? (
          <p className="p-4 text-muted">No jobs have registered. The API runs them unless it was started with JOBS=off.</p>
        ) : (
          <Table head={["Job", "Every", "Last run", "Next run", ""]} minWidth={860}>
            {overview.jobs.map((j) => (
              <tr key={j.name} className="align-top">
                <td>
                  <div className="font-medium">
                    <span className="font-mono">{j.name}</span> {!j.enabled && <Badge>off</Badge>}
                  </div>
                  <div className="max-w-md text-xs text-muted">{j.description}</div>
                </td>
                <td className="whitespace-nowrap">{every(j.intervalSeconds)}</td>
                <td className="text-xs">
                  {j.lastFinishedAt ? (
                    <>
                      <Badge tone={j.lastStatus === "failed" ? "breaking" : "safe"}>{j.lastStatus}</Badge> <RelativeTime iso={j.lastFinishedAt} />
                      {j.lastMessage && <div className={`mt-1 max-w-xs ${j.lastStatus === "failed" ? "text-break" : "text-muted"}`}>{j.lastMessage}</div>}
                    </>
                  ) : (
                    <span className="text-muted">not yet</span>
                  )}
                </td>
                <td className="whitespace-nowrap text-xs">{j.enabled ? <RelativeTime iso={j.nextRunAt} /> : <span className="text-muted">off{j.updatedBy ? ` (${j.updatedBy})` : ""}</span>}</td>
                <td className="text-right">{viewer.canManage && <JobControls name={j.name} enabled={j.enabled} />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      <Panel title={`Rollouts on auto-advance (${overview.rollouts.length})`} flush>
        {overview.rollouts.length === 0 ? (
          <p className="p-4 text-muted">None. Turn auto-advance on from a rollout&apos;s page.</p>
        ) : (
          <Table head={["Rollout", "Status", "Auto-start", "Set by"]} minWidth={640}>
            {overview.rollouts.map((r) => (
              <tr key={r.ref} className="align-top">
                <td>
                  <Link href={`/rollouts/${r.ref}`} className="font-mono text-brass hover:underline">
                    {r.ref}
                  </Link>{" "}
                  {r.chart} → {r.version}
                  {r.stoppedReason && <div className="text-xs text-break">Stopped: {r.stoppedReason}</div>}
                </td>
                <td>{r.status}</td>
                <td>{r.autoStart ? "yes" : "no"}</td>
                <td>{r.updatedBy}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      <Panel title="Source sync (Helm repos, OCI registries and Git)" flush>
        {overview.sources.length === 0 ? (
          <p className="p-4 text-muted">No charts imported from Helm repos, OCI registries or Git yet.</p>
        ) : (
          <Table head={["Source", "Last sync", "Settings"]} minWidth={860}>
            {overview.sources.map((s) => (
              <tr key={s.id} className="align-top">
                <td className="max-w-md">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all font-medium">{s.git ? s.url.replace(/^https:\/\//, "") : s.name}</span>
                    <Badge tone="muted">{SOURCE_KIND[s.kind]}</Badge>
                  </div>
                  {s.git && (
                    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                      <dt className="text-muted">Ref</dt>
                      <dd className="font-mono">{s.git.ref}</dd>
                      <dt className="text-muted">Path</dt>
                      <dd className="break-all font-mono">{s.git.path || "/"}</dd>
                      <dt className="text-muted">Last commit</dt>
                      <dd className="font-mono">{s.git.lastCommit ? s.git.lastCommit.slice(0, 12) : <span className="text-muted">none yet</span>}</dd>
                      <dt className="text-muted">Access</dt>
                      <dd>{s.git.auth === "app" ? "GitHub App" : s.git.auth === "token" ? <>token secret <span className="font-mono">{s.credentialsRef}</span></> : "public"}</dd>
                    </dl>
                  )}
                  {!s.git && s.credentialsRef && (
                    <div className="mt-0.5 text-xs text-muted">
                      credentials: secret <span className="font-mono">{s.credentialsRef}</span>
                    </div>
                  )}
                  <div className="mt-0.5 text-xs text-muted">{s.charts.join(", ") || "no charts"}</div>
                </td>
                <td className="text-xs">
                  {s.lastRunAt ? <RelativeTime iso={s.lastRunAt} /> : <span className="text-muted">never</span>}
                  {s.lastResult && <div className="text-muted">{s.lastResult}</div>}
                  {s.lastError && <div className="max-w-xs text-break">{s.lastError}</div>}
                </td>
                <td>{viewer.canManage ? <SourceForm source={s} /> : <span className="text-xs">{s.enabled ? `every ${every(s.intervalMinutes * 60)}${s.versionRange ? `, ${s.versionRange}` : ""}` : "off"}</span>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      <Panel title="Auto-publish (authored charts)" flush>
        {authored.length === 0 ? (
          <p className="p-4 text-muted">No charts authored in Charthouse.</p>
        ) : registries.length === 0 ? (
          <p className="p-4 text-muted">
            Add a <Link href="/settings/registries" className="text-brass hover:underline">registry</Link> first.
          </p>
        ) : (
          <Table head={["Chart", "Push every published version to"]} minWidth={640}>
            {authored.map((c) => (
              <tr key={c.id}>
                <td className="font-medium">{c.name}</td>
                <td>{viewer.canManage ? <AutoPublishForm chartId={c.id} registries={registries} selected={c.autoPublish} /> : registries.filter((r) => c.autoPublish.includes(r.id)).map((r) => r.name).join(", ") || <span className="text-muted">none</span>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      <Panel title="Recent automated actions" flush>
        {overview.log.length === 0 ? (
          <p className="p-4 text-muted">Nothing yet.</p>
        ) : (
          <Table head={["", "Rule", "Subject", "What happened", "When"]} minWidth={860}>
            {overview.log.map((l) => (
              <tr key={l.id} className="align-top">
                <td>
                  <Badge tone={OUTCOME[l.outcome]}>{l.outcome}</Badge>
                </td>
                <td className="font-mono text-xs">{l.rule}</td>
                <td>{l.subject}</td>
                <td className="text-sm">{l.message}</td>
                <td className="whitespace-nowrap text-xs">
                  <RelativeTime iso={l.at} />
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
  );
}
