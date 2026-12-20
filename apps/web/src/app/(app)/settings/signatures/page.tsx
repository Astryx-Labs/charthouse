import type { TrustPolicy } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";

import { RelativeTime } from "@/components/time";
import { Badge, ErrorNotice, PageHeader, Panel, Table, fmtDate } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { RemoveSignerButton, RequirementRow, SignerButton } from "./signature-forms";

export const metadata: Metadata = { title: "Signatures" };
export const dynamic = "force-dynamic";

const FOR: Record<string, string> = { images: "Images", charts: "Charts", both: "Images and charts" };

export default async function SignaturesSettingsPage() {
  let policy: TrustPolicy | null = null;
  let error: string | null = null;
  try {
    policy = await api().signatures.policy({});
  } catch (err) {
    error = errorMessage(err);
  }

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ label: "Settings", href: "/settings" }, { label: "Supply chain" }, { label: "Signatures" }]}
        title="Signatures"
        subtitle="Which signers you trust, and what each environment requires. Rollouts are gated before delivery, the same for every driver: a blocked wave opens no GitOps PR and signs no Helm/Managed command."
        actions={policy?.canEdit ? <SignerButton /> : undefined}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {policy && (
        <>
          <Panel title="Verifier">
            <p className="text-sm">
              {policy.verifier.configured ? <Badge tone="safe">scanner connected</Badge> : <Badge tone="warning">not configured</Badge>}{" "}
              {policy.verifier.configured ? (
                <span className="text-muted">
                  cosign in the scanner, offline against the mirrored Sigstore trust root
                  {policy.verifier.trustRootUpdatedAt ? (
                    <>
                      {" "}
                      (refreshed <RelativeTime iso={policy.verifier.trustRootUpdatedAt} />)
                    </>
                  ) : (
                    " (not mirrored yet: it's fetched with the Trivy DB refresh)"
                  )}
                  . OCI 1.1 referrers (Sigstore bundles) and legacy .sig tags are both read.
                </span>
              ) : (
                <span className="text-muted">Set SCANNER_URL and SCANNER_TOKEN on the API: until then nothing is verified and everything counts as not checked.</span>
              )}
            </p>
          </Panel>

          <Panel title={`Trusted signers (${policy.signers.length})`} flush>
            {policy.signers.length === 0 ? (
              <p className="p-4 text-muted">No trusted signer yet: images are still checked, and show as signed by an untrusted signer or unsigned, but nothing verifies.</p>
            ) : (
              <Table head={["Name", "Kind", "Identity or key", "Trusted for", "Updated", ""]} minWidth={860}>
                {policy.signers.map((s) => (
                  <tr key={s.id} className="align-top">
                    <td className="font-medium">{s.name}</td>
                    <td>{s.kind === "keyless" ? <Badge tone="info">Keyless</Badge> : <Badge>Key</Badge>}</td>
                    <td className="max-w-md">
                      {s.kind === "keyless" ? (
                        <>
                          <div className="break-all font-mono text-[12px]">
                            {s.identity}
                            {s.identityMatch === "regexp" && <span className="ml-1 font-sans text-muted">(regexp)</span>}
                          </div>
                          <div className="break-all font-mono text-[11px] text-muted">{s.issuer}</div>
                        </>
                      ) : (
                        <span className="font-mono text-[12px]">secret {s.keyRef}</span>
                      )}
                    </td>
                    <td className="text-sm">{FOR[s.trustedFor]}</td>
                    <td className="text-xs text-muted">
                      {fmtDate(s.updatedAt)}
                      {s.updatedBy ? ` · ${s.updatedBy}` : ""}
                    </td>
                    <td className="text-right">
                      {policy.canEdit && (
                        <div className="inline-flex flex-wrap justify-end gap-2">
                          <SignerButton signer={s} />
                          <RemoveSignerButton signer={s} />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            )}
          </Panel>

          <Panel title="Requirement per environment" flush>
            <Table head={["Environment", "Images", "Charts (OCI)", "Attestations", "Set by", ""]} minWidth={980}>
              {policy.requirements.map((r) => (
                <RequirementRow key={r.environment} req={r} canEdit={policy.canEdit} />
              ))}
            </Table>
            <div className="space-y-1 border-t border-line px-4 py-2.5 text-xs text-muted">
              <p>Warn: plans show what isn&apos;t verified. Require: the wave (and later waves in that environment) is blocked until it&apos;s verified or a signature exception lets it through.</p>
              <p>Charts: only charts published to an OCI registry can carry a signature. Attestations: an SBOM or SLSA provenance signed by a trusted signer.</p>
              {!policy.canEdit && <p>{policy.editProblem ?? "Owners and admins change the trust policy."}</p>}
            </div>
          </Panel>

          <Panel title="Exceptions and enforcement">
            <p className="text-sm">
              Signature exceptions (one digest, one environment, a reason and an expiry, approved by someone other than the requester) are listed with the others on{" "}
              <Link href="/settings/security/exceptions?kind=signature" className="text-info hover:underline">
                Exceptions
              </Link>
              ; ask for one from an image&apos;s panel. To enforce in the cluster as well, generate an admission policy on{" "}
              <Link href="/settings/signatures/admission" className="text-info hover:underline">
                Admission policies
              </Link>
              .
            </p>
          </Panel>
        </>
      )}
    </div>
  );
}
