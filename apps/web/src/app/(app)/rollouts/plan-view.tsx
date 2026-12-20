import { plural } from "@charthouse/core/format";
import type { RolloutDetail, RolloutPlan, UpgradePath } from "@charthouse/contracts";
import Link from "next/link";
import type { ReactNode } from "react";

import { adoptHref } from "@charthouse/core/ownership";
import { SECRETS_HOLD_REF } from "@charthouse/core/secrets";
import { MIGRATION_HOLD_REF } from "@charthouse/core/storage-migration";

import { DRIVER_LABEL, isDirect } from "@/components/fleet";
import { Badge, Panel, SeverityBadge, Table } from "@/components/ui";
import { YamlView } from "@/components/yaml-view";

import { ObjectsDiff } from "./rendered-view";

type Path = RolloutPlan["paths"][number];
type Excluded = RolloutPlan["excluded"][number];
type ValuesChange = RolloutPlan["targets"][number]["valuesChanges"][number];
type Target = Omit<RolloutPlan["targets"][number], "fromVersion"> & { fromVersion: string | null } & Partial<Pick<RolloutDetail["targets"][number], "status" | "deliveryRef" | "prUrl" | "pr" | "note" | "files" | "commands" | "adopt" | "valuesKnown">>;

const short = (v: unknown) => {
  const s = JSON.stringify(v);
  return s === undefined ? "—" : s.length > 60 ? `${s.slice(0, 57)}…` : s;
};

export const STATUS_TONE = { planned: "warning", approved: "info", running: "info", paused: "warning", done: "safe", aborted: "muted" } as const;
export const TARGET_TONE = { pending: "muted", delivered: "info", held: "warning", healthy: "safe", failed: "breaking", skipped: "warning" } as const;

