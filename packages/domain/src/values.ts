/**
 * Values layers per chart (Phase 4): overrides for an environment, a label
 * group or one cluster, merged over the chart's defaults for each cluster,
 * validated against the chart's values.schema.json, and rendered into what
 * the cluster's delivery driver would receive.
 */
import { applicableLayers, findSecretLikeValues, mergeValues, renderDelivery, type LayerScope, type Values } from "@charthouse/core/values";
import type { FluxReleaseSettings } from "@charthouse/core/flux-release";
import type { ArgoReleaseSettings } from "@charthouse/core/argocd";
import { secretDelivery } from "@charthouse/core/secrets";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { parse, stringify } from "yaml";

import { DomainError } from "./errors";
import { publishedSource } from "./oci";
import { chartInOrg, clusterInOrg, sees, type OrgId, type Visible } from "./scope";
import { secretPlanFor } from "./secrets";
import { compileValuesSchema, type SchemaError } from "./values-schema";
import { releaseKey } from "./release-key";

const { valuesLayers, charts, chartVersions, chartFiles, chartSources, clusters, observedReleases, crdRevisions, crds, gitopsRepos, fluxReleaseSettings } = schema;

const MAX_LAYER_BYTES = 256 * 1024;

export function parseLayer(yaml: string): Values {
  if (!yaml.trim()) return {};
  let v: unknown;
  try {
    v = parse(yaml);
  } catch (err) {
    throw new DomainError("INVALID_CHART", `Not valid YAML: ${(err as Error).message.split("\n")[0]}`, { problems: [{ field: "values", message: "invalid YAML" }] });
  }
  if (v === null || v === undefined) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new DomainError("INVALID_CHART", "A values layer must be a YAML map", { problems: [{ field: "values", message: "not a map" }] });
  return v as Values;
}

/** Cluster-scoped layers on clusters outside `visible` are left out (environment and label layers are chart configuration). */
export async function listLayers(db: Db, orgId: OrgId, chartId: string, visible?: Visible) {
  await chartInOrg(db, orgId, chartId);
  const rows = await db.select().from(valuesLayers).where(eq(valuesLayers.chartId, chartId)).orderBy(asc(valuesLayers.scopeKind), asc(valuesLayers.scopeValue));
  const clusterNames = new Map((await db.select({ id: clusters.id, name: clusters.name }).from(clusters).where(eq(clusters.organizationId, orgId))).map((c) => [c.id, c.name]));
  const order = { environment: 0, label: 1, cluster: 2 } as const;
  return rows
    .filter((r) => r.scopeKind !== "cluster" || sees(visible, r.scopeValue))
    .map((r) => ({
      id: r.id,
      scope: { kind: r.scopeKind, value: r.scopeValue } as LayerScope,
      label: r.scopeKind === "cluster" ? `cluster ${clusterNames.get(r.scopeValue) ?? "(removed)"}` : `${r.scopeKind} ${r.scopeValue}`,
      valuesYaml: r.valuesYaml,
      updatedBy: r.updatedBy,
      updatedAt: r.updatedAt.toISOString(),
    }))
    .sort((a, b) => order[a.scope.kind] - order[b.scope.kind] || a.label.localeCompare(b.label));
}

