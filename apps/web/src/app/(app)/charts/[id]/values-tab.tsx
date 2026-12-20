import type { EffectiveValues } from "@charthouse/contracts";
import type { Values } from "@charthouse/core/values";
import Link from "next/link";
import { parse } from "yaml";

import { DriverBadge } from "@/components/fleet";
import { Badge, ErrorNotice, Panel, inputClass } from "@/components/ui";
import { YamlView } from "@/components/yaml-view";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getOrganization, getSession } from "@/lib/session";

import { AddLayer, LayerEditor } from "./values-layers";

export async function ValuesTab({ chartId, clusterId, hasVersions }: { chartId: string; clusterId?: string; hasVersions: boolean }) {
  const client = api();
  const [layers, clusters, viewer, org, chart] = await Promise.all([client.values.list({ chartId }), client.clusters.list(), getSession(), getOrganization(), client.charts.get({ id: chartId })]);
  // What the editor checks layers against: the newest version's defaults and values.schema.json.
  let defaults: Values = {};
  try {
    defaults = (parse(chart.valuesYaml) as Values | null) ?? {};
  } catch {
    // broken values.yaml in an imported chart: no key checks
  }
  const latest = chart.versions.find((v) => v.status !== "draft");
  const schemaJson = latest && chart.files.some((f) => f.path === "values.schema.json") ? await client.charts.file({ chartVersionId: latest.id, path: "values.schema.json" }).then((f) => f.content, () => null) : null;
  const role = org?.members.find((m) => m.user.id === viewer?.user.id)?.role;
  const canEdit = role === "owner" || role === "admin";
  const environments = [...new Set(clusters.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  const selected = clusterId ? clusters.find((c) => c.id === clusterId) : clusters[0];

  let effective: EffectiveValues | null = null;
  let effectiveError: string | null = null;
  if (selected && hasVersions) {
    try {
      effective = await client.values.effective({ chartId, clusterId: selected.id });
    } catch (err) {
      effectiveError = errorMessage(err);
    }
  }

  return (
    <div className="flex flex-wrap items-start gap-6">
      <Panel
        title="Values layers"
        action={!canEdit && <span className="text-xs text-muted">owners and admins can edit</span>}
        className="min-w-0 flex-[1_1_28rem]"
      >
        <div className="space-y-3">
          <p className="text-muted">
            Overrides on top of the chart&apos;s defaults, per environment, label group or cluster. The editor completes keys from the chart{schemaJson ? " and checks values.schema.json" : ""}; hover a key for its default. Never put secrets here: reference them (ExternalSecret, SOPS); literal
            credentials are refused.
          </p>
          {layers.length === 0 && <p className="text-muted">No layers yet: every cluster gets the chart&apos;s defaults.</p>}
          {layers.map((l) => (
            <LayerEditor key={l.id} chartId={chartId} layer={l} canEdit={canEdit} defaults={defaults} schemaJson={schemaJson} />
          ))}
          {canEdit && <AddLayer chartId={chartId} clusters={clusters.map((c) => ({ id: c.id, name: c.name }))} environments={environments} />}
        </div>
      </Panel>

      <Panel
        title="What a cluster gets"
        action={
          clusters.length > 0 && (
            <form method="get" className="flex items-center gap-2">
              <input type="hidden" name="tab" value="layers" />
              <select name="cluster" defaultValue={selected?.id} aria-label="Cluster" className={`${inputClass.replace("w-full", "w-auto")} py-1`}>
                {clusters.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.environment ? ` (${c.environment})` : ""}
                  </option>
                ))}
              </select>
              <button type="submit" className="rounded-md border border-line-strong px-2.5 py-1 hover:bg-hover">
                Show
              </button>
            </form>
          )
        }
        className="min-w-0 flex-[1_1_32rem]"
      >
        {clusters.length === 0 ? (
          <p className="text-muted">
            No clusters yet. <Link href="/fleet/new" className="text-brass hover:underline">Register one</Link> to preview what it gets.
          </p>
        ) : !hasVersions ? (
          <p className="text-muted">Publish a version first; the preview renders the newest published version.</p>
        ) : effectiveError ? (
          <ErrorNotice>{effectiveError}</ErrorNotice>
        ) : (
          effective && (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{effective.cluster.name}</span>
                <DriverBadge driver={effective.cluster.driver} />
                <span className="text-muted">
                  {effective.release.namespace}/{effective.release.name} · chart <span className="font-mono">{effective.chartVersion.version}</span>
                </span>
              </div>

              <div>
                <div className="mb-1.5 text-xs tracking-wide text-muted uppercase">Layers applied, in order</div>
                <ol className="flex flex-wrap items-center gap-1.5">
                  <li>
                    <Badge>chart defaults</Badge>
                  </li>
                  {effective.layers.map((l) => (
                    <li key={l.label} className="flex items-center gap-1.5">
                      <span className="text-muted">→</span>
                      <Badge tone="info">{l.label}</Badge>
                    </li>
                  ))}
                </ol>
              </div>

              {effective.hasSchema ? (
                effective.schemaErrors.length === 0 ? (
                  <p className="text-safe">Merged values match the chart&apos;s values.schema.json.</p>
                ) : (
                  <div className="rounded-md border border-break/40 bg-break/5 px-3 py-2">
                    <p className="font-medium text-break">Merged values don&apos;t match values.schema.json</p>
                    <ul className="mt-1 space-y-0.5 text-fg-2">
                      {effective.schemaErrors.map((e, i) => (
                        <li key={i}>
                          <code className="font-mono text-xs">{e.path}</code>: {e.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              ) : (
                <p className="text-muted">This chart version has no values.schema.json, so the merged values aren&apos;t validated.</p>
              )}

              {effective.secretHolds.length > 0 ? (
                <div className="rounded-md border border-break/40 bg-break/5 px-3 py-2">
                  <p className="font-medium text-break">Secrets hold delivery to this cluster</p>
                  <p className="mt-0.5 text-xs text-fg-2">Rollouts hold this cluster back (and a wave holding it doesn&apos;t pass its gate) until these are fixed, whatever its driver.</p>
                  <ul className="mt-1 space-y-0.5 text-fg-2">
                    {effective.secretHolds.map((h) => (
                      <li key={h}>{h}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                effective.secretDelivery && (
                  <div className="rounded-md border border-line px-3 py-2">
                    <p className="font-medium">{effective.secretDelivery.via === "agent" ? "Secrets are applied by the agent" : "Secrets go through Git"}</p>
                    <p className="mt-0.5 text-fg-2">{effective.secretDelivery.summary}</p>
                    {effective.secretDelivery.via === "agent" && (
                      <p className="mt-0.5 text-xs text-muted">Only references and SOPS ciphertext travel in the signed command; the agent decrypts with the cluster&apos;s own age key and never writes plaintext to disk.</p>
                    )}
                  </div>
                )
              )}

              <details open>
                <summary className="cursor-pointer font-medium">Overrides ({effective.layers.length ? "merged layers" : "none"})</summary>
                <div className="mt-2">{effective.overridesYaml ? <YamlView source={effective.overridesYaml} maxHeight="16rem" /> : <p className="text-muted">The chart&apos;s defaults, unchanged.</p>}</div>
              </details>
              <details>
                <summary className="cursor-pointer font-medium">Full values (defaults + overrides)</summary>
                <div className="mt-2">
                  <YamlView source={effective.mergedYaml} maxHeight="24rem" />
                </div>
              </details>

              <div className="space-y-2">
                <div className="text-xs tracking-wide text-muted uppercase">What the {effective.cluster.driver} driver receives</div>
                {effective.delivery.map((f) => (
                  <details key={f.path} className="rounded-md border border-line">
                    <summary className="cursor-pointer px-3 py-2">
                      <span className="font-mono text-xs">{f.path}</span>
                      {f.note && <span className="ml-2 text-xs text-muted">{f.note}</span>}
                    </summary>
                    <div className="border-t border-line p-2">
                      <YamlView source={f.content} maxHeight="20rem" />
                    </div>
                  </details>
                ))}
              </div>
            </div>
          )
        )}
      </Panel>
    </div>
  );
}
