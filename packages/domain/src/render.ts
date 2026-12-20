/**
 * Client of the sandboxed renderer (apps/renderer). The API never evaluates chart templates itself: it
 * sends the packaged chart, merged values and the target's Capabilities to the renderer and gets
 * manifests back (AGENTS.md).
 *
 * Successful renders are cached per organization by (chart digest, release, values digest, Capabilities
 * digest), so clusters with the same inputs share one render and a re-plan doesn't render again. The cache
 * keeps the parsed objects with Secret data replaced by digests, never the YAML.
 *
 * With no RENDERER_URL every call returns `not_configured`; nothing here throws for a renderer problem.
 */
import { createHash } from "node:crypto";

import type { RenderedObject } from "@charthouse/core/rendered";
import type { Values } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { parseAllDocuments, stringify } from "yaml";

import type { BlobStore } from "./blobs";
import { exportChartVersion } from "./charts";
import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { renderCache, renderedReleases, chartVersions, charts } = schema;

export type RendererDeps = {
  /** RENDERER_URL (e.g. http://charthouse-renderer:8090); null: rendering is off. */
  url: string | null;
  /** RENDERER_TOKEN, from a mounted secret. */
  token: string | null;
  /** Where chart archives are read from. */
  blobs: BlobStore;
  fetch?: typeof fetch;
  /** Per request, above the renderer's own limit. Default 30 s. */
  timeoutMs?: number;
};

export type Capabilities = { kubeVersion: string | null; apiVersions: string[] };
export type ReleaseRef = { name: string; namespace: string };

export const NOT_CONFIGURED = "Rendering is not configured (set RENDERER_URL and RENDERER_TOKEN on the API to enable rendered checks)";
const MAX_API_VERSIONS = 2000;
/** Parsed objects kept in the cache per render; larger renders keep the manifest list only. */
const MAX_CACHED_OBJECTS_BYTES = 4 * 1024 * 1024;

export type RawRender =
  | { status: "ok"; manifests: RenderedObject[]; yaml: string; yamlTruncated: boolean; crdsOmitted?: boolean; errors: string[] }
  /** chart: the chart itself failed (template error, invalid output): Helm would fail too. unavailable: the renderer couldn't do it (down, busy, limits). */
  | { status: "failed"; reason: "chart" | "unavailable"; errors: string[] }
  | { status: "not_configured"; message: string };

export const rendererConfigured = (deps: RendererDeps | null | undefined): deps is RendererDeps & { url: string; token: string } => !!deps?.url && !!deps.token;

