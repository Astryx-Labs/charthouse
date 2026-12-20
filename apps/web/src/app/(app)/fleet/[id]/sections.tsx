/**
 * The cluster page's server-rendered sections: summary tiles, Needs attention,
 * the side column (facts, recent rollouts, activity), the Rollouts and
 * Activity tabs, the CRD coverage banner and the Settings tab.
 */
import type { ClusterDetail, DirectDelivery } from "@charthouse/contracts";
import { CVE_COUNT_HINT } from "@charthouse/core/cve-counts";
import { plural } from "@charthouse/core/format";
import Link from "next/link";
import type { ReactNode } from "react";

import { AgentVersion } from "@/components/agent-version";
import { DRIVER_LABEL, isDirect, LastSeen } from "@/components/fleet";
import { RelativeTime } from "@/components/time";
import { Tooltip } from "@/components/tooltip";
import { Badge, Table } from "@/components/ui";

import { Card, linkCls } from "../../overview-sections";
import { AssignRepo } from "../../settings/gitops/repo-forms";
import { KindBadge, STATUS_TONE, TARGET_TONE } from "../../rollouts/plan-view";
import { releaseKey } from "./cluster-util";
import { DirectDeliveryPanel, StorageMigrationPanel } from "./direct-delivery";
import { RotateToken } from "./rotate-token";
import { AddLabel, ArgoSettingsForm, ChangeDriver, CheckRepoAccess, DeregisterCluster, EditPlacement, RemoveLabel } from "./settings-forms";
import { describeArgoSettings } from "@charthouse/core/argocd";
import { importBatchHref } from "@charthouse/core/import-prefill";

type C = ClusterDetail;
/** Rollout statuses that still hold the cluster (core/locks ACTIVE_STATUSES). */
const ACTIVE_ROLLOUT = new Set(["planned", "approved", "running", "paused"]);

const n = (v: number) => v.toLocaleString("en-US");
export const driverLabel = (c: C) => `${DRIVER_LABEL[c.driver]} (${isDirect(c.driver) ? "direct" : "GitOps"})`;
const NOT_SEEN_MS = 60 * 60 * 1000;
export const agentState = (c: C): "never" | "stale" | "ok" => (!c.lastSeenAt ? "never" : Date.now() - new Date(c.lastSeenAt).getTime() > NOT_SEEN_MS ? "stale" : "ok");

export function AgentDot({ c }: { c: C }) {
  const s = agentState(c);
  return <span aria-hidden="true" className={`inline-block size-2 rounded-full ${s === "ok" ? "bg-safe" : s === "stale" ? "bg-warn" : "bg-muted"}`} />;
}

// ─── Overview: tiles ───────────────────────────────────────────────────────

/** `hint`: what the number counts, in our Tooltip on hover or focus of the tile. */
function Tile({ label, value, sub, href, tone, hint }: { label: string; value: ReactNode; sub: ReactNode; href?: string; tone?: "breaking" | "warning"; hint?: string }) {
  const toneCls = tone === "breaking" ? "border-break/40 bg-break/5" : tone === "warning" ? "border-warn/40 bg-warn/5" : "border-line bg-panel";
  const body = (
    <>
      <div className="text-xs font-medium text-muted">{label}</div>
      <div className={`mt-1 text-2xl font-semibold tabular-nums ${tone === "breaking" ? "text-break" : tone === "warning" ? "text-warn" : ""}`}>{value}</div>
      <div className="mt-0.5 text-xs text-muted">{sub}</div>
    </>
  );
  const tile = href ? (
    <Link href={href} className={`block rounded-lg border px-4 py-3 hover:border-brass/60 ${toneCls}`}>
      {body}
    </Link>
  ) : (
    <div className={`rounded-lg border px-4 py-3 ${toneCls}`}>{body}</div>
  );
  return hint ? (
    <Tooltip fromServer label={hint} side="bottom" wrap>
      {tile}
    </Tooltip>
  ) : (
    tile
  );
}

