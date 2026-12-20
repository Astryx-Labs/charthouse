import type { ExceptionList } from "@charthouse/contracts";
import { DEFAULT_EXCEPTION_POLICY } from "@charthouse/core/exceptions";
import type { Metadata } from "next";
import Link from "next/link";

import { ExceptionsTable } from "@/components/exceptions";
import { ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getSession, getViewer } from "@/lib/session";

import { ExceptionsPanels } from "./exceptions-panels";
import { ExceptionPolicyForm } from "./policy-form";

export const metadata: Metadata = { title: "Exceptions" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ kind?: string; status?: string }> };

const SECOND: Record<ExceptionList["policy"]["secondApprover"], string> = {
  high_in_production: "High and critical in production (solo owner: recorded)",
  high_everywhere: "High and critical, every environment (solo owner: recorded)",
  never: "never",
};

export default async function ExceptionsPage({ searchParams }: Props) {
  const sp = await searchParams;
  const kind = sp.kind === "misconfiguration" || sp.kind === "cve" || sp.kind === "signature" ? sp.kind : "all";
  const status = sp.status === "all" ? "all" : "current";
  const [viewer, session] = await Promise.all([getViewer(), getSession()]);
  let data: ExceptionList | null = null;
  let error: string | null = null;
  try {
    data = await api().exceptions.list({ kind, status });
  } catch (err) {
    error = errorMessage(err);
  }
  const href = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ kind: kind === "all" ? null : kind, status: status === "all" ? "all" : null, ...patch })) if (v) p.set(k, v);
    const s = p.toString();
    return s ? `/settings/security/exceptions?${s}` : "/settings/security/exceptions";
  };
  const chip = (on: boolean, to: string, label: string) => (
    <Link href={to} aria-pressed={on} className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${on ? "border-info bg-info/10 text-fg" : "border-line-strong bg-panel text-fg-2 hover:bg-hover"}`}>
      {label}
    </Link>
  );
  const policy = data?.policy;

  return (
    <ExceptionsPanels policy={policy ?? DEFAULT_EXCEPTION_POLICY}>
      <div className="space-y-6">
        <PageHeader
          crumbs={[
            { label: "Security" },
            { href: "/settings/security", label: "Scan policies" },
          ]}
          title="Exceptions"
          subtitle={'Every accepted misconfiguration, every CVE marked "not affected" and every signature exception, in one place: one review, one audit trail.'}
        />
        {error && <ErrorNotice>{error}</ErrorNotice>}

        {data && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {chip(kind === "all", href({ kind: null }), `All ${data.totals.all}`)}
              {chip(kind === "misconfiguration", href({ kind: "misconfiguration" }), `Misconfigurations ${data.totals.misconfiguration}`)}
              {chip(kind === "cve", href({ kind: "cve" }), `CVEs ${data.totals.cve}`)}
              {chip(kind === "signature", href({ kind: "signature" }), `Signatures ${data.totals.signature}`)}
              <span className="ml-auto text-xs text-muted">
                {status === "all" ? (
                  <Link href={href({ status: null })} className="hover:text-fg">
                    Showing revoked and closed too · show current only
                  </Link>
                ) : (
                  <Link href={href({ status: "all" })} className="hover:text-fg">
                    Show revoked and closed too
                  </Link>
                )}
              </span>
            </div>

            <Panel flush>
              {data.items.length === 0 ? (
                <p className="p-4 text-muted">
                  {kind === "cve" ? (
                    "No CVE is marked not affected. Mark one from a chart version's Security tab or the Vulnerabilities page."
                  ) : kind === "signature" ? (
                    "No signature exception. Ask for one from an image's panel (Images), for one digest in one environment."
                  ) : (
                    <>
                      Nothing accepted. Accept a finding with a reason from a rule on{" "}
                      <Link href="/misconfigurations" className="text-info hover:underline">
                        Misconfigurations
                      </Link>
                      .
                    </>
                  )}
                </p>
              ) : (
                <ExceptionsTable items={data.items} showKind now={new Date()} viewerName={session?.user.name ?? null} />
              )}
              <div className="border-t border-line px-4 py-2.5 text-xs text-muted">
                Accepted findings don&apos;t count as failing and don&apos;t hold rollouts until they expire or are revoked; Issues raises each one 7 days before it expires. CVE &quot;not affected&quot; decisions carried over have no expiry. Every change lands in the{" "}
                <Link href="/audit" className="text-info hover:underline">
                  audit log
                </Link>
                .
              </div>
            </Panel>
          </>
        )}

        {policy && (
          <Panel title="Policy settings">
            <dl className="mb-4 grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
              <dt className="text-muted">Longest acceptance</dt>
              <dd>
                {policy.maxDaysHigh} days for High and critical · {policy.maxDaysOther} days otherwise
              </dd>
              <dt className="text-muted">Second approver</dt>
              <dd>{SECOND[policy.secondApprover]}</dd>
              <dt className="text-muted">Who can accept</dt>
              <dd>Members for one object or release; {policy.chartScope === "members" ? "every member" : "owners and admins"} for a chart on every cluster</dd>
              <dt className="text-muted">Reason</dt>
              <dd>Required, 20 characters at least</dd>
            </dl>
            {viewer.canManage ? <ExceptionPolicyForm policy={policy} /> : <p className="text-sm text-muted">Owners and admins change these.</p>}
          </Panel>
        )}
      </div>
    </ExceptionsPanels>
  );
}