export async function saveLayer(db: Db, orgId: OrgId, input: { chartId: string; scope: LayerScope; valuesYaml: string; updatedBy: string }) {
  await chartInOrg(db, orgId, input.chartId);
  if (Buffer.byteLength(input.valuesYaml) > MAX_LAYER_BYTES) throw new DomainError("INVALID_CHART", "A values layer is limited to 256 KiB", { problems: [] });

  const { kind, value } = input.scope;
  if (kind === "environment" && !/^[a-z0-9][-a-z0-9]{0,62}$/.test(value)) throw new DomainError("INVALID_CHART", "Environment: lowercase letters, digits and dashes", { problems: [{ field: "scope", message: "invalid environment" }] });
  if (kind === "label" && !/^[A-Za-z0-9._/-]{1,63}=[A-Za-z0-9._-]{0,63}$/.test(value)) throw new DomainError("INVALID_CHART", "Label: key=value", { problems: [{ field: "scope", message: "invalid label" }] });
  if (kind === "cluster") await clusterInOrg(db, orgId, value);

  const values = parseLayer(input.valuesYaml);
  const secrets = findSecretLikeValues(values);
  if (secrets.length) {
    throw new DomainError("INVALID_CHART", `These look like credentials: ${secrets.join(", ")}. Values layers are stored and copied into Git: put secrets on the chart's Secrets tab (External Secrets reference or SOPS, encrypted in your browser) instead.`, {
      problems: secrets.map((s) => ({ field: s, message: "literal credential" })),
    });
  }

  const [existing] = await db
    .select({ id: valuesLayers.id })
    .from(valuesLayers)
    .where(and(eq(valuesLayers.chartId, input.chartId), eq(valuesLayers.scopeKind, kind), eq(valuesLayers.scopeValue, value)));
  if (existing) {
    await db.update(valuesLayers).set({ valuesYaml: input.valuesYaml, updatedBy: input.updatedBy }).where(eq(valuesLayers.id, existing.id));
    return { id: existing.id };
  }
  const [row] = await db.insert(valuesLayers).values({ chartId: input.chartId, scopeKind: kind, scopeValue: value, valuesYaml: input.valuesYaml, updatedBy: input.updatedBy }).returning({ id: valuesLayers.id });
  return { id: row!.id };
}

