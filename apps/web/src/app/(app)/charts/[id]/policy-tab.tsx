import Link from "next/link";

import { Badge, ErrorNotice, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { KeepTable } from "../../keep-current/keep-table";

import { PolicyForm } from "./policy-form";

const RULE = { blocked: "blocked", not_allowed: "not allowed", eol: "end of life", skew: "too far behind" } as const;

/** Fleet version policy for one chart: the rules, what they approve in the catalog, and who violates them. */
export async function PolicyTab({ chartId }: { chartId: string }) {
  const [viewer, result, keep] = await Promise.all([
    getViewer(),
    api().lifecycle.chartPolicy({ chartId }).then((p) => ({ p, error: null }), (err: unknown) => ({ p: null, error: errorMessage(err) })),
    api()
      .keepCurrent.list({})
      .then((k) => ({ k: { rows: k.rows.filter((r) => r.chartId === chartId), environments: k.environments }, error: null }), (err: unknown) => ({ k: null, error: errorMessage(err) })),
  ]);
  if (!result.p) return <ErrorNotice>{result.error}</ErrorNotice>;
  const { policy, versions, violations, newestApproved, configured } = result.p;
  return (
    <div className="space-y-6">
      <Panel
        title="Keep current"
        action={
          <Link href="/keep-current" className="text-xs text-brass hover:underline">
            Every chart
          </Link>
        }
      >
        {keep.k ? (
          keep.k.rows.length ? (
            <KeepTable rows={keep.k.rows} environments={keep.k.environments} canManage={viewer.canManage} showChart={false} />
          ) : (
            <p className="text-muted">This chart doesn&apos;t run in any environment yet: keep-current starts once it does.</p>
          )
        ) : (
          <ErrorNotice>{keep.error}</ErrorNotice>
        )}
      </Panel>
      <Panel
        title="Violations"
        action={<span className="text-xs text-muted">{newestApproved ? <>newest approved: <span className="font-mono">{newestApproved}</span></> : "no approved version in the catalog"}</span>}
        flush
      >
        {!configured ? (
          <p className="p-4 text-muted">No version policy for this chart yet: every version is allowed and nothing is checked.</p>
        ) : violations.length === 0 ? (
          <p className="p-4 text-safe">Every cluster running this chart is within policy.</p>
        ) : (
          <Table head={["Cluster", "Release", "Version", "Rule", "Why"]} minWidth={760}>
            {violations.map((v, i) => (
              <tr key={`${v.clusterId}-${v.namespace}-${v.release}-${v.rule}-${i}`} className="align-top">
                <td>
                  <Link href={`/fleet/${v.clusterId}`} className="font-medium hover:text-brass">
                    {v.cluster}
                  </Link>
                  {v.environment && <div className="text-xs text-muted">{v.environment}</div>}
                </td>
                <td className="font-mono text-xs">
                  {v.namespace}/{v.release}
                </td>
                <td className="font-mono">{v.version}</td>
                <td>
                  <Badge tone={v.rule === "skew" ? "warning" : "breaking"}>{RULE[v.rule]}</Badge>
                </td>
                <td className="text-muted">{v.message}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      {configured && versions.length > 0 && (
        <Panel title="Catalog versions under this policy" flush>
          <Table head={["Version", "Status", "End of life"]}>
            {versions.map((v) => (
              <tr key={v.version}>
                <td className="font-mono">{v.version}</td>
                <td>{v.allowed ? v.version === newestApproved ? <Badge tone="safe">newest approved</Badge> : <Badge>allowed</Badge> : <span className="text-break">{v.reason}</span>}</td>
                <td className={v.eolPassed ? "text-break" : "text-muted"}>{v.eol ? `${v.eol}${v.eolPassed ? " (passed)" : ""}` : "—"}</td>
              </tr>
            ))}
          </Table>
        </Panel>
      )}

      {viewer.canManage ? (
        <Panel title="Version policy" action={result.p.updatedBy ? <span className="text-xs text-muted">last changed by {result.p.updatedBy}</span> : undefined}>
          <p className="mb-4 text-muted">
            Ranges use the npm/Helm syntax (<code className="font-mono">^1.4</code>, <code className="font-mono">~1.4.2</code>, <code className="font-mono">&gt;=1.2 &lt;2</code>,{" "}
            <code className="font-mono">1.x</code>, <code className="font-mono">a || b</code>). Rollouts to a blocked, disallowed or end-of-life version are refused; running clusters that break the policy show on the overview.
          </p>
          <PolicyForm chartId={chartId} policy={policy} />
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins set version policy.</p>
      )}
    </div>
  );
}
