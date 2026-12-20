import type { Metadata } from "next";
import Link from "next/link";

import { Badge, ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { AgeKeyForm, ClusterOptIns, DeleteButton, StoreForm } from "./forms";

export const metadata: Metadata = { title: "Secrets" };
export const dynamic = "force-dynamic";

type Api = ReturnType<typeof api>;

export default async function SecretsSettingsPage() {
  const viewer = await getViewer();
  let keys: Awaited<ReturnType<Api["secrets"]["ageKeys"]>> = [];
  let stores: Awaited<ReturnType<Api["secrets"]["stores"]>> = [];
  let clusters: Awaited<ReturnType<Api["secrets"]["clusters"]>> = [];
  let error: string | null = null;
  try {
    [keys, stores, clusters] = await Promise.all([api().secrets.ageKeys(), api().secrets.stores(), api().secrets.clusters()]);
  } catch (err) {
    error = errorMessage(err);
  }
  const options = clusters.map((c) => ({ id: c.id, name: c.name }));
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={navCrumbs("/settings/secrets")}
        title="Secrets"
        subtitle="Where chart secrets come from in each cluster: age PUBLIC keys for SOPS (per environment, or per cluster), the External Secrets store each cluster's ExternalSecrets reference, and per-cluster opt-ins. Charthouse never holds a private key or a secret value."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      <Panel title={`SOPS: age public keys (${keys.length})`} flush>
        {keys.length > 0 && (
          <Table head={["For", "Name", "Public key", ""]} minWidth={760}>
            {keys.map((k) => (
              <tr key={k.id}>
                <td>{k.scopeLabel}</td>
                <td>{k.name}</td>
                <td className="font-mono text-xs text-break">{k.recipient}</td>
                <td className="text-right">{viewer.canManage && <DeleteButton id={k.id} kind="key" />}</td>
              </tr>
            ))}
          </Table>
        )}
        {viewer.canManage && (
          <div className="border-t border-line p-4">
            <AgeKeyForm clusters={options} />
            <p className="mt-2 text-xs text-muted">
              Create the key pair where it&apos;s used (<span className="font-mono">age-keygen -o key.txt</span>), keep the private key in the cluster (the <span className="font-mono">sops-age</span> Secret for Flux, <span className="font-mono">charthouse-sops-age</span> for the agent) and paste only the <span className="font-mono">age1…</span> public key here. Adding or rotating a key flags chart secrets that need re-encrypting.
            </p>
          </div>
        )}
      </Panel>

      <Panel title={`External Secrets stores (${stores.length})`} flush>
        {stores.length > 0 && (
          <Table head={["For", "Store", "Provider", ""]} minWidth={700}>
            {stores.map((s) => (
              <tr key={s.id}>
                <td>{s.scopeLabel}</td>
                <td className="font-mono text-xs">
                  {s.kind} {s.nameTemplate}
                </td>
                <td>{s.provider}</td>
                <td className="text-right">{viewer.canManage && <DeleteButton id={s.id} kind="store" />}</td>
              </tr>
            ))}
          </Table>
        )}
        {viewer.canManage && (
          <div className="border-t border-line p-4">
            <StoreForm clusters={options} />
            <p className="mt-2 text-xs text-muted">
              Charthouse references stores, it never creates them. <span className="font-mono">{"{namespace}"}</span> is the release namespace: <span className="font-mono">{"{namespace}-secret-store"}</span> → <span className="font-mono">billing-secret-store</span>. A cluster&apos;s own store wins over its environment&apos;s.
            </p>
          </div>
        )}
      </Panel>

      <Panel title="Clusters" flush>
        <Table head={["Cluster", "Driver", "age keys", "Store", "Opt-ins"]} minWidth={900}>
          {clusters.map((c) => (
            <tr key={c.id} className="align-top">
              <td>
                <Link href={`/fleet/${c.id}`} className="font-medium hover:text-brass">
                  {c.name}
                </Link>
                {c.environment && <div className="text-xs text-muted">{c.environment}</div>}
              </td>
              <td>{c.driver}</td>
              <td>{c.ageKeys ? <Badge tone="safe">{c.ageKeys}</Badge> : <Badge tone="warning">none</Badge>}</td>
              <td className="font-mono text-xs">{c.store ?? <span className="text-muted">none</span>}</td>
              <td>
                {viewer.canManage ? (
                  <ClusterOptIns c={c} />
                ) : (
                  <span className="text-xs">
                    {[c.decryptInCluster && "decrypt in-cluster", c.readSecretsInCluster && "read secrets", c.argocdSopsPlugin && "Argo CD SOPS plugin"].filter(Boolean).join(", ") || "none"}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </Panel>
    </div>
  );
}