export async function deleteLayer(db: Db, orgId: OrgId, id: string) {
  const rows = await db
    .delete(valuesLayers)
    .where(and(eq(valuesLayers.id, id), inArray(valuesLayers.chartId, db.select({ id: charts.id }).from(charts).where(eq(charts.organizationId, orgId)))))
    .returning({ id: valuesLayers.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Values layer not found");
}

// ---------------------------------------------------------------------------
// Effective values for one cluster

/** A validator for a chart version's values.schema.json, or null when it has none (or it can't be compiled). */
export async function versionSchemaValidator(db: Db, chartVersionId: string) {
  const [file] = await db.select({ content: chartFiles.content }).from(chartFiles).where(and(eq(chartFiles.chartVersionId, chartVersionId), eq(chartFiles.path, "values.schema.json")));
  if (!file) return null;
  const compiled = compileValuesSchema(file.content);
  if ("error" in compiled) return null;
  return (values: Values) => compiled.validate(values).map(formatError);
}

const formatError = (e: SchemaError) => ({ path: e.pointer.replace(/^\//, "").replaceAll("/", ".") || "(root)", message: e.message });

/** `release`: the release to render for (a rollout target's, which for a new install isn't observed yet); default: as observed. */
export async function effectiveValues(db: Db, orgId: OrgId, input: { chartId: string; clusterId: string; chartVersionId?: string; release?: { name: string; namespace: string } }, visible?: Visible) {
  const [chart] = await db
    .select({ id: charts.id, name: charts.name, repoUrl: chartSources.url })
    .from(charts)
    .leftJoin(chartSources, eq(chartSources.id, charts.sourceId))
    .where(and(eq(charts.id, input.chartId), eq(charts.organizationId, orgId)));
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");
  const cluster = await clusterInOrg(db, orgId, input.clusterId, visible);

  // The version to render: the one asked for, else the newest published.
  const versions = await db
    .select({ id: chartVersions.id, version: chartVersions.version, valuesYaml: chartVersions.valuesYaml })
    .from(chartVersions)
    .where(and(eq(chartVersions.chartId, chart.id), ne(chartVersions.status, "draft")));
  const version = input.chartVersionId
    ? versions.find((v) => v.id === input.chartVersionId)
    : versions.filter((v) => parseSemVer(v.version)).sort((a, b) => compareSemVer(parseSemVer(b.version)!, parseSemVer(a.version)!))[0];
  if (!version) throw new DomainError("NOT_FOUND", "No published version of this chart");

  const layers = applicableLayers(await listLayers(db, orgId, chart.id), { id: cluster.id, name: cluster.name, environment: cluster.environment, labels: cluster.labels });
  const parsedLayers = layers.map((l) => ({ label: l.label, valuesYaml: l.valuesYaml, values: parseLayer(l.valuesYaml) }));
  const overrides = parsedLayers.reduce<Values>((acc, l) => mergeValues(acc, l.values), {});
  let defaults: Values = {};
  try {
    defaults = (parse(version.valuesYaml) as Values) ?? {};
  } catch {
    // an imported chart with broken values.yaml: render overrides only
  }
  const merged = mergeValues(defaults, overrides);

  const [schemaFile] = await db.select({ content: chartFiles.content }).from(chartFiles).where(and(eq(chartFiles.chartVersionId, version.id), eq(chartFiles.path, "values.schema.json")));
  let schemaErrors: { path: string; message: string }[] = [];
  let hasSchema = false;
  if (schemaFile) {
    hasSchema = true;
    const compiled = compileValuesSchema(schemaFile.content);
    schemaErrors = "error" in compiled ? [{ path: "values.schema.json", message: compiled.error }] : compiled.validate(merged).map(formatError);
  }

  // Release identity: the one asked for (a rollout target's), else as the agent saw it on this cluster, else the chart name.
  const [observed] = input.release
    ? [input.release]
    : await db
    .select({ name: releaseKey.name, namespace: releaseKey.namespace })
    .from(observedReleases)
    .where(and(eq(observedReleases.clusterId, cluster.id), eq(observedReleases.chart, chart.name)))
    .limit(1);
  const release = observed ? { name: observed.name, namespace: observed.namespace } : { name: chart.name, namespace: chart.name };

  // CRDs shipped in crds/ (templated ones are rendered by Helm with the release), and the cluster's GitOps repo.
  const versionCrds = await db
    .select({ name: crds.name, manifest: crdRevisions.manifest })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .where(and(eq(crdRevisions.chartVersionId, version.id), eq(crdRevisions.templated, false)));
  const [repo] = cluster.gitopsRepoId
    ? await db
        .select()
        .from(gitopsRepos)
        .where(and(eq(gitopsRepos.id, cluster.gitopsRepoId), eq(gitopsRepos.organizationId, orgId)))
    : [];
  // This release's own Flux settings (an adopted release keeps its chart form and spec fields): none for Charthouse's own.
  const flux = cluster.driver === "flux" ? await fluxSettingsFor(db, orgId, { clusterId: cluster.id, chartId: chart.id, release }) : null;
  // Where clusters pull the chart: a chartRef release's own OCIRepository, else a registry it's published to, else its original Helm repo.
  const published = await publishedSource(db, version.id);
  const ociUrl = flux?.chartForm === "chartRef" && typeof flux.ociRepository?.spec.url === "string" ? flux.ociRepository.spec.url : null;
  const pull = ociUrl ? { repoUrl: ociUrl, pullSecret: null } : published ? { repoUrl: published.url, pullSecret: published.pullSecretName } : { repoUrl: chart.repoUrl, pullSecret: null };
  // Image tags owned by external automation (keep-current.ts): its markers / annotations are carried into Charthouse's files until handed over.
  const [own] = await db
    .select({ owner: schema.releaseImageOwnership.owner, markers: schema.releaseImageOwnership.markers, annotations: schema.releaseImageOwnership.annotations })
    .from(schema.releaseImageOwnership)
    .where(and(eq(schema.releaseImageOwnership.organizationId, orgId), eq(schema.releaseImageOwnership.clusterId, cluster.id), eq(schema.releaseImageOwnership.releaseNamespace, release.namespace), eq(schema.releaseImageOwnership.releaseName, release.name)));
  const imageAutomation = own?.owner === "automation" ? { markers: own.markers, annotations: own.annotations } : null;
  // Chart secrets for this target: references and SOPS ciphertext only, with what holds delivery.
  const secrets = await secretPlanFor(db, orgId, { chartId: chart.id, clusterId: cluster.id, release });

  return {
    chartVersion: { id: version.id, version: version.version },
    cluster: { id: cluster.id, name: cluster.name, driver: cluster.driver, environment: cluster.environment },
    repo: repo ? { id: repo.id, name: repo.name, url: repo.url, baseBranch: repo.baseBranch } : null,
    /** Where clusters pull this version from; null when it's published nowhere. */
    chartSource: pull.repoUrl,
    release,
    layers: parsedLayers.map((l) => ({ label: l.label, valuesYaml: l.valuesYaml })),
    overridesYaml: Object.keys(overrides).length ? stringify(overrides, { lineWidth: 0 }) : "",
    mergedYaml: stringify(merged, { lineWidth: 0 }),
    hasSchema,
    schemaErrors,
    secretHolds: secrets.holds,
    secretNotes: secrets.notes,
    /** How the secrets reach the cluster (Git, or the agent before helm upgrade); null when the chart has none here. */
    secretDelivery: secretDelivery(secrets, cluster.driver),
    delivery: renderDelivery({
      driver: cluster.driver,
      cluster: { id: cluster.id, name: cluster.name, environment: cluster.environment, labels: cluster.labels },
      chart: { name: chart.name, version: version.version, ...pull },
      release,
      layers: parsedLayers,
      overrides,
      crds: versionCrds,
      repo: repo ? { url: repo.url, branch: repo.baseBranch, pathPrefix: repo.pathPrefix } : undefined,
      secrets,
      flux,
      imageAutomation,
      argocd: cluster.driver === "argocd" ? { cluster: cluster.argocd ?? null, release: await argoSettingsFor(db, orgId, { clusterId: cluster.id, chartId: chart.id, release }) } : null,
    }),
    /** Flux: the form this release is rendered in (chartRef only for a release adopted with it). */
    fluxForm: flux?.chartForm ?? (cluster.driver === "flux" ? "chart" : null),
  };
}

/** An adopted Argo CD release's Application settings (core/argocd), or null: Charthouse's own, the cluster's settings apply. */
export async function argoSettingsFor(db: Db, orgId: OrgId, input: { clusterId: string; chartId: string; release: { name: string; namespace: string } }): Promise<ArgoReleaseSettings | null> {
  const t = schema.argocdReleaseSettings;
  const [row] = await db
    .select()
    .from(t)
    .where(and(eq(t.organizationId, orgId), eq(t.clusterId, input.clusterId), eq(t.releaseNamespace, input.release.namespace), eq(t.releaseName, input.release.name)));
  if (!row || row.chartId !== input.chartId) return null;
  return { applicationName: row.applicationName, applicationNamespace: row.applicationNamespace, project: row.project, destination: row.destination, syncPolicy: row.syncPolicy ?? null, carriedSpec: row.carriedSpec ?? {}, labels: row.labels ?? {}, annotations: row.annotations ?? {} };
}

/** A Flux release's stored settings (core/flux-release), or null: Charthouse's default form, nothing carried. */
export async function fluxSettingsFor(db: Db, orgId: OrgId, input: { clusterId: string; chartId: string; release: { name: string; namespace: string } }): Promise<FluxReleaseSettings | null> {
  const [row] = await db
    .select({ chartForm: fluxReleaseSettings.chartForm, ociRepository: fluxReleaseSettings.ociRepository, carriedSpec: fluxReleaseSettings.carriedSpec, chartId: fluxReleaseSettings.chartId })
    .from(fluxReleaseSettings)
    .where(and(eq(fluxReleaseSettings.organizationId, orgId), eq(fluxReleaseSettings.clusterId, input.clusterId), eq(fluxReleaseSettings.releaseNamespace, input.release.namespace), eq(fluxReleaseSettings.releaseName, input.release.name)));
  if (!row || row.chartId !== input.chartId) return null;
  return { chartForm: row.chartForm, ociRepository: row.ociRepository ?? null, carriedSpec: row.carriedSpec ?? {} };
}
