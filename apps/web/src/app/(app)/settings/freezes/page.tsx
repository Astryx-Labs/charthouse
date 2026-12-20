import type { FreezeWindow } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";

import { Badge, ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { AddFreeze, LocalTime, RemoveFreeze } from "./forms";

export const metadata: Metadata = { title: "Change freezes" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ past?: string }> };

const TONE = { active: "breaking", upcoming: "warning", past: "muted" } as const;

export default async function FreezesPage({ searchParams }: Props) {
  const { past } = await searchParams;
  const includePast = past === "1";
  const viewer = await getViewer();
  let freezes: FreezeWindow[] = [];
  let environments: string[] = [];
  let error: string | null = null;
  try {
    const [f, p] = await Promise.all([api().lifecycle.freezes({ includePast }), api().lifecycle.environments()]);
    freezes = f;
    environments = [...p.stages.map((s) => s.name), ...p.unstaged.map((u) => u.name)];
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={navCrumbs("/settings/freezes")}
        title="Change freezes"
        subtitle="While a freeze is in force, rollouts can't start or promote a wave into its environment. Plans say so when they're drafted, and warn about freezes starting within 48 hours."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Panel
        title={includePast ? `All freezes (${freezes.length})` : `Active and upcoming (${freezes.length})`}
        action={
          <Link href={includePast ? "/settings/freezes" : "/settings/freezes?past=1"} className="text-sm text-brass hover:underline">
            {includePast ? "Hide past freezes" : "Show past freezes"}
          </Link>
        }
        flush
      >
        {freezes.length === 0 ? (
          <p className="p-4 text-muted">No freezes scheduled.</p>
        ) : (
          <Table head={["", "Environment", "From", "Until", "Reason", ""]} minWidth={820}>
            {freezes.map((f) => (
              <tr key={f.id} className="align-top">
                <td>
                  <Badge tone={TONE[f.state]}>{f.state}</Badge>
                </td>
                <td className="font-mono">{f.environment ?? <span className="font-sans">every environment</span>}</td>
                <td className="whitespace-nowrap">
                  <LocalTime iso={f.startsAt} />
                </td>
                <td className="whitespace-nowrap">
                  <LocalTime iso={f.endsAt} />
                </td>
                <td>
                  {f.reason}
                  <div className="text-xs text-muted">by {f.createdBy}</div>
                </td>
                <td className="text-right">{viewer.canManage && f.state !== "past" && <RemoveFreeze id={f.id} label={f.environment ?? "every environment"} />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
      {viewer.canManage ? (
        <Panel title="Schedule a freeze">
          <AddFreeze environments={environments} />
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins schedule freezes.</p>
      )}
    </div>
  );
}
