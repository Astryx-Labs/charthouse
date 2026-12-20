import type { RolloutDetail } from "@charthouse/contracts";

import { Badge, Panel } from "@/components/ui";

const CLASS = {
  reversible: { label: "reversible", tone: "safe" },
  "crds-stay": { label: "reversible, CRDs stay", tone: "warning" },
  irreversible: { label: "irreversible", tone: "breaking" },
} as const;

/** Per wave: what rolling it back can undo, so approvers see the point of no return. */
export function RollbackPlanView({ rows }: { rows: RolloutDetail["rollbackPlan"] }) {
  if (!rows.length) return null;
  const firstOneWay = rows.find((r) => r.class === "irreversible");
  return (
    <Panel
      title="Rollback plan"
      action={<span className={`text-xs ${firstOneWay ? "text-break" : "text-muted"}`}>{firstOneWay ? `point of no return: wave ${firstOneWay.wave}` : "every wave can be rolled back"}</span>}
      flush
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left">
          <thead className="text-muted">
            <tr>
              <th className="px-4 py-2 font-normal">Wave</th>
              <th className="py-2 pr-3 font-normal">Clusters · last known good</th>
              <th className="py-2 pr-3 font-normal">Class</th>
              <th className="py-2 pr-4 font-normal">What a rollback does</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.wave} className="border-t border-line/60 align-top">
                <td className="px-4 py-2">
                  <span className="mr-2 font-mono text-muted">{r.wave}</span>
                  {r.name}
                </td>
                <td className="py-2 pr-3">
                  <ul className="space-y-0.5">
                    {r.lastKnownGood.map((l) => (
                      <li key={l.cluster}>
                        {l.cluster} <span className="font-mono text-xs text-muted">→ {l.version ?? "none recorded"}</span>
                      </li>
                    ))}
                  </ul>
                </td>
                <td className="py-2 pr-3">
                  <Badge tone={CLASS[r.class].tone}>{CLASS[r.class].label}</Badge>
                </td>
                <td className="py-2 pr-4">
                  <p className="text-fg-2">{r.action}</p>
                  {r.reasons.length > 0 && (
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted">
                      {r.reasons.map((x) => (
                        <li key={x}>{x}</li>
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
