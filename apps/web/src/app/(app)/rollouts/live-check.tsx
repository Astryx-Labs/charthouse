import { plural } from "@charthouse/core/format";
import type { RolloutPreflight } from "@charthouse/contracts";
import Link from "next/link";

import { RelativeTime } from "@/components/time";
import { Panel, Table } from "@/components/ui";

const when = (iso: string) => <RelativeTime iso={iso} />;

/**
 * Preflight from the spoke agents: live custom resources validated against this
 * version's CRD schemas inside each cluster. Counts and field paths only.
 */
export function LiveObjectCheck({ preflight }: { preflight: RolloutPreflight | null }) {
  const rows = (preflight?.clusters ?? []).flatMap((c) => c.crds.map((x) => ({ ...x, clusterId: c.clusterId, cluster: c.name })));
  const unchecked = (preflight?.clusters ?? []).filter((c) => c.crds.length === 0).length;
  const invalid = rows.reduce((n, r) => n + r.invalid, 0);
  return (
    <Panel
      title="Live object check"
      action={rows.length > 0 && <span className={`text-xs ${invalid ? "text-break" : "text-safe"}`}>{invalid ? `${plural(invalid, "object")} would fail` : "no live object fails"}</span>}
      flush
    >
      {preflight === null ? (
        <p className="p-4 text-muted">Couldn&apos;t load the live object check.</p>
      ) : rows.length === 0 ? (
        <p className="p-4 text-muted">
          No results yet. While the rollout is planned, approved or running, each target cluster&apos;s agent validates its live custom resources against this version&apos;s CRD schemas after
          its next report. It needs list rights on the CRD groups.
        </p>
      ) : (
        <>
          <Table head={["Cluster", "CRD", "Invalid", "Failing fields", "Checked"]} minWidth={760}>
            {rows.map((r) => (
              <tr key={`${r.clusterId}/${r.targetRevisionId}`}>
                <td>
                  <Link href={`/fleet/${r.clusterId}`} className="hover:text-brass">
                    {r.cluster}
                  </Link>
                </td>
                <td className="font-mono">
                  <Link href={`/crds/${r.crd}?to=${r.targetRevisionId}`} className="hover:text-brass">
                    {r.crd}
                  </Link>
                </td>
                <td className="tabular-nums">
                  {r.error ? (
                    <span className="text-warn" title={r.error}>
                      not checked
                    </span>
                  ) : (
                    <span className={r.invalid ? "text-break" : "text-safe"}>
                      {r.invalid.toLocaleString("en-US")} <span className="text-muted">of {r.total.toLocaleString("en-US")}</span>
                    </span>
                  )}
                </td>
                <td className="text-fg-2">
                  {r.error ? (
                    <span className="text-xs text-muted">{r.error}</span>
                  ) : r.paths.length ? (
                    <ul className="space-y-0.5">
                      {r.paths.slice(0, 5).map((p) => (
                        <li key={p.path}>
                          <code className="font-mono text-xs">{p.path}</code> <span className="text-xs text-muted">×{p.count}</span>
                        </li>
                      ))}
                      {r.paths.length > 5 && <li className="text-xs text-muted">and {r.paths.length - 5} more paths</li>}
                    </ul>
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </td>
                <td className="whitespace-nowrap text-xs text-muted">{when(r.checkedAt)}</td>
              </tr>
            ))}
          </Table>
          {unchecked > 0 && <p className="border-t border-line px-4 py-2.5 text-xs text-muted">{unchecked} target clusters haven&apos;t reported a check yet.</p>}
        </>
      )}
    </Panel>
  );
}
