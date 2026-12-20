/**
 * Pre-publish checks on an authored chart's draft, before anything is frozen:
 *
 *   renderDraft   package the draft in memory (as publish does) and send it to the sandboxed renderer with
 *                 chosen values (the chart's defaults, or a cluster's values layers merged over them as
 *                 rollout plans do) and Capabilities (the cluster's, else helm's defaults or a chosen kube
 *                 version). Returns the rendered documents (Secrets redacted), `helm lint` findings,
 *                 values-schema errors per values source, misconfigurations (core/misconfig) and the
 *                 rendered checks that need no cluster state (removed APIs for the kube version; APIs the
 *                 cluster doesn't serve when its agent reports them).
 *   publishGate   what publishDraft runs after its own lint: helm lint and a render with the defaults.
 *
 * Templates are evaluated only by the renderer (AGENTS.md); drafts are never put in the render cache
 * (they change on every save). Without a renderer, schema validation still runs; publish proceeds with
 * a note, as rollout plans treat a missing renderer.
 */
import { pointerToPath, renderedDocuments, valuesLine, type RenderedDocument } from "@charthouse/core/draft-checks";
import { misconfigurations, type Misconfiguration } from "@charthouse/core/misconfig";
import { removedApis, unservedApis, type RenderedObject } from "@charthouse/core/rendered";
import { bumpSemVer } from "@charthouse/core/semver";
import { applicableLayers, mergeValues, type Values } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { parse } from "yaml";

import { draftFiles, latestPublished, loadDraft, packageDraft } from "./draft-package";
import { DomainError } from "./errors";
import { lintRelease, NOT_CONFIGURED, parseObjects, renderRelease, rendererConfigured, type Capabilities, type RawLint, type ReleaseRef, type RendererDeps } from "./render";
import { clusterCapabilities } from "./rendered-checks";
import { clusterInOrg, type OrgId } from "./scope";
import { listLayers, parseLayer } from "./values";
import { compileValuesSchema } from "./values-schema";
import { releaseKey } from "./release-key";

const { observedReleases } = schema;

export type DraftSchemaProblem = { source: string; path: string; message: string; line: number | null };
export type DraftLintMessage = { severity: "error" | "warning" | "info"; path: string; message: string; line: number | null };

export type DraftRender = {
  /** ok: rendered. failed: see message/errors (the chart, or the renderer). not_configured: no renderer. invalid: the draft can't be packaged or its values don't parse. */
  status: "ok" | "failed" | "not_configured" | "invalid";
  message: string | null;
  errors: string[];
  cluster: { id: string; name: string; kubeVersion: string | null } | null;
  release: ReleaseRef;
  capabilities: { kubeVersion: string | null; apiVersions: number };
  /** values.yaml first, then each values layer that applies to the cluster, in merge order. */
  valuesSources: string[];
  /** The version written into the packaged preview's Chart.yaml. */
  version: string;
  documents: RenderedDocument[];
  yamlTruncated: boolean;
  crdsOmitted: boolean;
  schema: DraftSchemaProblem[];
  lint: { status: "ok" | "failed" | "not_configured"; messages: DraftLintMessage[]; errors: string[] };
  misconfigurations: Misconfiguration[];
  removedApis: { apiVersion: string; kind: string; name: string; namespace: string | null; removedIn: string; replacement: string | null; removed: boolean }[];
  unservedApis: RenderedObject[];
};

/** A release name for previews: the chart name, made DNS-safe. */
export const previewRelease = (chart: string): ReleaseRef => ({ name: chart.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 53) || "release", namespace: "default" });

/**
 * helm lint names template errors by the chart directory ("templates/") and puts the file and line in
 * the message ("demo/templates/cm.yaml:6:15 …"): point at the draft file instead.
 */
export function locateLintMessage(chart: string, m: { severity: "error" | "warning" | "info"; path: string; message: string }): DraftLintMessage {
  const at = new RegExp(`(?:^|\\s)${chart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/((?:templates|crds)/[^\\s:]+):(\\d+)(?::\\d+)?`).exec(m.message);
  if (at) return { severity: m.severity, path: at[1]!, message: m.message, line: Number(at[2]) };
  return { severity: m.severity, path: m.path, message: m.message, line: null };
}

const asMap = (v: unknown): Values => (v && typeof v === "object" && !Array.isArray(v) ? (v as Values) : {});

