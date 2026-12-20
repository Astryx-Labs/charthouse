/**
 * A release's live resource tree on the cluster page: an indented tree
 * (Release → Deployment → ReplicaSet → Pod…) with kind badges and health dots,
 * unhealthy rows highlighted, and a side panel for the selected object
 * (status, last termination, recent Warning events). Server rendered; rows are
 * links, so selection works without client state. Read-only: everything comes
 * from the agent's last report.
 */
import type { HealthState, ReleaseTree } from "@charthouse/contracts";
import { relativeTime } from "@charthouse/core/format";
import Link from "next/link";

type Node = ReleaseTree["nodes"][number];

const DOT: Record<HealthState, string> = { healthy: "bg-safe", progressing: "bg-warn", degraded: "bg-break", unknown: "bg-muted" };
const KIND_SHORT: Record<string, string> = { PodDisruptionBudget: "PDB", HorizontalPodAutoscaler: "HPA", ServiceAccount: "SA" };

/** "5 min ago" (core/format relativeTime, the one relative-time format). */
export function ago(iso: string | null, now = Date.now()): string {
  return iso ? relativeTime(iso, now) : "never";
}

function Dot({ health }: { health: HealthState }) {
  return <span className={`ml-auto inline-block size-2 shrink-0 rounded-full ${DOT[health]}`} role="img" aria-label={health} title={health} />;
}

function KindBadge({ kind, bad }: { kind: string; bad?: boolean }) {
  return (
    <span className={`inline-block min-w-[5.5rem] shrink-0 rounded border px-1.5 text-center font-sans text-[10px] leading-4 ${bad ? "border-break/60 text-break" : "border-line-strong text-muted"}`} title={kind}>
      {KIND_SHORT[kind] ?? kind}
    </span>
  );
}

