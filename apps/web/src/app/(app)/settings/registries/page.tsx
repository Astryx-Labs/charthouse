import { isRegistryProvider, PROVIDER_INFO } from "@charthouse/core/registry";
import type { Metadata } from "next";

import { ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { RegistryBrowser } from "./browse";
import { AddRegistry, RemoveRegistry } from "./forms";

export const metadata: Metadata = { title: "Registries" };
export const dynamic = "force-dynamic";

export default async function RegistriesPage() {
  const viewer = await getViewer();
  let registries: Awaited<ReturnType<ReturnType<typeof api>["registries"]["list"]>> = [];
  let error: string | null = null;
  try {
    registries = await api().registries.list();
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Registries"
        subtitle="OCI registries Charthouse publishes chart versions to, so Flux and Argo CD can pull them, and reads image tags from. Published versions are immutable: a tag never changes content."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Panel title={`Registries (${registries.length})`} flush>
        {registries.length === 0 ? (
          <p className="p-4 text-muted">No registries yet. Charts authored in Charthouse need one before clusters can install them.</p>
        ) : (
          <Table head={["Registry", "Provider", "Credentials", "Pull secret", "Published", ""]} minWidth={860}>
            {registries.map((r) => (
              <tr key={r.id}>
                <td>
                  <div className="font-medium">{r.name}</div>
                  <div className="font-mono text-xs text-muted">{r.url}</div>
                  {r.plainHttp && <div className="text-xs text-warn">plain HTTP (development)</div>}
                </td>
                <td className="text-xs">
                  {isRegistryProvider(r.provider) ? PROVIDER_INFO[r.provider].label : r.provider}
                  {typeof r.options.region === "string" && <div className="font-mono text-muted">{r.options.region}</div>}
                </td>
                <td className="font-mono text-xs">{r.credentialsRef ?? <span className="text-muted">none</span>}</td>
                <td className="font-mono text-xs">{r.pullSecretName ?? <span className="text-muted">none</span>}</td>
                <td className="tabular-nums">{r.publications}</td>
                <td className="text-right">{viewer.canManage && <RemoveRegistry id={r.id} name={r.name} publications={r.publications} />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
      <Panel title="Check access and browse">
        <RegistryBrowser registries={registries.map((r) => ({ id: r.id, name: r.name, url: r.url }))} />
      </Panel>
      {viewer.canManage ? (
        <Panel title="Add a registry">
          <AddRegistry />
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins add registries.</p>
      )}
    </div>
  );
}
