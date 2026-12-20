import type { AdmissionOverview } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";

import { ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { AdmissionRow } from "./admission-forms";

export const metadata: Metadata = { title: "Admission policies" };
export const dynamic = "force-dynamic";

export default async function AdmissionPoliciesPage() {
  let data: AdmissionOverview | null = null;
  let error: string | null = null;
  try {
    data = await api().signatures.admissionOverview({});
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ label: "Settings", href: "/settings" }, { label: "Supply chain" }, { label: "Admission policies" }]}
        title="Admission policies"
        subtitle="Optional in-cluster enforcement, generated from the trust policy for each cluster's environment: a Sigstore policy-controller ClusterImagePolicy or a Kyverno ClusterPolicy (verifyImages), in warn or enforce mode."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {data && (
        <Panel title={`Clusters (${data.clusters.length})`} flush>
          {data.clusters.length === 0 ? (
            <p className="p-4 text-muted">No clusters registered.</p>
          ) : (
            <Table head={["Cluster", "Driver", "Detected engine", "Engine", "Mode", "Delivery", ""]} minWidth={1100}>
              {data.clusters.map((c) => (
                <AdmissionRow key={c.clusterId} c={c} canEdit={data.canEdit} />
              ))}
            </Table>
          )}
          <div className="space-y-1 border-t border-line px-4 py-2.5 text-xs text-muted">
            <p>Flux and Argo CD: delivered as a pull request to the cluster&apos;s GitOps repo (never a commit to main); merging it deploys. Helm and Managed: a signed command to the agent, behind the cluster&apos;s own &quot;admission policies&quot; opt-in. Applying it needs the newer agent.</p>
            <p>The engine must already be installed. Signature exceptions apply to rollouts only: an enforcing engine rejects excepted images too.</p>
            {!data.canEdit && <p>{data.editProblem ?? "Owners and admins change admission policies."}</p>}
            <p>
              The policy follows <Link href="/settings/signatures" className="text-info hover:underline">Signatures</Link>: deliver again after the trust policy changes.
            </p>
          </div>
        </Panel>
      )}
    </div>
  );
}
