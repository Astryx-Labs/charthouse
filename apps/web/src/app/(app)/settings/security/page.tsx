import type { Metadata } from "next";
import Link from "next/link";

import { FeedLine, FeedVersion } from "@/components/security";
import { DeleteScanPolicy, RefreshFeedsButton, RevokeButton, ScanPolicyForm } from "@/components/security-controls";
import { RelativeTime } from "@/components/time";
import { Badge, ErrorNotice, PageHeader, Panel, Table, fmtDate } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { navCrumbs } from "@/lib/nav";
import { getViewer } from "@/lib/session";

export const metadata: Metadata = { title: "Scan policies" };
export const dynamic = "force-dynamic";

const RULE_SHORT: Record<string, string> = { "block-kev": "known-exploited", "block-critical-without-fix": "critical without a fix", "block-critical": "any critical", "block-epss": "EPSS", "block-misconfig-high": "critical or high misconfigurations" };

export default async function SecuritySettingsPage() {
  const viewer = await getViewer();
  let error: string | null = null;
  let policies: Awaited<ReturnType<ReturnType<typeof api>["security"]["policies"]>> = { environments: [], policies: [] };
  let feeds: Awaited<ReturnType<ReturnType<typeof api>["security"]["feeds"]>> | null = null;
  let exceptions: Awaited<ReturnType<ReturnType<typeof api>["security"]["exceptions"]>> = [];
  try {
    [policies, feeds, exceptions] = await Promise.all([api().security.policies({}), api().security.feeds({}), api().security.exceptions({ includeRevoked: true })]);
  } catch (err) {
    error = errorMessage(err);
  }
  const unset = policies.environments.filter((e) => !policies.policies.some((p) => p.environment === e));

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={navCrumbs("/settings/security")}
        title="Scan policies"
        subtitle="Scan policies gate rollouts per environment, before delivery and the same for every driver: a blocked plan opens no GitOps PR and signs no Helm/Managed command. Images are scanned by digest when versions are imported; KEV and EPSS rank what's found."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      <Panel title="Feeds and scanner" action={viewer.canManage ? <RefreshFeedsButton /> : undefined}>
        {feeds && (
          <div className="space-y-3">
            <p className="text-sm">
              Scanner: {feeds.scanner.configured ? <Badge tone="safe">connected</Badge> : <Badge tone="warning">not configured</Badge>}{" "}
              {!feeds.scanner.configured && <span className="text-muted">Set SCANNER_URL and SCANNER_TOKEN on the API; until then versions list images and misconfigurations only.</span>}
            </p>
            <FeedLine feeds={feeds.feeds} />
            <Table head={["Feed", "Status", "Version", "Entries", "Source", "Last refresh"]} minWidth={720}>
              {feeds.feeds.map((f) => (
                <tr key={f.name} className="align-top">
                  <td className="font-mono">{f.name}</td>
                  <td>
                    <Badge tone={f.status === "ok" ? "safe" : f.status === "failed" ? "breaking" : "muted"}>{f.status}</Badge>
                    {f.status === "failed" && f.message && <div className="max-w-sm text-xs text-break">{f.message}</div>}
                  </td>
                  <td className="font-mono text-xs"><FeedVersion version={f.version} /></td>
                  <td className="tabular-nums">{f.entries ?? "—"}</td>
                  <td className="max-w-xs break-all text-xs text-muted">
                    {f.source ?? "—"}
                  </td>
                  <td className="text-xs"><RelativeTime iso={f.refreshedAt} /></td>
                </tr>
              ))}
            </Table>
            <p className="text-xs text-muted">Air-gapped: point SECURITY_KEV_URL / SECURITY_EPSS_URL at internal copies, or mount kev.json and epss.csv.gz in SECURITY_FEEDS_DIR; set TRIVY_DB_REPOSITORY on the scanner to an internal copy of the Trivy DB.</p>
          </div>
        )}
      </Panel>

      <Panel title={`Scan policies (${policies.policies.length})`} flush>
        {policies.policies.length === 0 ? (
          <p className="p-4 text-muted">No scan policies: rollouts aren't gated on vulnerabilities (plans still mention known-exploited CVEs).</p>
        ) : (
          <Table head={["Environment", "Mode", "Rules", "Unscanned", "Updated", ""]} minWidth={760}>
            {policies.policies.map((p) => (
              <tr key={p.environment} className="align-top">
                <td className="font-mono">{p.environment}</td>
                <td>
                  <Badge tone={p.mode === "block" ? "breaking" : "warning"}>{p.mode}</Badge>
                </td>
                <td className="text-sm">{p.rules.length ? p.rules.map((r) => (r === "block-epss" && p.epssThreshold !== null ? `EPSS ≥ ${Math.round(p.epssThreshold * 100)}%` : RULE_SHORT[r] ?? r)).join(", ") : <span className="text-muted">none</span>}</td>
                <td className="text-sm">{p.blockUnscanned ? "held" : "allowed"}</td>
                <td className="text-xs text-muted">
                  {fmtDate(p.updatedAt)}
                  {p.updatedBy ? ` · ${p.updatedBy}` : ""}
                </td>
                <td className="text-right">{viewer.canManage && <DeleteScanPolicy environment={p.environment} />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>

      {viewer.canManage ? (
        <>
          {policies.policies.map((p) => (
            <Panel key={p.environment} title={`Edit ${p.environment}`}>
              <ScanPolicyForm environments={policies.environments} policy={p} />
            </Panel>
          ))}
          {unset.length > 0 && (
            <Panel title="Add a scan policy">
              <ScanPolicyForm environments={unset} />
            </Panel>
          )}
        </>
      ) : (
        <p className="text-muted">Owners and admins set scan policies.</p>
      )}

      <Panel title="Exceptions">
        <p className="text-sm">
          Accepted misconfigurations and CVEs marked &quot;not affected&quot; are listed together, with their reasons, expiries and history, on{" "}
          <Link href="/settings/security/exceptions" className="text-info hover:underline">
            Scan policies › Exceptions
          </Link>
          , where owners and admins also set the longest acceptance, the second-approver rule and who may accept chart-wide.
        </p>
      </Panel>

      <Panel title={`"Not affected" decisions (${exceptions.filter((e) => !e.revokedAt).length} active)`} flush>
        {exceptions.length === 0 ? (
          <p className="p-4 text-muted">None yet. Mark a finding "not affected" from a chart version's Security tab or the Vulnerabilities page.</p>
        ) : (
          <Table head={["CVE", "Covers", "Reason", "Decided", ""]} minWidth={820}>
            {exceptions.map((e) => (
              <tr key={e.id} className={`align-top ${e.revokedAt ? "opacity-60" : ""}`}>
                <td className="font-mono text-xs">{e.cve}</td>
                <td className="text-sm">{e.scope === "chart" ? `chart ${e.chart?.name ?? "(deleted)"}` : <span className="font-mono text-xs">{e.image}</span>}</td>
                <td className="max-w-md text-sm">{e.reason}</td>
                <td className="text-xs text-muted">
                  {e.decidedBy} · {fmtDate(e.decidedAt)}
                  {e.revokedAt && (
                    <div>
                      revoked {fmtDate(e.revokedAt)}
                      {e.revokedBy ? ` by ${e.revokedBy}` : ""}
                    </div>
                  )}
                </td>
                <td className="text-right">{viewer.canManage && !e.revokedAt && <RevokeButton id={e.id} cve={e.cve} path="/settings/security" />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
  );
}
