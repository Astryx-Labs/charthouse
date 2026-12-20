import type { SetupStatus } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";

import { Badge, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { STEPS } from "../../../setup/steps";

export const metadata: Metadata = { title: "Setup" };
export const dynamic = "force-dynamic";

const DRIVERS = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Agent-managed" } as const;
const TEAM = { solo: "Just me", team: "A team", organization: "An organization" } as const;

/**
 * Settings › Setup: the setup steps as health checks (done, to do, skipped, not needed), each linking to the
 * wizard's step. An organization (team size) lands here after choosing how it delivers, instead of the wizard.
 */
export default async function SetupHealthPage() {
  let status: SetupStatus | null = null;
  let error: string | null = null;
  try {
    status = await api().setup.status();
  } catch (err) {
    error = errorMessage(err);
  }
  const todo = status?.steps.filter((s) => s.state === "todo" && !s.optional).length ?? 0;
  return (
    <div className="space-y-6">
      <PageHeader crumbs={[{ href: "/settings", label: "Settings" }]} title="Setup" subtitle="What this organization's delivery choices need, checked against what's configured. Every step opens the same page as in the setup wizard." />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {status && (
        <>
          <Panel title="How you deliver" action={<Link href="/setup?step=delivery" className="text-sm underline">Change</Link>}>
            {status.choices.drivers.length ? (
              <p className="text-sm">
                {status.choices.drivers.map((d) => DRIVERS[d]).join(", ")}
                {status.choices.teamSize ? ` · ${TEAM[status.choices.teamSize]}` : ""}
                {status.choices.chartSecrets ? " · chart secrets" : ""}
                {status.choices.authoring ? " · authored charts" : ""}
                {!status.choices.chosen && <span className="text-muted"> (from the clusters registered; not chosen yet)</span>}
              </p>
            ) : (
              <p className="text-sm text-muted">Not chosen yet.</p>
            )}
          </Panel>
          <Panel title={todo ? `Health checks · ${todo} to do` : "Health checks · all set"} flush>
            <ul className="divide-y divide-line">
              {STEPS.map((meta) => {
                const s = status.steps.find((x) => x.id === meta.id)!;
                const tone = s.state === "done" ? "safe" : s.state === "todo" && !s.optional ? "warning" : "muted";
                const text = s.state === "done" ? "Done" : s.state === "skipped" ? "Skipped" : s.state === "not_needed" ? "Not needed" : s.optional ? "Optional" : "To do";
                return (
                  <li key={meta.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium">{meta.title}</div>
                      <div className="text-xs text-muted">{s.state === "not_needed" ? s.notNeeded : meta.subtitle}</div>
                    </div>
                    <Badge tone={tone}>{text}</Badge>
                    <Link href={`/setup?step=${meta.id}`} className="text-sm underline">
                      Open
                    </Link>
                  </li>
                );
              })}
            </ul>
          </Panel>
        </>
      )}
    </div>
  );
}
