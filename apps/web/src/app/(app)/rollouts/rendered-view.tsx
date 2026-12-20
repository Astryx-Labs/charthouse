import { plural } from "@charthouse/core/format";
import type { RenderedChecks, TargetObjectDiff } from "@charthouse/contracts";

import { Badge, Panel, Table } from "@/components/ui";

const short = (v: unknown) => {
  const s = JSON.stringify(v);
  return s === undefined ? "—" : s.length > 60 ? `${s.slice(0, 57)}…` : s;
};
const MARK = { added: "+", removed: "−", changed: "~" } as const;
const MARK_TONE = { added: "text-safe", removed: "text-break", changed: "text-warn" } as const;

function summary(d: { added: number; removed: number; changed: number; metadataOnly: number }) {
  const parts = [d.changed && `${d.changed} changed`, d.added && `${d.added} added`, d.removed && `${d.removed} removed`].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/** The "Objects" cell of a wave row: rendered objects now vs. after, expanding to per-object field changes. */
export function ObjectsDiff({ diff }: { diff?: TargetObjectDiff }) {
  if (!diff) return <span className="text-muted">—</span>;
  if (diff.status !== "ok") {
    return (
      <span className="text-xs text-muted" title={diff.message}>
        {diff.status === "not_configured" ? "not rendered" : diff.status === "failed" ? "render failed" : "unavailable"}
      </span>
    );
  }
  const head = summary(diff);
  if (!head && !diff.metadataOnly) return <span className="text-muted">no change</span>;
  const quiet = diff.objects.filter((o) => o.status === "changed" && !o.changes.length && !o.previousApiVersion);
  const loud = diff.objects.filter((o) => !quiet.includes(o));
  return (
    <details>
      <summary className="cursor-pointer text-fg-2">
        {head ?? "metadata only"}
        {head && diff.metadataOnly > 0 && <span className="text-muted"> · {diff.metadataOnly} metadata only</span>}
      </summary>
      <div className="mt-1.5 max-h-80 space-y-2 overflow-auto font-mono text-xs">
        {loud.map((o) => (
          <div key={`${o.kind}/${o.namespace}/${o.name}`}>
            <div className="whitespace-nowrap">
              <span className={MARK_TONE[o.status]}>{MARK[o.status]}</span> <span className="font-semibold">{o.kind}</span> {o.namespace ? `${o.namespace}/` : ""}
              {o.name}
              {o.previousApiVersion && (
                <span className="text-warn">
                  {" "}
                  ({o.previousApiVersion} → {o.apiVersion})
                </span>
              )}
            </div>
            {o.changes.length > 0 && (
              <ul className="ml-3 space-y-0.5">
                {o.changes.map((c) => (
                  <li key={c.path} className="whitespace-nowrap">
                    <span className={MARK_TONE[c.kind]}>{MARK[c.kind]}</span> {c.path}
                    <span className="text-muted">
                      {" "}
                      {c.secret ? "(secret value hidden)" : c.kind === "changed" ? `${short(c.before)} → ${short(c.after)}` : c.kind === "added" ? short(c.after) : short(c.before)}
                    </span>
                  </li>
                ))}
                {o.changesTotal > o.changes.length && <li className="text-muted">…and {o.changesTotal - o.changes.length} more</li>}
                {o.metadataOnly > 0 && <li className="text-muted">{o.metadataOnly} metadata-only changes (chart labels, checksums)</li>}
              </ul>
            )}
          </div>
        ))}
        {quiet.length > 0 && (
          <details>
            <summary className="cursor-pointer text-muted">{quiet.length} metadata only</summary>
            <ul className="ml-3 mt-0.5 text-muted">
              {quiet.map((o) => (
                <li key={`${o.kind}/${o.namespace}/${o.name}`}>
                  {o.kind} {o.namespace ? `${o.namespace}/` : ""}
                  {o.name}
                </li>
              ))}
            </ul>
          </details>
        )}
        {diff.objectsTotal > diff.objects.length && <p className="text-muted">…and {diff.objectsTotal - diff.objects.length} more objects</p>}
      </div>
    </details>
  );
}

const STATUS_TONE = { ok: "safe", held: "breaking", not_rendered: "muted" } as const;

/** Per cluster: removed or unserved APIs, ownership conflicts, missing dependencies, from rendered manifests. */
export function RenderedChecksPanel({ checks }: { checks?: RenderedChecks | null }) {
  if (!checks) return null;
  if (!checks.configured) {
    return (
      <Panel title="Rendered checks">
        <p className="text-fg-2">{checks.message ?? "Rendering is not configured."}</p>
        <p className="mt-1 text-xs text-muted">
          Removed APIs, ownership conflicts and chart dependencies need the sandboxed renderer. See <a href="/docs/security" className="text-brass hover:underline">Security</a>.
        </p>
      </Panel>
    );
  }
  if (!checks.clusters.length) return null;
  return (
    <Panel title="Rendered checks" flush>
      <Table head={["Cluster", "Removed APIs", "Conflicts", "Dependencies", ""]} minWidth={720}>
        {checks.clusters.map((c) => (
          <tr key={c.clusterId} className="align-top">
            <td>
              <div className="font-medium">{c.name}</div>
              <div className="text-xs text-muted">{c.status === "not_rendered" ? "not rendered" : plural(c.rendered, "object")}</div>
            </td>
            <td className="text-xs">
              {c.removedApis.length + c.unservedApis.length === 0 ? (
                <span className="text-muted">none</span>
              ) : (
                <ul className="space-y-0.5">
                  {c.removedApis.map((r) => (
                    <li key={`${r.apiVersion}/${r.kind}/${r.name}`} className={r.removed ? "text-break" : "text-warn"}>
                      {r.kind} {r.name}: {r.apiVersion} {r.removed ? "removed" : "deprecated"} in {r.removedIn}
                      {r.replacement ? ` (use ${r.replacement})` : ""}
                    </li>
                  ))}
                  {c.unservedApis.map((r) => (
                    <li key={`u/${r.apiVersion}/${r.kind}/${r.name}`} className="text-break">
                      {r.kind} {r.name}: {r.apiVersion} not served here
                    </li>
                  ))}
                </ul>
              )}
            </td>
            <td className="text-xs">
              {c.conflicts.length === 0 ? (
                <span className="text-muted">none</span>
              ) : (
                <ul className="space-y-0.5 text-break">
                  {c.conflicts.map((x) => (
                    <li key={`${x.kind}/${x.namespace}/${x.name}`}>
                      {x.kind} {x.namespace ? `${x.namespace}/` : ""}
                      {x.name} owned by {x.release}
                    </li>
                  ))}
                </ul>
              )}
            </td>
            <td className="text-xs">
              {c.dependencies.length === 0 ? (
                <span className="text-muted">none</span>
              ) : (
                <ul className="space-y-0.5">
                  {c.dependencies.map((d) => (
                    <li key={`${d.chart}/${d.apiVersion}/${d.kind}`} className={d.installed ? "text-fg-2" : "text-break"}>
                      {d.kind} ({d.apiVersion}) needs {d.chart}
                      {d.installed ? "" : ": not installed"}
                    </li>
                  ))}
                </ul>
              )}
            </td>
            <td>
              <Badge tone={STATUS_TONE[c.status]}>{c.status === "not_rendered" ? "not rendered" : c.status}</Badge>
              {c.errors.length > 0 && <p className="mt-1 max-w-xs text-xs text-muted">{c.errors[0]}</p>}
            </td>
          </tr>
        ))}
      </Table>
    </Panel>
  );
}