/** One call to the renderer. Never throws. */
export async function renderRelease(deps: RendererDeps | null | undefined, input: { archive: Uint8Array; release: ReleaseRef; values: Values | string; capabilities: Capabilities }): Promise<RawRender> {
  if (!rendererConfigured(deps)) return { status: "not_configured", message: NOT_CONFIGURED };
  const body = {
    archive: Buffer.from(input.archive).toString("base64"),
    release: input.release,
    values: typeof input.values === "string" ? input.values : stringify(input.values),
    capabilities: { ...(input.capabilities.kubeVersion ? { kubeVersion: input.capabilities.kubeVersion } : {}), apiVersions: input.capabilities.apiVersions.slice(0, MAX_API_VERSIONS) },
  };
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${deps.url.replace(/\/$/, "")}/render`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${deps.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
    });
  } catch (err) {
    return { status: "failed", reason: "unavailable", errors: [`renderer unreachable: ${(err as Error).message}`] };
  }
  let json: { manifests?: RenderedObject[]; yaml?: string; yamlTruncated?: boolean; crdsOmitted?: boolean; errors?: string[]; failure?: string; error?: string } = {};
  try {
    json = (await res.json()) as typeof json;
  } catch {
    // Handled below.
  }
  if (!res.ok) return { status: "failed", reason: "unavailable", errors: [`renderer answered ${res.status}${json.error ? `: ${json.error}` : ""}`] };
  const errors = (json.errors ?? []).map((e) => e.slice(0, 2000)).slice(0, 10);
  if (json.failure) return { status: "failed", reason: json.failure === "helm" || json.failure === "invalid_output" ? "chart" : "unavailable", errors };
  return { status: "ok", manifests: json.manifests ?? [], yaml: json.yaml ?? "", yamlTruncated: !!json.yamlTruncated, crdsOmitted: !!json.crdsOmitted, errors };
}

export type RawLint =
  | { status: "ok"; messages: { severity: "error" | "warning" | "info"; path: string; message: string }[] }
  | { status: "failed"; reason: "chart" | "unavailable"; errors: string[] }
  | { status: "not_configured"; message: string };

/** `helm lint` of a packaged chart in the renderer's sandbox (POST /lint). Never throws. */
export async function lintRelease(deps: RendererDeps | null | undefined, input: { archive: Uint8Array; release: ReleaseRef; values: Values | string; kubeVersion: string | null }): Promise<RawLint> {
  if (!rendererConfigured(deps)) return { status: "not_configured", message: NOT_CONFIGURED };
  const body = {
    archive: Buffer.from(input.archive).toString("base64"),
    release: input.release,
    values: typeof input.values === "string" ? input.values : stringify(input.values),
    capabilities: { ...(input.kubeVersion ? { kubeVersion: input.kubeVersion } : {}), apiVersions: [] },
  };
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${deps.url.replace(/\/$/, "")}/lint`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${deps.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 30_000),
    });
  } catch (err) {
    return { status: "failed", reason: "unavailable", errors: [`renderer unreachable: ${(err as Error).message}`] };
  }
  let json: { messages?: { severity?: string; path?: string; message?: string }[]; errors?: string[]; failure?: string; error?: string } = {};
  try {
    json = (await res.json()) as typeof json;
  } catch {
    // Handled below.
  }
  // An older renderer without /lint answers 404: that's "unavailable", not a chart problem.
  if (!res.ok) return { status: "failed", reason: "unavailable", errors: [`renderer answered ${res.status}${json.error ? `: ${json.error}` : ""}`] };
  if (json.failure) return { status: "failed", reason: json.failure === "helm" ? "chart" : "unavailable", errors: (json.errors ?? []).map((e) => e.slice(0, 2000)).slice(0, 10) };
  const severities = new Set(["error", "warning", "info"]);
  const messages = (json.messages ?? [])
    .filter((m) => typeof m.message === "string" && severities.has(m.severity ?? ""))
    .slice(0, 200)
    .map((m) => ({ severity: m.severity as "error" | "warning" | "info", path: String(m.path ?? "").slice(0, 255), message: m.message!.slice(0, 2000) }));
  return { status: "ok", messages };
}

// ---------------------------------------------------------------------------
// Digests and redaction

const sha256 = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

/** JSON with sorted keys, so equal values hash equally. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

export const valuesDigest = (values: Values) => sha256(canonical(values));
export const capabilitiesDigest = (c: Capabilities) => sha256(`${c.kubeVersion ?? ""}\n${[...new Set(c.apiVersions)].sort().join("\n")}`);

/** Secret data/stringData values become digests: still comparable (changed or not), never readable. */
export function redactSecrets(objects: unknown[]): unknown[] {
  return objects.map((o) => {
    const obj = o as { kind?: unknown; data?: unknown; stringData?: unknown };
    if (obj?.kind !== "Secret") return o;
    const hide = (m: unknown) => (m && typeof m === "object" ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, `sha256:${sha256(String(v)).slice(0, 16)}`])) : m);
    return { ...obj, ...(obj.data !== undefined ? { data: hide(obj.data) } : {}), ...(obj.stringData !== undefined ? { stringData: hide(obj.stringData) } : {}) };
  });
}