/**
 * Validate values against the draft's schema per source: values.yaml alone, then each layer merged over
 * the values before it (errors new at that layer are its own), so a problem names the layer that caused it.
 */
export function schemaProblemsBySource(schemaJson: string | undefined, valuesYaml: string, defaults: Values, layers: { label: string; values: Values }[]): DraftSchemaProblem[] {
  if (schemaJson === undefined) return [];
  const compiled = compileValuesSchema(schemaJson);
  if ("error" in compiled) return [{ source: "values.schema.json", path: "(schema)", message: compiled.error, line: null }];
  const out: DraftSchemaProblem[] = [];
  const seen = new Set<string>();
  let acc = defaults;
  const check = (source: string, values: Values, yamlForLines: string | null) => {
    for (const e of compiled.validate(values)) {
      const key = `${e.pointer}\u0000${e.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ source, path: pointerToPath(e.pointer), message: e.message, line: yamlForLines !== null ? valuesLine(yamlForLines, e.pointer) : null });
    }
  };
  check("values.yaml", acc, valuesYaml);
  for (const l of layers) {
    acc = mergeValues(acc, l.values);
    check(l.label, acc, null);
  }
  return out;
}

function previewVersion(base: string | null): string {
  return `${base ? bumpSemVer(base, "patch") : "0.1.0"}-draft`;
}

export async function renderDraft(db: Db, orgId: OrgId, deps: RendererDeps | null | undefined, input: { draftId: string; clusterId?: string; kubeVersion?: string }): Promise<DraftRender> {
  const draft = await loadDraft(db, orgId, input.draftId);
  const cluster = input.clusterId ? await clusterInOrg(db, orgId, input.clusterId) : null;
  const files = await draftFiles(db, draft.id);
  const base = await latestPublished(db, draft.chartId);
  const version = previewVersion(base?.version ?? null);

  // Values: the chart's defaults, then (for a cluster) its layers in merge order.
  const sources = ["values.yaml"];
  const layers: { label: string; values: Values }[] = [];
  if (cluster) {
    for (const l of applicableLayers(await listLayers(db, orgId, draft.chartId), { id: cluster.id, name: cluster.name, environment: cluster.environment, labels: cluster.labels })) {
      layers.push({ label: l.label, values: parseLayer(l.valuesYaml) });
      sources.push(l.label);
    }
  }

  let release = previewRelease(draft.name);
  let capabilities: Capabilities = { kubeVersion: input.kubeVersion ?? null, apiVersions: [] };
  let served: string[] | null = null;
  if (cluster) {
    const cap = (await clusterCapabilities(db, [cluster.id])).get(cluster.id)!;
    capabilities = { kubeVersion: cap.kubeVersion, apiVersions: cap.apiVersions };
    served = cap.served;
    const [observed] = await db
      .select({ name: releaseKey.name, namespace: releaseKey.namespace })
      .from(observedReleases)
      .where(and(eq(observedReleases.clusterId, cluster.id), eq(observedReleases.chart, draft.name)))
      .limit(1);
    if (observed) release = observed;
  }

  const out: DraftRender = {
    status: "ok",
    message: null,
    errors: [],
    cluster: cluster ? { id: cluster.id, name: cluster.name, kubeVersion: cluster.kubeVersion } : null,
    release,
    capabilities: { kubeVersion: capabilities.kubeVersion, apiVersions: capabilities.apiVersions.length },
    valuesSources: sources,
    version,
    documents: [],
    yamlTruncated: false,
    crdsOmitted: false,
    schema: [],
    lint: { status: "not_configured", messages: [], errors: [] },
    misconfigurations: [],
    removedApis: [],
    unservedApis: [],
  };

  let defaults: Values;
  try {
    defaults = asMap(parse(draft.valuesYaml));
  } catch (err) {
    return { ...out, status: "invalid", message: "values.yaml isn't valid YAML", errors: [(err as Error).message.split("\n")[0]!] };
  }
  out.schema = schemaProblemsBySource(files.find((f) => f.path === "values.schema.json")?.content, draft.valuesYaml, defaults, layers);
  const values = layers.reduce((acc, l) => mergeValues(acc, l.values), defaults);

  let archive: Uint8Array;
  try {
    archive = (await packageDraft(draft, files, version)).bytes;
  } catch (err) {
    if (err instanceof DomainError && err.code === "INVALID_CHART") return { ...out, status: "invalid", message: `The draft can't be packaged: ${err.message}`, errors: ((err.data as { problems?: { field?: string; message: string }[] } | undefined)?.problems ?? []).map((p) => `${p.field ? `${p.field}: ` : ""}${p.message}`) };
    throw err;
  }

  if (!rendererConfigured(deps)) return { ...out, status: "not_configured", message: NOT_CONFIGURED };

  const [render, lint] = await Promise.all([renderRelease(deps, { archive, release, values, capabilities }), lintRelease(deps, { archive, release, values, kubeVersion: capabilities.kubeVersion })]);
  out.lint = lintSummary(draft.name, lint);
  if (render.status === "not_configured") return { ...out, status: "not_configured", message: render.message };
  if (render.status === "failed") return { ...out, status: "failed", message: render.reason === "chart" ? "The draft doesn't render with these values (Helm would fail too)" : "The renderer couldn't render it", errors: render.errors };

  out.documents = renderedDocuments(render.yaml, release.namespace);
  out.yamlTruncated = render.yamlTruncated;
  out.crdsOmitted = !!render.crdsOmitted;
  out.misconfigurations = render.yamlTruncated ? [] : misconfigurations(parseObjects(render.yaml), release.namespace);
  out.removedApis = removedApis(render.manifests, capabilities.kubeVersion).map((r) => ({ apiVersion: r.object.apiVersion, kind: r.object.kind, name: r.object.name, namespace: r.object.namespace, removedIn: r.removedIn, replacement: r.replacement, removed: r.removed }));
  out.unservedApis = unservedApis(render.manifests, served);
  if (render.yamlTruncated) out.errors.push("The rendered output was cut to fit the renderer's limit: some documents and misconfiguration checks are missing");
  return out;
}

function lintSummary(chart: string, lint: RawLint): DraftRender["lint"] {
  if (lint.status === "ok") return { status: "ok", messages: lint.messages.map((m) => locateLintMessage(chart, m)), errors: [] };
  if (lint.status === "not_configured") return { status: "not_configured", messages: [], errors: [] };
  // helm itself failed on the chart (it couldn't even be loaded): that's an error finding.
  if (lint.reason === "chart") return { status: "ok", messages: lint.errors.map((e) => ({ severity: "error" as const, path: "Chart.yaml", message: e, line: null })), errors: [] };
  return { status: "failed", messages: [], errors: lint.errors };
}

/**
 * The renderer part of publish: helm lint and a render of the packaged version with the chart's
 * defaults (no cluster: helm's default Capabilities). Errors throw INVALID_CHART (Helm would refuse to
 * install it). Returns notes for what couldn't be checked: no renderer configured, or it's unavailable.
 */
export async function publishGate(deps: RendererDeps | null | undefined, input: { chart: string; archive: Uint8Array; valuesYaml: string }): Promise<string[]> {
  if (!rendererConfigured(deps)) return [`helm lint and the render check were skipped: ${NOT_CONFIGURED.charAt(0).toLowerCase()}${NOT_CONFIGURED.slice(1)}`];
  const release = previewRelease(input.chart);
  const [lint, render] = await Promise.all([lintRelease(deps, { archive: input.archive, release, values: input.valuesYaml, kubeVersion: null }), renderRelease(deps, { archive: input.archive, release, values: input.valuesYaml, capabilities: { kubeVersion: null, apiVersions: [] } })]);
  const notes: string[] = [];
  const problems: { field: string; message: string }[] = [];
  const summary = lintSummary(input.chart, lint);
  if (summary.status === "failed") notes.push(`helm lint was skipped: ${summary.errors.join("; ") || "the renderer is unavailable"}`);
  for (const m of summary.messages.filter((x) => x.severity === "error")) problems.push({ field: m.path || "chart", message: `helm lint: ${m.message}` });
  if (render.status === "failed" && render.reason === "chart") for (const e of render.errors.length ? render.errors : ["the chart doesn't render"]) problems.push({ field: "templates/", message: `helm template: ${e}` });
  else if (render.status === "failed") notes.push(`The render check was skipped: ${render.errors.join("; ") || "the renderer is unavailable"}`);
  if (problems.length) throw new DomainError("INVALID_CHART", "helm lint or the render with the chart's default values failed: fix these before publishing", { problems });
  return notes;
}
