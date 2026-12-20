import type { ClusterDetail } from "@charthouse/contracts";
import { notFound } from "next/navigation";

import { RelativeTime } from "@/components/time";
import { Badge, PageHeader, Panel } from "@/components/ui";
import { isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { CommandList } from "../../command-list";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION_TONE = { opt_in: "warning", opt_out: "muted", queued: "muted", leased: "info", succeeded: "safe", failed: "breaking", rejected: "breaking", expired: "warning", cancelled: "muted", solo_approved: "warning" } as const;

export async function generateMetadata() {
  return { title: "Agent commands" };
}

export default async function ClusterCommandsPage({ params }: Props) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  let c: ClusterDetail;
  try {
    c = await api().clusters.get({ id });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }
  const [commands, audit] = await Promise.all([api().commands.list({ clusterId: id, limit: 100 }), api().commands.audit({ clusterId: id, limit: 200 })]);
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/fleet", label: "Clusters" },
          { href: `/fleet/${c.id}`, label: c.name },
          { href: `/fleet/${c.id}/commands`, label: "Commands" },
        ]}
        title={`Agent commands on ${c.name}`}
        subtitle="Signed, single-use commands sent to this cluster's agent (helm / managed drivers), and the audit trail: opt-in changes, queueing, leases and results."
      />
      <Panel title={`Commands (${commands.length})`} flush>
        <CommandList commands={commands} showRollout />
      </Panel>
      <Panel title="Audit trail" flush>
        {audit.length === 0 ? (
          <p className="p-4 text-muted">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {audit.map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5">
                <Badge tone={ACTION_TONE[a.action]}>{a.action.replace("_", " ")}</Badge>
                <span className="min-w-0 flex-1 text-fg-2">{a.message}</span>
                <span className="text-xs text-muted">
                  {a.actor}
                  {a.rollout && ` · ${a.rollout}`} · <RelativeTime iso={a.at} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