export function parseObjects(yaml: string): unknown[] {
  const out: unknown[] = [];
  for (const doc of parseAllDocuments(yaml)) {
    if (doc.errors.length) continue;
    const v = doc.toJS({ maxAliasCount: 100 }) as { kind?: string; items?: unknown[] } | null;
    if (!v || typeof v !== "object") continue;
    if (v.kind === "List" && Array.isArray(v.items)) out.push(...v.items);
    else out.push(v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cached renders of a chart version

export type CachedRender =
  | { status: "ok"; renderId: string; manifests: RenderedObject[]; objects: unknown[] | null; cached: boolean }
  | { status: "failed"; reason: "chart" | "unavailable"; errors: string[] }
  | { status: "not_configured"; message: string };

/**
 * Render one chart version of the organization for a release with these values and Capabilities, from
 * the cache when the same inputs were rendered before. `record`: remember it as that release's last
 * render on the cluster (ownership conflicts compare against those).
 */
export async function renderChartVersion(
  db: Db,
  orgId: OrgId,
  deps: RendererDeps | null | undefined,
  input: { chartVersionId: string; release: ReleaseRef; values: Values; capabilities: Capabilities; record?: { clusterId: string } },
  memo?: Map<string, Promise<CachedRender>>,
): Promise<CachedRender> {
  if (!rendererConfigured(deps)) return { status: "not_configured", message: NOT_CONFIGURED };
  const [row] = await db
    .select({ digest: chartVersions.digest })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, input.chartVersionId), eq(charts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Chart version not found");

  let archive: Uint8Array | null = null;
  const chartDigest = row.digest ?? sha256((archive = (await exportChartVersion(db, orgId, deps.blobs, input.chartVersionId)).bytes));
  const key = { chartDigest, releaseName: input.release.name, releaseNamespace: input.release.namespace, valuesDigest: valuesDigest(input.values), capabilitiesDigest: capabilitiesDigest(input.capabilities) };
  const memoKey = Object.values(key).join("|");

  const run = async (): Promise<CachedRender> => {
    const [hit] = await db
      .select({ id: renderCache.id, manifests: renderCache.manifests, objects: renderCache.objects })
      .from(renderCache)
      .where(and(eq(renderCache.organizationId, orgId), eq(renderCache.chartDigest, key.chartDigest), eq(renderCache.releaseName, key.releaseName), eq(renderCache.releaseNamespace, key.releaseNamespace), eq(renderCache.valuesDigest, key.valuesDigest), eq(renderCache.capabilitiesDigest, key.capabilitiesDigest)));
    if (hit) return { status: "ok", renderId: hit.id, manifests: hit.manifests, objects: hit.objects, cached: true };

    archive ??= (await exportChartVersion(db, orgId, deps.blobs, input.chartVersionId)).bytes;
    const raw = await renderRelease(deps, { archive, release: input.release, values: input.values, capabilities: input.capabilities });
    if (raw.status !== "ok") return raw.status === "not_configured" ? raw : { status: "failed", reason: raw.reason, errors: raw.errors };
    let objects: unknown[] | null = raw.yamlTruncated ? null : redactSecrets(parseObjects(raw.yaml));
    // Too big to keep: CRDs are the usual bulk and are tracked from the archive, so drop them before giving up.
    if (objects && JSON.stringify(objects).length > MAX_CACHED_OBJECTS_BYTES) objects = objects.filter((o) => (o as { kind?: unknown } | null)?.kind !== "CustomResourceDefinition");
    if (objects && JSON.stringify(objects).length > MAX_CACHED_OBJECTS_BYTES) objects = null;
    const [saved] = await db
      .insert(renderCache)
      .values({ organizationId: orgId, ...key, manifests: raw.manifests, objects })
      .onConflictDoUpdate({ target: [renderCache.organizationId, renderCache.chartDigest, renderCache.releaseNamespace, renderCache.releaseName, renderCache.valuesDigest, renderCache.capabilitiesDigest], set: { renderedAt: new Date() } })
      .returning({ id: renderCache.id });
    return { status: "ok", renderId: saved!.id, manifests: raw.manifests, objects, cached: false };
  };

  let pending = memo?.get(memoKey);
  if (!pending) {
    pending = run();
    memo?.set(memoKey, pending);
  }
  const out = await pending;
  if (out.status === "ok" && input.record) {
    await db
      .insert(renderedReleases)
      .values({ clusterId: input.record.clusterId, namespace: input.release.namespace, name: input.release.name, chartVersionId: input.chartVersionId, renderId: out.renderId })
      .onConflictDoUpdate({ target: [renderedReleases.clusterId, renderedReleases.namespace, renderedReleases.name, renderedReleases.chartVersionId], set: { renderId: out.renderId, renderedAt: new Date() } });
  }
  return out;
}