export function SummaryTiles({ c, tabHref }: { c: C; tabHref: (tab: string, q?: Record<string, string>) => string }) {
  const rels = c.releases;
  const degraded = rels.filter((r) => r.health.state === "degraded").length;
  const progressing = rels.filter((r) => r.health.state === "progressing").length;
  const restarts = rels.reduce((s, r) => s + (r.health.workloads?.restarts ?? 0), 0);
  const by = { charthouse: 0, gitops: 0, outside: 0 };
  for (const r of rels) by[r.deliveredBy.kind]++;
  const notInCatalog = new Set(rels.filter((r) => !r.catalog).map((r) => r.chart)).size;
  const drift = c.drift.ahead + c.drift.modified + c.drift.behind;
  const health = degraded || progressing ? [degraded && `${n(degraded)} degraded`, progressing && `${n(progressing)} progressing`].filter(Boolean).join(" · ") : rels.length ? "all healthy" : "none reported";
  const v = c.vulnerabilities;
  return (
    <div className={`grid gap-3 sm:grid-cols-2 ${v ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}>
      <Tile label="Releases" value={n(rels.length)} sub={`${health}${restarts ? ` · ${plural(restarts, "restart")}` : ""}`} href={tabHref("releases")} tone={degraded ? "breaking" : undefined} />
      <Tile
        label="Delivered by Charthouse"
        value={
          <>
            {n(by.charthouse)} <span className="text-base font-normal text-muted">of {n(rels.length)}</span>
          </>
        }
        sub={`${n(by.gitops)} from the repo, ${n(by.outside)} outside Git`}
      />
      <Tile label="Upgrades available" value={n(c.releasesBehind)} sub={notInCatalog ? `${plural(notInCatalog, "chart")} not in the catalog` : "every chart is in the catalog"} tone={c.releasesBehind ? "warning" : undefined} />
      <Tile label="CRDs" value={n(c.crds.length)} sub={`${n(drift)} drift · ${n(c.drift.untracked)} untracked`} href={tabHref("crds")} tone={c.drift.ahead + c.drift.modified ? "breaking" : c.drift.behind ? "warning" : undefined} />
      {v && (
        <Tile
          label="Vulnerabilities"
          value={
            <>
              {n(v.critical)} <span className="text-base font-normal text-muted">critical</span>
            </>
          }
          sub={`unique CVEs${v.kev ? ` · ${n(v.kev)} known exploited` : ""} · in running images (${plural(v.releasesScanned, "release")} scanned)`}
          hint={CVE_COUNT_HINT.cluster}
          href={`/vulnerabilities?cluster=${c.id}`}
          tone={v.kev || v.critical ? "breaking" : undefined}
        />
      )}
    </div>
  );
}

// ─── Overview: needs attention ─────────────────────────────────────────────

const KIND_LABEL: Record<C["attention"][number]["kind"], string> = { coverage: "Coverage", stability: "Stability", security: "Security", drift: "Drift", agent: "Agent" };
const KIND_TONE = { breaking: "breaking", warning: "warning", info: "info" } as const;

export function NeedsAttention({ c, tabHref, canManage }: { c: C; tabHref: (tab: string, q?: Record<string, string>) => string; canManage: boolean }) {
  const items = c.attention;
  const action = (a: C["attention"][number]): ReactNode => {
    switch (a.kind) {
      case "coverage":
        return canManage ? (
          <Link href={importBatchHref(a.charts ?? [])} className={linkCls}>
            Import {plural(a.charts?.length ?? 0, "chart")} →
          </Link>
        ) : null;
      case "stability":
        return a.release ? (
          <Link href={`${tabHref("releases", { release: releaseKey(a.release) })}#resources`} className={linkCls}>
            See resources →
          </Link>
        ) : null;
      case "security":
        return (
          <Link href={`/vulnerabilities?cluster=${c.id}`} className={linkCls}>
            Vulnerabilities →
          </Link>
        );
      case "drift":
        return (
          <Link href={tabHref("crds", { filter: c.drift.ahead + c.drift.modified ? "drift" : "behind" })} className={linkCls}>
            CRDs →
          </Link>
        );
      case "agent":
        return (
          <Link href={tabHref("settings")} className={linkCls}>
            Agent →
          </Link>
        );
    }
  };
  return (
    <Card title="Needs attention" note={items.length ? plural(items.length, "item") : undefined} flush>
      {items.length === 0 ? (
        <p className="px-4 pb-4 text-muted">Nothing right now: the agent is reporting, releases are stable and CRDs match their charts.</p>
      ) : (
        <ul className="divide-y divide-line border-t border-line">
          {items.map((a, i) => (
            <li key={i} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
              <Badge tone={KIND_TONE[a.tone]} className="w-20 justify-center">
                {KIND_LABEL[a.kind]}
              </Badge>
              <span className="min-w-0 flex-1">{a.message}</span>
              <span className="text-sm">{action(a)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ─── Overview: side column ─────────────────────────────────────────────────

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function bootstrapLabel(b: NonNullable<C["bootstrap"]>): { label: string; tone: "safe" | "info" | "warning" } {
  return b.readyAt ? { label: "Ready", tone: "safe" } : b.mergedAt ? { label: "Merged, waiting for Ready", tone: "info" } : { label: "Pull request open", tone: "warning" };
}

export function SideColumn({ c, direct, tabHref, hub }: { c: C; direct: DirectDelivery | null; tabHref: (tab: string, q?: Record<string, string>) => string; hub?: string | null }) {
  const gitops = !isDirect(c.driver);
  const recent = c.rollouts.slice(0, 5);
  const activity = c.activity.slice(0, 6);
  const facts: [string, ReactNode][] = [
    ["Environment", c.environment ?? <span className="text-muted">none</span>],
    ["Driver", driverLabel(c)],
  ];
  if (gitops) {
    facts.push([
      "GitOps repo",
      c.gitopsRepo ? (
        <>
          <span className="font-medium">{c.gitopsRepo.name}</span> · <span className="font-mono text-xs">{c.gitopsRepo.baseBranch}</span>
        </>
      ) : (
        <span className="text-warn">not connected</span>
      ),
    ]);
    if (c.gitopsRepo) facts.push(["Path", <span key="p" className="font-mono text-xs">{c.gitopsRepo.clusterPath}</span>]);
    if (c.bootstrap) {
      const b = bootstrapLabel(c.bootstrap);
      facts.push([
        "Bootstrap",
        <span key="b" className="flex flex-wrap items-center gap-1.5">
          <Badge tone={b.tone}>{b.label}</Badge> <span className="font-mono text-xs text-muted">{c.bootstrap.name}</span>
        </span>,
      ]);
    }
  } else if (direct) {
    facts.push(["Direct apply", direct.directApply.on ? <span className="text-warn">On</span> : "Off"]);
    facts.push(["Apply CRDs", direct.applyCrds.on ? <span className="text-warn">On</span> : "Off"]);
  }
  facts.push([
    "Agent",
    c.agentVersion ? (
      <span key="a" className="inline-flex flex-wrap items-center gap-1.5">
        <AgentVersion version={c.agentVersion} hub={hub} /> · {isDirect(c.driver) && direct?.directApply.on ? "applies signed commands" : "read-only"}
      </span>
    ) : (
      <span className="text-muted">not reporting</span>
    ),
  ]);
  return (
    <aside className="space-y-4" aria-label="Cluster details">
      <Card
        title="Cluster"
        action={
          <Link href={tabHref("settings")} className={linkCls}>
            Settings →
          </Link>
        }
      >
        <Facts rows={facts} />
      </Card>
      <Card
        title="Recent rollouts"
        action={
          c.rollouts.length > 0 && (
            <Link href={tabHref("rollouts")} className={linkCls}>
              All rollouts →
            </Link>
          )
        }
      >
        {recent.length === 0 ? (
          <p className="text-sm text-muted">No rollout has targeted this cluster yet.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {recent.map((r) => (
              <li key={r.ref} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <Badge tone={STATUS_TONE[r.status]}>{r.status === "planned" ? "awaiting approval" : r.status}</Badge>
                <Link href={`/rollouts/${r.ref}`} className="font-mono hover:text-brass">
                  {r.ref}
                </Link>
                <span className="text-muted">
                  {r.chart} {r.kind === "remove" ? "removed" : r.kind === "adopt" ? "adopted" : <>{r.kind === "rollback" ? "rolled back " : ""}→ {r.toVersion}</>}
                  {r.kind === "upgrade" && !r.fromVersion && " · new install"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card
        title="Activity"
        action={
          c.activity.length > activity.length && (
            <Link href={tabHref("activity")} className={linkCls}>
              All activity →
            </Link>
          )
        }
      >
        <ActivityItems items={activity} compact />
      </Card>
    </aside>
  );
}

function ActivityItems({ items, compact = false }: { items: C["activity"]; compact?: boolean }) {
  if (!items.length) return <p className="text-sm text-muted">Nothing recorded for this cluster yet.</p>;
  return (
    <ol className={compact ? "space-y-1.5 text-sm" : "divide-y divide-line"}>
      {items.map((a, i) => (
        <li key={i} className={compact ? "flex gap-2" : "flex flex-wrap gap-x-3 gap-y-0.5 px-4 py-2.5"}>
          <RelativeTime iso={a.at} className="shrink-0 text-xs leading-5 text-muted" />
          {/* overflow-wrap:anywhere: an unbroken PR URL in a message wraps instead of widening the page. */}
          <span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${a.tone === "breaking" ? "text-break" : ""}`}>
            {a.rolloutRef && (
              <Link href={`/rollouts/${a.rolloutRef}`} className="mr-1.5 font-mono text-xs hover:text-brass">
                {a.rolloutRef}
              </Link>
            )}
            {a.message}
            {!compact && <span className="ml-2 text-xs text-muted">{a.actor}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

// ─── Tabs: rollouts, activity ──────────────────────────────────────────────

export function RolloutsTab({ c, canManage }: { c: C; canManage: boolean }) {
  return (
    <Card
      title="Rollouts to this cluster"
      note="Newest first"
      action={
        canManage && (
          <Link href={`/rollouts/new?cluster=${c.id}`} className={linkCls}>
            Plan a rollout →
          </Link>
        )
      }
      flush
    >
      {c.rollouts.length === 0 ? (
        <p className="px-4 pb-4 text-muted">No rollout has targeted this cluster yet.</p>
      ) : (
        <Table head={["Rollout", "Chart", "Release", "Wave", "Rollout status", "Here", "Pull request"]} minWidth={860}>
          {c.rollouts.map((r) => (
            <tr key={r.ref}>
              <td>
                <Link href={`/rollouts/${r.ref}`} className="font-mono hover:text-brass">
                  {r.ref}
                </Link>{" "}
                <KindBadge kind={r.kind} />
                <span className="block text-xs text-muted">{r.createdAt.slice(0, 10)}</span>
              </td>
              <td>
                <Link href={`/charts/${r.chartId}`} className="hover:text-brass">
                  {r.chart}
                </Link>{" "}
                <span className="font-mono text-sm text-muted">
                  {r.kind === "remove" || r.kind === "adopt" ? r.fromVersion : `${r.kind === "rollback" ? "roll back " : ""}${r.fromVersion ?? "new install"} → ${r.toVersion}`}
                </span>
              </td>
              <td>
                {r.releaseName}
                <span className="block text-xs text-muted">{r.releaseNamespace}</span>
              </td>
              <td className="tabular-nums">{r.wave}</td>
              <td>
                <Badge tone={STATUS_TONE[r.status]}>{r.status === "planned" ? "awaiting approval" : r.status}</Badge>
              </td>
              <td>
                <Badge tone={TARGET_TONE[r.targetStatus]}>{r.kind !== "upgrade" && r.kind !== "rollback" && r.targetStatus === "healthy" ? (r.kind === "adopt" ? "adopted" : "removed") : r.targetStatus}</Badge>
              </td>
              <td>
                {r.prUrl ? (
                  <a href={r.prUrl} target="_blank" rel="noreferrer" className={linkCls}>
                    Open PR
                  </a>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

export function ActivityTab({ c }: { c: C }) {
  return (
    <Card title="Activity" note="Events of rollouts that target this cluster, and audit-log entries about it" flush>
      <div className="border-t border-line">
        {c.activity.length ? (
          <ActivityItems items={c.activity} />
        ) : (
          <p className="p-4 text-muted">Nothing recorded for this cluster yet.</p>
        )}
      </div>
      <p className="border-t border-line px-4 py-2.5 text-xs text-muted">
        The most recent {c.activity.length} entries.{" "}
        <Link href="/audit" className={linkCls}>
          Audit log
        </Link>{" "}
        has everything.
      </p>
    </Card>
  );
}

// ─── CRDs: coverage ────────────────────────────────────────────────────────

export function CoverageBanner({ c, canManage }: { c: C; canManage: boolean }) {
  const untracked = c.drift.untracked;
  if (!untracked) return null;
  const running = c.crds.filter((x) => x.shippedBy?.kind === "running");
  const charts = [...new Set(running.map((x) => x.shippedBy!.name))].sort();
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-info/40 bg-info/5 px-4 py-3">
      <div className="min-w-0 flex-1 text-sm">
        <b className="font-semibold">{untracked === c.crds.length ? `None of these ${n(c.crds.length)} CRDs is tracked yet.` : `${n(untracked)} of these ${n(c.crds.length)} CRDs aren't tracked yet.`}</b>{" "}
        <span className="text-fg-2">
          Charthouse tracks a CRD when a chart in the catalog ships it: then you get its revisions, upgrade diffs and drift.
          {running.length > 0 && ` ${n(running.length)} come from charts running here that aren't imported.`}
        </span>
      </div>
      {canManage && charts.length > 0 && (
        <Link href={importBatchHref(charts)} className="inline-flex min-h-9 items-center rounded-md border border-line-strong bg-panel px-3 text-sm font-medium hover:bg-hover">
          Import {charts.length <= 3 ? charts.join(", ") : `${charts.slice(0, 2).join(", ")} and ${charts.length - 2} more`}
        </Link>
      )}
    </div>
  );
}

// ─── Settings ──────────────────────────────────────────────────────────────

export function SettingsTab({
  c,
  canManage,
  repos,
  direct,
  settings,
  hubUrl,
  hub,
}: {
  c: C;
  canManage: boolean;
  repos: { id: string; name: string; url: string }[];
  direct: DirectDelivery | null;
  /** The agent opt-ins for any driver (storage-version migrations); null when they couldn't be read. */
  settings?: DirectDelivery | null;
  hubUrl: string;
  hub?: string | null;
}) {
  const gitops = !isDirect(c.driver);
  const install = direct?.signing.publicKey ? { publicKey: direct.signing.publicKey, clusterId: c.id } : undefined;
  const labels = Object.entries(c.labels);
  const state = agentState(c);
  // Rollouts still in flight here (c.rollouts holds the newest 50): driver, environment and deregistering wait for them.
  const active = [...new Set(c.rollouts.filter((r) => ACTIVE_ROLLOUT.has(r.status)).map((r) => r.ref))];
  const lockedFor = (what: string) => (active.length ? `${what} once ${active.length === 1 ? "rollout" : "rollouts"} ${active.join(", ")} ${active.length === 1 ? "finishes or is" : "finish or are"} cancelled: ${active.length === 1 ? "it targets" : "they target"} this cluster.` : null);
  return (
    <div className="max-w-4xl space-y-4">
      <Card title="Delivery">
        <div className="space-y-4">
          <Facts
            rows={[
              ["Driver", driverLabel(c)],
              ["Environment", c.environment ?? <span className="text-muted">none</span>],
              ["Region", c.region ?? <span className="text-muted">none</span>],
            ]}
          />
          {canManage && (
            <>
              <div className="space-y-2 border-t border-line pt-4">
                <h3 className="font-medium">Placement</h3>
                <EditPlacement clusterId={c.id} environment={c.environment} region={c.region} locked={lockedFor("You can change the environment")} />
              </div>
              <div className="space-y-2 border-t border-line pt-4">
                <h3 className="font-medium">Change delivery driver</h3>
                <ChangeDriver clusterId={c.id} name={c.name} current={c.driver} currentRepoId={c.gitopsRepo?.id ?? null} repos={repos} locked={lockedFor("You can change the driver")} />
              </div>
            </>
          )}
          {gitops && (
            <div className="space-y-2 border-t border-line pt-4">
              <h3 className="font-medium">GitOps repo</h3>
              <p className="text-sm text-muted">
                Rollouts propose this cluster&apos;s changes as a pull request to this repo; merging it deploys.{" "}
                {c.gitopsRepo ? (
                  <>
                    Changes go under <span className="font-mono text-fg-2">{c.gitopsRepo.clusterPath}/</span> on a branch off <span className="font-mono text-fg-2">{c.gitopsRepo.baseBranch}</span>.
                  </>
                ) : (
                  <span className="text-warn">Not connected: rollouts hold this cluster at delivery.</span>
                )}
                {c.bootstrap && (
                  <>
                    {" "}
                    Bootstrap <span className="font-mono text-fg-2">{c.bootstrap.name}</span>: {bootstrapLabel(c.bootstrap).label}
                    {c.bootstrap.prUrl && !c.bootstrap.mergedAt && (
                      <>
                        {" "}
                        (
                        <a href={c.bootstrap.prUrl} target="_blank" rel="noreferrer" className={linkCls}>
                          pull request
                        </a>
                        )
                      </>
                    )}
                    .
                  </>
                )}
              </p>
              {canManage &&
                (repos.length ? (
                  <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
                    <AssignRepo clusterId={c.id} current={c.gitopsRepo?.id ?? null} repos={repos} />
                    {c.gitopsRepo && <CheckRepoAccess repoId={c.gitopsRepo.id} />}
                  </div>
                ) : (
                  <p className="text-sm">
                    <Link href="/settings/gitops" className={linkCls}>
                      Connect a repo
                    </Link>{" "}
                    first.
                  </p>
                ))}
            </div>
          )}
          {c.driver === "argocd" && c.argocd && (
            <div className="space-y-2 border-t border-line pt-4">
              <h3 className="font-medium">Argo CD</h3>
              <p className="text-sm text-muted">{describeArgoSettings(c.argocd)}. {c.argocd.sync.automated ? "Argo CD syncs each merged pull request itself." : "A person syncs each merged pull request in Argo CD; rollouts wait until Argo CD reports it Synced at the new version and Healthy."}</p>
              {canManage && <ArgoSettingsForm clusterId={c.id} name={c.name} current={c.argocd} locked={lockedFor("You can change the Argo CD settings")} />}
            </div>
          )}
        </div>
      </Card>

      <Card title="Direct apply opt-ins" note="Off by default. Each lets the agent act in this cluster on signed, approved commands, and each is recorded in the audit log.">
        {direct ? (
          <DirectDeliveryPanel s={direct} canManage={canManage} />
        ) : (
          <p className="text-sm text-muted">
            This cluster delivers through {DRIVER_LABEL[c.driver]}: every change is a pull request to its GitOps repo, so the agent stays read-only. Direct apply is for clusters on the Helm or Managed driver.
          </p>
        )}
      </Card>

      <Card title="Storage-version migrations" note="Off by default. A separate opt-in from direct apply, for every driver: the migration is a data operation the agent performs in the cluster, not a manifest change.">
        {settings ? <StorageMigrationPanel s={settings} canManage={canManage} gitops={!isDirect(c.driver)} /> : <p className="text-sm text-muted">Couldn&apos;t read this cluster&apos;s agent settings.</p>}
      </Card>

      <Card title="Agent">
        <Facts
          rows={[
            [
              "Status",
              <span key="s" className="inline-flex items-center gap-1.5">
                <AgentDot c={c} /> {state === "never" ? "Never reported" : state === "stale" ? "Not reporting" : "Reporting"} · last report <LastSeen at={c.lastSeenAt} />
              </span>,
            ],
            ["Version", c.agentVersion ? <AgentVersion key="v" version={c.agentVersion} hub={hub} detail /> : <span className="text-muted">unknown</span>],
            [
              "Mode",
              `${isDirect(c.driver) && direct?.directApply.on ? "Applies signed, approved commands" : "Read-only (no direct apply)"}${settings?.migrateStorage.on ? "; runs approved storage-version migrations" : ""}`,
            ],
            ["Reports", `${plural(c.releases.length, "release")} · ${plural(c.crds.length, "CRD")}${c.vulnerabilities ? " · running images" : ""}`],
            ["Kubernetes", c.kubeVersion ?? <span className="text-muted">unknown</span>],
          ]}
        />
      </Card>

      <Card title="Labels" note="Rollout slices and values layers match on labels.">
        <div className="space-y-3">
          {labels.length ? (
            <div className="flex flex-wrap gap-1.5">
              {labels.map(([k, v]) => (
                <Badge key={k}>
                  {k}={v}
                  {canManage && <RemoveLabel clusterId={c.id} name={c.name} labelKey={k} value={v} />}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted">No labels yet.</p>
          )}
          {canManage && <AddLabel clusterId={c.id} />}
        </div>
      </Card>

      {canManage && (
        <section aria-labelledby="danger-zone" className="rounded-lg border border-break/40 bg-panel">
          <h2 id="danger-zone" className="px-4 pt-3.5 pb-2 font-semibold text-break">
            Danger zone
          </h2>
          <div className="space-y-2 border-t border-break/20 px-4 py-4">
            <h3 className="font-medium">Rotate agent token</h3>
            <RotateToken id={c.id} name={c.name} hubUrl={hubUrl} direct={install} />
          </div>
          <div className="space-y-2 border-t border-break/20 px-4 py-4">
            <h3 className="font-medium">Deregister cluster</h3>
            <DeregisterCluster clusterId={c.id} name={c.name} locked={lockedFor("You can deregister this cluster")} />
          </div>
        </section>
      )}
    </div>
  );
}