function Details({ n, tree }: { n: Node | null; tree: ReleaseTree }) {
  if (!n) return <p className="text-muted">Select an object to see its status and recent events.</p>;
  const exited = n.status.containers?.filter((c) => c.lastExitCode !== null || c.lastMessage) ?? [];
  const showHint = tree.valuesHint && (n.status.containers?.some((c) => c.lastMessage === tree.valuesHint!.message) || n.events.some((e) => e.message === tree.valuesHint!.message));
  return (
    <div className="space-y-3 text-sm">
      <div className="font-mono text-[13px] break-all">
        {n.kind} {n.name}
      </div>
      {n.namespace && (
        <div>
          <span className="text-muted">Namespace</span> <span className="font-mono">{n.namespace}</span>
        </div>
      )}
      <div>
        <span className="text-muted">Status</span> <span className={n.health === "degraded" ? "text-break" : n.health === "progressing" ? "text-warn" : ""}>{n.summary || n.health}</span>
        {n.reason && n.reason !== n.summary && <span className="block text-xs text-muted">{n.reason}</span>}
      </div>
      {n.status.containers && n.status.containers.length > 0 && (
        <ul className="space-y-1 text-xs">
          {n.status.containers.map((c) => (
            <li key={c.name}>
              <span className="font-mono">{c.name}</span> <span className="text-muted">{c.ready ? "ready" : "not ready"}</span>
              {c.restarts > 0 && <span className="text-muted"> · {c.restarts} restarts</span>}
              {c.waiting && <span className="text-break"> · {c.waiting}</span>}
            </li>
          ))}
        </ul>
      )}
      {exited.map((c) => (
        <div key={`exit-${c.name}`} className="space-y-1">
          <div>
            <span className="text-muted">Last exit{exited.length > 1 ? ` (${c.name})` : ""}</span>{" "}
            {c.lastExitCode !== null && <>code {c.lastExitCode}</>}
            {c.lastReason && <> · {c.lastReason}</>}
            {c.lastFinishedAt && <> · {ago(c.lastFinishedAt)}</>}
          </div>
          {c.lastMessage && (
            <div>
              <span className="text-muted">Reason</span> <span className="font-mono text-xs break-words">{c.lastMessage}</span>
            </div>
          )}
        </div>
      ))}
      <div className="pt-1 text-[11px] font-medium uppercase tracking-wide text-muted">Recent warning events</div>
      {n.events.length ? (
        <ul className="space-y-1.5 font-mono text-[11px] leading-relaxed text-fg-2">
          {n.events.map((e, i) => (
            <li key={`${e.reason}-${i}`}>
              <span className="text-warn">{e.reason}</span>
              {e.count > 1 && <span className="text-muted"> ×{e.count}</span>}
              {e.lastSeen && <span className="text-muted"> · {ago(e.lastSeen)}</span>}
              <span className="block break-words text-muted">{e.message}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted">None reported.</p>
      )}
      {showHint && tree.valuesHint && (
        <div className="rounded-lg border border-line bg-panel-2 px-3 py-2.5 text-xs">
          This looks like values setting a key this chart version no longer has.{" "}
          <Link
            href={`/charts/${tree.valuesHint.chartId}/versions/${tree.valuesHint.chartVersionId}${tree.valuesHint.againstVersionId ? `?against=${tree.valuesHint.againstVersionId}` : ""}`}
            className="text-brass hover:underline"
          >
            Compare values{tree.valuesHint.againstVersionId ? " with the previous version" : ""}
          </Link>
        </div>
      )}
    </div>
  );
}

/** `hrefFor(uid)` selects an object (keeps the release selected); `closeHref` deselects the release. */
export function ResourceTreePanel({ tree, selectedUid, hrefFor, closeHref }: { tree: ReleaseTree; selectedUid: string | null; hrefFor: (uid: string) => string; closeHref: string }) {
  const firstBad = tree.nodes.find((n) => n.health === "degraded") ?? tree.nodes.find((n) => n.health === "progressing") ?? null;
  const selected = tree.nodes.find((n) => n.uid === selectedUid) ?? firstBad;
  const r = tree.release;
  return (
    <section id="resources" aria-label="Release resources" className="rounded-lg border border-line bg-panel">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line px-4 py-3">
        <h2 className="text-sm font-medium">Release resources</h2>
        <span className="font-mono text-xs text-muted">
          {tree.cluster.name} / {r.namespace} / {r.name}
        </span>
        <span className="ml-auto text-xs text-muted">
          {tree.reportedAt ? `reported by agent ${ago(tree.reportedAt)}` : "not reported"} · read-only
        </span>
        <Link href={closeHref} className="text-xs text-brass hover:underline">
          Close
        </Link>
      </div>
      {!tree.reportedAt ? (
        <p className="p-4 text-muted">
          The agent hasn&apos;t sent this release&apos;s resources. Agents from 0.3.0 report them unless <span className="font-mono">RESOURCE_TREE=false</span>; they also need list access to ReplicaSets, Services, events and the other kinds in
          the agent&apos;s RBAC.
        </p>
      ) : (
        <div className="grid gap-5 p-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="min-w-0">
            <ul className="font-mono text-[13px]" aria-label="Objects owned by the release">
              <li className="flex items-center gap-2 py-1">
                <KindBadge kind="Release" bad={tree.health === "degraded"} />
                <span className="truncate">{r.name}</span>
                <span className="truncate text-muted">
                  {r.revision !== null && `rev ${r.revision} · `}
                  {r.chart} {r.version} · {r.managedBy}
                </span>
                <Dot health={tree.health} />
              </li>
              {tree.nodes.map((n) => {
                const bad = n.health === "degraded";
                const isSel = selected?.uid === n.uid;
                return (
                  <li key={n.uid}>
                    <Link
                      href={hrefFor(n.uid)}
                      scroll={false}
                      aria-current={isSel ? "true" : undefined}
                      className={`flex items-center gap-2 rounded py-1 pr-2 ${bad ? "bg-break/10" : ""} ${isSel ? "outline outline-1 outline-line-strong" : "hover:bg-hover"}`}
                      style={{ paddingLeft: `${(n.depth + 1) * 1.25}rem` }}
                    >
                      <KindBadge kind={n.kind} bad={bad} />
                      <span className="truncate">{n.name}</span>
                      {n.summary && <span className={`truncate ${bad ? "text-break" : "text-muted"}`}>{n.summary}</span>}
                      {n.events.length > 0 && !bad && <span className="shrink-0 font-sans text-[10px] text-warn" title={`${n.events.length} recent warning events`}>⚠ {n.events.length}</span>}
                      <Dot health={n.health} />
                    </Link>
                  </li>
                );
              })}
            </ul>
            {tree.nodes.length === 0 && <p className="mt-2 text-muted">No objects found for this release.</p>}
            {tree.truncated && <p className="mt-2 text-xs text-muted">More objects than the agent sends; unhealthy pods were kept first.</p>}
          </div>
          <aside className="space-y-3 border-line lg:border-l lg:pl-5" aria-label="Selected object">
            <div className="text-[11px] font-medium uppercase tracking-wide text-muted">Selected</div>
            <Details n={selected} tree={tree} />
            <p className="text-[11px] text-muted">No logs, env values or Secret and ConfigMap data leave the cluster. The agent sends status, Warning events, owner links and the images pods run (reference and digest) only.</p>
          </aside>
        </div>
      )}
      <RunningImages images={tree.images} chart={r.chart} />
    </section>
  );
}

const IMAGE_STATUS: Record<ReleaseTree["images"][number]["status"], string> = { scanned: "", failed: "scan failed", pending: "scan pending", no_digest: "no digest", no_repository: "not scannable" };

/** The images the release runs (agent-reported), with short digests and CVE counts from their scans. */
function RunningImages({ images, chart }: { images: ReleaseTree["images"]; chart: string }) {
  return (
    <div className="border-t border-line px-4 py-3" aria-label="Running images">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
        <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted">Running images</h3>
        {images.length > 0 && (
          <Link href={`/vulnerabilities?chart=${encodeURIComponent(chart)}`} className="text-xs text-brass hover:underline">
            Vulnerabilities for {chart}
          </Link>
        )}
      </div>
      {images.length === 0 ? (
        <p className="text-sm text-muted">
          Not reported. Agents from 0.4.0 send the images each release runs unless <span className="font-mono">RUNNING_IMAGES=false</span>; until then, security views use the chart&apos;s default images.
        </p>
      ) : (
        <ul className="space-y-1.5 text-[13px]">
          {images.map((i) => (
            <li key={`${i.image}@${i.digest ?? ""}`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span className="font-mono">{i.display}</span>
              <span className="font-mono text-xs text-muted" title={i.digest ?? undefined}>
                {i.digest ? i.digest.slice(0, 19) : "—"}
              </span>
              <span className="text-xs text-muted">
                {i.init ? "init: " : ""}
                {i.containers.join(", ")}
              </span>
              <span className="ml-auto flex items-center gap-2 text-xs">
                {i.status === "scanned" ? (
                  <>
                    {i.counts.kev > 0 && <span className="rounded border border-break/60 px-1 font-medium text-break">KEV {i.counts.kev}</span>}
                    <span className={i.counts.critical ? "text-break" : "text-muted"}>crit {i.counts.critical}</span>
                    <span className={i.counts.high ? "text-warn" : "text-muted"}>high {i.counts.high}</span>
                  </>
                ) : (
                  <span className="text-muted" title={i.reason ?? undefined}>
                    {IMAGE_STATUS[i.status]}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
