import Link from "next/link";
import { notFound } from "next/navigation";

import { PageHeader, Panel } from "@/components/ui";
import { isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { ChartEditor } from "./chart-editor";
import { StartDraft } from "./start-draft";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function generateMetadata({ params }: Props) {
  return { title: `Edit · ${(await params).id.slice(0, 8)}` };
}

export default async function EditChartPage({ params }: Props) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const client = api();
  let chart;
  try {
    chart = await client.charts.get({ id });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }

  if (chart.source) {
    return (
      <div className="space-y-6">
        <PageHeader crumbs={[{ href: "/charts", label: "Charts" }, { href: `/charts/${id}`, label: chart.name }]} title={`${chart.name} is read-only`} />
        <Panel>
          <p className="text-muted">
            Imported charts get new versions by re-import from {chart.source.name}. To change it, author your own chart (Charts → New chart → Copy an existing chart is coming).
          </p>
        </Panel>
      </div>
    );
  }

  if (!chart.draft) {
    const latest = chart.versions[0];
    return (
      <div className="space-y-6">
        <PageHeader crumbs={[{ href: "/charts", label: "Charts" }, { href: `/charts/${id}`, label: chart.name }]} title={`Edit ${chart.name}`} />
        <Panel>
          {latest ? (
            <div className="space-y-3">
              <p className="text-muted">Published versions are immutable. Edits go into a draft, which you publish as the next version.</p>
              <StartDraft chartId={id} fromVersion={latest.version} fromVersionId={latest.id} />
            </div>
          ) : (
            <p className="text-muted">
              This chart has no versions. <Link href="/charts/new" className="text-brass hover:underline">Create a new chart</Link>.
            </p>
          )}
        </Panel>
      </div>
    );
  }

  const [draft, clusters] = await Promise.all([client.charts.draft({ draftId: chart.draft.id }), client.clusters.list().catch(() => [])]);
  // Full-bleed workbench: break out of the page's max-width container.
  return (
    <div className="relative left-1/2 -my-8 w-screen -translate-x-1/2">
      <ChartEditor draft={draft} clusters={clusters.map((c) => ({ id: c.id, name: c.name, environment: c.environment, kubeVersion: c.kubeVersion }))} />
    </div>
  );
}