export function UpgradePaths({ paths, excluded, notRunning, toVersion, install = null }: { paths: Path[]; excluded: Excluded[]; notRunning: number; toVersion: string; install?: RolloutPlan["install"] }) {
  const worst = paths.reduce<Path["severity"]>((w, p) => (p.severity === "breaking" || (p.severity === "warning" && w === "safe") ? p.severity : w), "safe");
  return (
    <Panel title="Upgrade path by starting version" action={paths.length > 0 && <SeverityBadge severity={worst} />} flush>
      <Table head={["From", "Clusters", "CRD changes", "Irreversible step"]} minWidth={680}>
        {paths.map((p) => (
          <tr key={p.from} className="align-top">
            <td className="font-mono">
              {p.install ? (
                <>
                  <Badge tone="info">new install</Badge> → {toVersion}
                  {install && <div className="mt-0.5 text-xs text-muted">as {install.namespace}/{install.releaseName}</div>}
                </>
              ) : (
                <>
                  {p.from} → {toVersion}
                </>
              )}
            </td>
            <td className="tabular-nums">{p.clusters}</td>
            <td>
              {!p.inCatalog ? (
                <span className="text-warn">{p.from} isn&apos;t in the catalog; CRD changes unknown</span>
              ) : p.crds.length === 0 && p.removedCrds.length === 0 ? (
                <span className="text-muted">none</span>
              ) : (
                <details>
                  <summary className="cursor-pointer">
                    <SeverityBadge severity={p.severity} /> <span className="ml-1">{plural(p.crds.length, "CRD")} {p.install ? "added" : "added or changed"}</span>
                    {p.removedCrds.length > 0 && <span className="text-warn">, {p.removedCrds.length} dropped</span>}
                  </summary>
                  <ul className="mt-2 space-y-2">
                    {p.crds.map((c) => (
                      <li key={c.name}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Link href={`/crds/${c.name}`} className="font-mono text-xs hover:text-brass">
                            {c.name}
                          </Link>
                          {c.status === "added" ? <Badge tone="info">new</Badge> : <SeverityBadge severity={c.severity} />}
                        </div>
                        {c.changes.filter((ch) => ch.severity !== "safe").length > 0 && (
                          <ul className="mt-0.5 ml-3 list-disc text-xs text-fg-2">
                            {c.changes
                              .filter((ch) => ch.severity !== "safe")
                              .slice(0, 6)
                              .map((ch, i) => (
                                <li key={i} className={ch.severity === "breaking" ? "text-break" : ""}>
                                  {ch.message}
                                </li>
                              ))}
                          </ul>
                        )}
                      </li>
                    ))}
                    {p.removedCrds.map((n) => (
                      <li key={n} className="font-mono text-xs text-warn">
                        {n} (dropped; Helm leaves it installed)
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </td>
            <td className="text-warn">{p.irreversible ?? <span className="text-muted">—</span>}</td>
          </tr>
        ))}
        {excluded.length > 0 && (
          <tr className="align-top">
            <td className="text-muted">left out</td>
            <td className="tabular-nums">{excluded.length}</td>
            <td colSpan={2}>
              <ul className="space-y-1">
                {excluded.map((e) => (
                  <li key={e.clusterId}>
                    <Link href={`/fleet/${e.clusterId}`} className="font-medium hover:text-brass">
                      {e.name}
                    </Link>{" "}
                    <span className={e.blocked ? "text-break" : "text-muted"}>{e.reason}</span>
                    {e.adopt && (
                      <>
                        {" "}
                        <Link href={adoptHref(e.adopt)} className="whitespace-nowrap text-brass hover:underline" aria-label={`Adopt ${e.adopt.name} on ${e.name} into Charthouse`}>
                          Adopt {e.adopt.name}…
                        </Link>
                      </>
                    )}
                    {e.path && <SuggestedPath path={e.path} />}
                  </li>
                ))}
              </ul>
            </td>
          </tr>
        )}
        {notRunning > 0 && (
          <tr>
            <td className="text-muted">not running it</td>
            <td className="tabular-nums">{notRunning}</td>
            <td colSpan={2} className="text-muted">
              {install
                ? `In the slice without a release of this chart: installed as ${install.namespace}/${install.releaseName} (the new install row), unless held back above.`
                : "In the slice, but the agents report no release of this chart. Tick \u201cInstall where it isn\u2019t running\u201d to install it there in this rollout."}
            </td>
          </tr>
        )}
      </Table>
    </Panel>
  );
}

/** A safe path through the catalog: each hop and storage migration with the rule that put it there. */
export function SuggestedPath({ path, open = false }: { path: UpgradePath; open?: boolean }) {
  if (!path.ok) return <div className="mt-0.5 ml-3 text-xs text-fg-2">No safe path in the catalog: {path.blocking?.reason ?? path.summary}</div>;
  if (!path.steps.length) return <div className="mt-0.5 ml-3 text-xs text-muted">{path.summary}</div>;
  return (
    <details className="mt-0.5 ml-3 text-xs" open={open}>
      <summary className="cursor-pointer text-fg-2">
        Suggested path: <span className="font-mono">{path.summary}</span>
        <span className="text-muted">
          {" "}
          ({path.hops} hop{path.hops === 1 ? "" : "s"}
          {path.migrations > 0 && `, ${path.migrations} storage migration${path.migrations === 1 ? "" : "s"}`})
        </span>
        {path.breakingHops > 0 && <span className="text-break">, {path.breakingHops} breaking</span>}
      </summary>
      <ol className="mt-1 ml-4 list-decimal space-y-1 text-fg-2">
        {path.steps.map((s, i) => (
          <li key={i}>
            {s.kind === "upgrade" ? (
              <>
                <span className="font-mono">
                  {s.from} → {s.to}
                </span>{" "}
                <SeverityBadge severity={s.severity} /> <span>{s.reason}</span>
              </>
            ) : (
              <>
                <span className="font-medium text-warn">Migrate storage on {s.version}</span> <Badge tone="warning">irreversible</Badge> <span>{s.reason}</span>
              </>
            )}
          </li>
        ))}
      </ol>
    </details>
  );
}

function ValuesDiff({ changes, total, known = true }: { changes: ValuesChange[]; total: number; known?: boolean }) {
  // Charthouse doesn't know the values of a release it doesn't deliver: never claim "no change" for it.
  if (!known) return <span className="text-warn">unknown (not delivered by Charthouse)</span>;
  if (!total) return <span className="text-muted">no change</span>;
  return (
    <details>
      <summary className="cursor-pointer text-fg-2">
        {total} {total === 1 ? "key" : "keys"}
      </summary>
      <ul className="mt-1.5 max-h-64 space-y-0.5 overflow-auto font-mono text-xs">
        {changes.map((c) => (
          <li key={c.path} className="whitespace-nowrap">
            <span className={c.kind === "removed" ? "text-break" : c.kind === "added" ? "text-safe" : "text-warn"}>{c.kind === "removed" ? "−" : c.kind === "added" ? "+" : "~"}</span> {c.path}
            <span className="text-muted">
              {" "}
              {c.kind === "changed" ? `${short(c.before)} → ${short(c.after)}` : c.kind === "added" ? short(c.after) : short(c.before)}
            </span>
          </li>
        ))}
        {total > changes.length && <li className="text-muted">…and {total - changes.length} more</li>}
      </ul>
    </details>
  );
}

function Files({ files }: { files: NonNullable<Target["files"]> }) {
  if (!files.length) return null;
  // A removal records the files it deleted (no content).
  const deleted = files.every((f) => f.note === "deleted" && !f.content);
  return (
    <details className="mt-1">
      <summary className="cursor-pointer text-xs text-brass">
        {deleted ? "deleted" : "files"} ({files.length})
      </summary>
      <div className="mt-2 space-y-2">
        {files.map((f) =>
          deleted ? (
            <div key={f.path} className="font-mono text-xs text-break line-through">
              {f.path}
            </div>
          ) : (
            <div key={f.path}>
              <div className="font-mono text-xs text-muted">{f.path}</div>
              <YamlView source={f.content} maxHeight="14rem" />
            </div>
          ),
        )}
      </div>
    </details>
  );
}

type PullRequest = NonNullable<RolloutDetail["targets"][number]["pr"]>;
const PR_TONE = { open: "info", merged: "safe", closed: "breaking" } as const;
const PR_WORD = { open: "PR open", merged: "PR merged", closed: "PR closed" } as const;
const CHECKS = { passing: { word: "checks passing", tone: "text-safe" }, failing: { word: "checks failing", tone: "text-break" }, pending: { word: "checks pending", tone: "text-muted" }, conflict: { word: "merge conflict", tone: "text-break" } } as const;

/** A GitOps target's pull request: link, its state as last polled (merged with the merge commit; closed without merging), and checks. */
export function PullRequestLine({ url, pr }: { url: string; pr: PullRequest | null }) {
  const n = /\/(\d+)\/?$/.exec(url)?.[1];
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
      <a href={url} target="_blank" rel="noreferrer" className="text-brass hover:underline">
        {n ? `PR #${n}` : "Pull request"} ↗
      </a>
      {pr && <Badge tone={PR_TONE[pr.state]}>{PR_WORD[pr.state]}</Badge>}
      {pr?.state === "merged" && pr.mergeCommit && <span className="font-mono text-muted">{pr.mergeCommit.slice(0, 7)}</span>}
      {pr?.state === "open" && pr.checks && <span className={CHECKS[pr.checks].tone}>{CHECKS[pr.checks].word}</span>}
    </div>
  );
}

/** "Remove" next to a removal's ref or chart (lists, headers); nothing for upgrades. */
export function KindBadge({ kind }: { kind: RolloutDetail["kind"] }) {
  if (kind === "adopt")
    return (
      <Badge tone="brass" className="font-medium">
        Adopt
      </Badge>
    );
  if (kind === "rollback")
    return (
      <Badge tone="warning" className="font-medium">
        Rollback
      </Badge>
    );
  if (kind !== "remove") return null;
  return (
    <Badge tone="breaking" className="font-medium">
      Remove
    </Badge>
  );
}

/** The plan's waves with their clusters: values diff per cluster and, once delivered, status and files. */
export function WavesView({
  waves,
  targets,
  currentWave = 0,
  status,
  kind = "upgrade",
}: {
  waves: RolloutPlan["waves"];
  targets: Target[];
  currentWave?: number;
  status?: RolloutDetail["status"];
  kind?: RolloutDetail["kind"];
}) {
  // Adoptions change no version or values: shown like removals (what runs, the status).
  const removal = kind === "remove" || kind === "adopt";
  const done = kind === "remove" ? "removed" : kind === "adopt" ? "adopted" : "healthy";
  return (
    <Panel title={`Waves (${waves.length})`} flush>
      <ol className="divide-y divide-line">
        {waves.map((w) => {
          const mine = targets.filter((t) => t.wave === w.n);
          const healthy = mine.filter((t) => t.status === "healthy").length;
          const state: ReactNode =
            !status || status === "planned" || status === "approved" ? null : w.n < currentWave || (w.n === currentWave && status === "done") ? (
              <span className="text-safe">done</span>
            ) : w.n === currentWave ? (
              <span className="text-info">
                {status === "paused" ? "paused" : "in progress"} · {healthy}/{mine.length} {done}
              </span>
            ) : (
              <span className="text-muted">waiting</span>
            );
          return (
            <li key={w.n} className="px-4 py-3.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-semibold">
                  <span className="mr-2 font-mono text-muted">{w.n}</span>
                  {w.name}
                </span>
                {state}
              </div>
              <p className="mt-0.5 text-xs text-muted">Gate: {w.gate}</p>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[640px] text-left">
                  <thead className="text-muted">
                    <tr>
                      <th className="py-1 pr-3 font-normal">Cluster</th>
                      <th className="py-1 pr-3 font-normal">Driver</th>
                      <th className="py-1 pr-3 font-normal">{removal ? "Runs" : "From"}</th>
                      {!removal && <th className="py-1 pr-3 font-normal">Values change</th>}
                      {!removal && <th className="py-1 pr-3 font-normal">Objects</th>}
                      {status && status !== "planned" && status !== "approved" && <th className="py-1 font-normal">Delivery</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {mine.map((t) => (
                      <tr key={t.clusterId} className="border-t border-line/60 align-top">
                        <td className="py-1.5 pr-3">
                          <Link href={`/fleet/${t.clusterId}`} className="font-medium hover:text-brass">
                            {t.name}
                          </Link>
                          <div className="text-xs text-muted">
                            {[t.environment, t.region].filter(Boolean).join(" · ")} · {t.release.namespace}/{t.release.name}
                          </div>
                          {t.adopt && (
                            <p className="mt-0.5 max-w-xs text-xs">
                              <span className="text-break">Held: not delivered by Charthouse. </span>
                              <Link href={adoptHref(t.adopt)} className="text-brass hover:underline" aria-label={`Adopt ${t.adopt.name} on ${t.name} into Charthouse`}>
                                Adopt to upgrade…
                              </Link>
                            </p>
                          )}
                          {t.secrets && (
                            <p className="mt-0.5 max-w-xs text-xs">
                              <span className={t.secrets.via === "agent" ? "text-brass" : "text-fg-2"}>{t.secrets.via === "agent" ? "Secrets applied by the agent" : "Secrets via Git"}</span>
                              <span className="block text-muted">{t.secrets.summary}</span>
                            </p>
                          )}
                        </td>
                        <td className={`py-1.5 pr-3 ${isDirect(t.driver) ? "text-brass" : "text-fg-2"}`}>{DRIVER_LABEL[t.driver]}</td>
                        <td className="py-1.5 pr-3 font-mono">{t.fromVersion ?? <Badge tone="info">new install</Badge>}</td>
                        {!removal && (
                          <td className="py-1.5 pr-3">
                            <ValuesDiff changes={t.valuesChanges} total={t.valuesChangesTotal} known={t.valuesKnown !== false} />
                            {t.overrideWarnings.map((w) => (
                              <p key={w} className="mt-1 text-xs text-warn">
                                {w}
                              </p>
                            ))}
                          </td>
                        )}
                        {!removal && (
                          <td className="py-1.5 pr-3">
                            <ObjectsDiff diff={t.objectDiff} />
                          </td>
                        )}
                        {status && status !== "planned" && status !== "approved" && (
                          <td className="py-1.5">
                            {t.status && <Badge tone={TARGET_TONE[t.status]}>{removal && t.status === "healthy" ? done : t.status}</Badge>}
                            {t.prUrl && <PullRequestLine url={t.prUrl} pr={t.pr ?? null} />}
                            {t.deliveryRef === SECRETS_HOLD_REF ? (
                              <div className="mt-1 text-xs text-break">Held for chart secrets: the wave&apos;s gate waits for this cluster</div>
                            ) : t.deliveryRef === MIGRATION_HOLD_REF ? (
                              <Link href={`/fleet/${t.clusterId}?tab=settings`} className="mt-1 block text-xs text-brass hover:underline">
                                Held for a storage-version migration: turn it on in cluster settings
                              </Link>
                            ) : (
                              t.deliveryRef && <div className="mt-1 font-mono text-xs text-fg-2">{t.deliveryRef}</div>
                            )}
                            {t.note && t.status !== "healthy" && <p className="mt-1 max-w-xs text-xs text-muted">{t.note}</p>}
                            {t.commands && t.commands.length > 0 && (
                              <p className="mt-1 max-w-xs text-xs text-fg-2">
                                {t.commands
                                  .slice(0, 2)
                                  .reverse()
                                  .map((c) => `${c.kind} ${c.status}${c.result?.exitCode != null ? ` (exit ${c.result.exitCode})` : ""}`)
                                  .join(" → ")}
                              </p>
                            )}
                            {t.files && <Files files={t.files} />}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}

/**
 * A rollback's plan, before anything runs: what it can't undo (CRDs stay, storage-version migrations,
 * values that stop applying) and what each cluster's driver does.
 */
export function RollbackSummary({ rollback }: { rollback: NonNullable<RolloutDetail["rollback"]> }) {
  return (
    <section className="space-y-3 rounded-lg border border-warn/40 bg-warn/5 px-4 py-3.5">
      <div>
        <h2 className="font-semibold text-warn">
          Rolls back <Link href={`/rollouts/${rollback.rollsBack}`} className="font-mono hover:text-brass">{rollback.rollsBack}</Link>: {rollback.fromVersion} → {rollback.toVersion}
        </h2>
        <p className="mt-0.5 text-fg-2">A rollback is a rollout of its own: the same approvals, freezes, policies and waves.</p>
      </div>
      <div>
        <h3 className="font-medium">What this rollback can&apos;t undo</h3>
        {rollback.irreversible.length ? (
          <ul className="mt-1 list-disc space-y-1 pl-5 leading-relaxed text-fg-2">
            {rollback.irreversible.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-fg-2">Nothing CRD- or values-related: no CRD changes and no values only {rollback.fromVersion} has.</p>
        )}
      </div>
      <div>
        <h3 className="font-medium">What each cluster&apos;s driver does</h3>
        <ul className="mt-1 space-y-1 text-fg-2">
          {rollback.actions.map((a) => (
            <li key={a.name}>
              <span className="font-medium text-fg">{a.name}</span> <span className={isDirect(a.driver) ? "text-brass" : "text-muted"}>({DRIVER_LABEL[a.driver]})</span>: {a.action}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export function PlanNotes({ notes, kind = "upgrade" }: { notes: string[]; kind?: RolloutDetail["kind"] }) {
  if (!notes.length) return null;
  if (kind === "rollback")
    return (
      <section className="rounded-lg border border-warn/40 bg-warn/5 px-4 py-3.5">
        <h2 className="font-semibold text-warn">Before you roll back</h2>
        <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed text-fg-2">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </section>
    );
  // A removal's notes say what's deleted and what stays: shown as a destructive warning.
  if (kind === "remove")
    return (
      <section className="rounded-lg border border-break/40 bg-break/5 px-4 py-3.5">
        <h2 className="font-semibold text-break">Before you remove: what goes, what stays</h2>
        <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed text-fg-2">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </section>
    );
  return (
    <section className="rounded-lg border border-warn/40 bg-warn/5 px-4 py-3.5">
      <h2 className="font-semibold text-warn">Before you upgrade</h2>
      <ul className="mt-1.5 list-disc space-y-1 pl-5 leading-relaxed text-fg-2">
        {notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </section>
  );
}

export function DriverCounts({ targets }: { targets: { driver: Target["driver"] }[] }) {
  const counts = new Map<Target["driver"], number>();
  for (const t of targets) counts.set(t.driver, (counts.get(t.driver) ?? 0) + 1);
  return (
    <div className="flex flex-wrap gap-1.5">
      {[...counts].map(([d, n]) => (
        <Badge key={d} tone={isDirect(d) ? "brass" : "muted"}>
          {DRIVER_LABEL[d]} {n}
        </Badge>
      ))}
    </div>
  );
}
