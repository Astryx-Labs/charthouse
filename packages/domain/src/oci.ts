/**
 * Publish chart versions to OCI registries (Helm 3.8+ format), so Flux
 * (`HelmRepository type: oci`) and Argo CD can pull charts authored or
 * imported in Charthouse.
 *
 * Pushing follows the OCI distribution spec: the chart's metadata as the
 * config blob, the .tgz as the single layer, then the manifest under the
 * version's tag. Tags are immutable: a version already published with
 * different bytes is refused, the same bytes are a no-op.
 *
 * Registry URLs are admin-configured. Requests use HTTPS (plain HTTP only for
 * a registry on localhost, for development), time out, and cap response
 * sizes. Push credentials come from a secret named by `credentialsRef`,
 * resolved per provider by the caller (registry-auth.ts); they're never stored.
 */
import { createHash } from "node:crypto";

import { isRegistryProvider, suggestRegistryProvider, validateRegistryOptions } from "@charthouse/core/registry";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, sql } from "drizzle-orm";

import type { BlobStore } from "./blobs";
import { exportChartVersion } from "./charts";
import { DomainError } from "./errors";
import { safeFetch } from "./safe-fetch";
import { client, LOCAL_HOSTS, type Client, type RegistryConnection, type RegistryCredentials } from "./registry-client";
import { chartInOrg, chartVersionInOrg, registryInOrg, type OrgId } from "./scope";

const { ociRegistries, chartPublications, chartVersions, charts } = schema;

export type OciDeps = {
  /** Provider-aware credentials for a connection (registryCredentialSource). Preferred over resolveCredentials. */
  credentials?: (conn: RegistryConnection) => Promise<RegistryCredentials>;
  /** Legacy: username / password from the secret named `ref`, or null. Used when `credentials` is absent. */
  resolveCredentials?: (ref: string) => Promise<RegistryCredentials>;
  /**
   * Check a credentialsRef before a registry is saved: the organization may use
   * the secret and the registry host is one it allows (registryCredentialCheck).
   * Without it, registries with a credentialsRef can't be created.
   */
  checkCredentials?: (conn: RegistryConnection) => Promise<void>;
  fetch?: typeof fetch;
};

/** The credential function OciDeps describes: `credentials`, else username/password via `resolveCredentials`. */
export function ociCredentials(deps: OciDeps): (conn: RegistryConnection) => Promise<RegistryCredentials> {
  if (deps.credentials) return deps.credentials;
  return async (conn) => {
    if (!conn.credentialsRef) return null;
    const creds = deps.resolveCredentials ? await deps.resolveCredentials(conn.credentialsRef) : null;
    if (!creds) throw new DomainError("SOURCE_UNREACHABLE", `No credentials in secret ${conn.credentialsRef}`);
    return creds;
  };
}

export type StoredRegistry = { url: string; credentialsRef: string | null; provider?: string | null; options?: Record<string, unknown> | null; organizationId?: string | null };

/** A stored registry as the registry client sees it (plus the URL's path). */
export function registryConnection(registry: StoredRegistry): RegistryConnection & { path: string } {
  const reg = parseRegistryUrl(registry.url);
  // Docker Hub's API lives on registry-1.docker.io, not the docker.io name images use.
  const host = reg.host === "docker.io" || reg.host === "index.docker.io" ? "registry-1.docker.io" : reg.host;
  return { host, path: reg.path, plainHttp: reg.plainHttp, provider: registry.provider ?? "generic", credentialsRef: registry.credentialsRef, options: registry.options ?? {}, organizationId: registry.organizationId ?? null };
}

export const MEDIA = {
  manifest: "application/vnd.oci.image.manifest.v1+json",
  config: "application/vnd.cncf.helm.config.v1+json",
  chart: "application/vnd.cncf.helm.chart.content.v1.tar+gzip",
} as const;

const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

const sha256 = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

export function parseRegistryUrl(url: string): { host: string; path: string; plainHttp: boolean } {
  const m = /^oci:\/\/([a-z0-9.-]+|\[::1\])(?::(\d{1,5}))?((?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*)\/?$/.exec(url);
  if (!m) throw new DomainError("INVALID_CHART", "Registry URL: oci://host[:port]/path (lowercase)", { problems: [{ field: "url", message: "invalid OCI URL" }] });
  const hostname = m[1]!;
  return { host: m[2] ? `${hostname}:${m[2]}` : hostname, path: m[3]!.replace(/^\//, ""), plainHttp: LOCAL_HOSTS.has(hostname) };
}

/** Helm's tag rule: `+` (SemVer build metadata) isn't allowed in OCI tags, so it becomes `_`. */
export const ociTag = (version: string) => version.replaceAll("+", "_");

// ---------------------------------------------------------------------------
// Registries

export type RegistryInput = { name: string; url: string; provider?: string; options?: Record<string, unknown>; credentialsRef?: string; pullSecretName?: string };

export async function listRegistries(db: Db, orgId: OrgId) {
  const rows = await db
    .select({ r: ociRegistries, publications: sql<number>`(select count(*)::int from "chart_publications" p where p."registry_id" = "oci_registries"."id")` })
    .from(ociRegistries)
    .where(eq(ociRegistries.organizationId, orgId))
    .orderBy(asc(ociRegistries.name));
  return rows.map(({ r, publications }) => ({
    id: r.id,
    name: r.name,
    url: r.url,
    provider: r.provider,
    options: r.options,
    credentialsRef: r.credentialsRef,
    pullSecretName: r.pullSecretName,
    plainHttp: parseRegistryUrl(r.url).plainHttp,
    publications,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function createRegistry(db: Db, orgId: OrgId, input: RegistryInput, deps: Pick<OciDeps, "checkCredentials"> = {}) {
  const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(input.name)) throw problem("name", "Name: lowercase letters, digits and dashes");
  const { host } = parseRegistryUrl(input.url);
  const provider = input.provider || suggestRegistryProvider(host);
  if (!isRegistryProvider(provider)) throw problem("provider", `Unknown provider ${provider}`);
  const options = input.options ?? {};
  const optionProblems = validateRegistryOptions(provider, options);
  if (optionProblems.length) throw new DomainError("INVALID_CHART", optionProblems[0]!.message, { problems: optionProblems });
  if (input.credentialsRef && !SECRET_NAME.test(input.credentialsRef)) throw problem("credentialsRef", "Credentials: the name of a Kubernetes secret, not the password");
  if (input.pullSecretName && !SECRET_NAME.test(input.pullSecretName)) throw problem("pullSecretName", "Pull secret: a Kubernetes secret name");
  if (input.credentialsRef) {
    // The secret must allow this organization and this registry host (its orgs and hosts keys).
    if (!deps.checkCredentials) throw problem("credentialsRef", "Registry credentials aren't configured on this server");
    const conn = registryConnection({ url: input.url, provider, options, credentialsRef: input.credentialsRef, organizationId: orgId });
    await deps.checkCredentials(conn);
  }
  const [dupe] = await db
    .select({ id: ociRegistries.id })
    .from(ociRegistries)
    .where(and(eq(ociRegistries.organizationId, orgId), eq(ociRegistries.name, input.name)));
  if (dupe) throw new DomainError("CONFLICT", `A registry named ${input.name} already exists`);
  const [row] = await db
    .insert(ociRegistries)
    .values({ organizationId: orgId, name: input.name, url: input.url.replace(/\/+$/, ""), provider, options, credentialsRef: input.credentialsRef || null, pullSecretName: input.pullSecretName || null })
    .returning({ id: ociRegistries.id });
  return { id: row!.id };
}

export async function deleteRegistry(db: Db, orgId: OrgId, id: string) {
  const rows = await db
    .delete(ociRegistries)
    .where(and(eq(ociRegistries.id, id), eq(ociRegistries.organizationId, orgId)))
    .returning({ id: ociRegistries.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Registry not found");
}

/** Where each version of a chart has been published. */
export async function listPublications(db: Db, orgId: OrgId, chartId: string) {
  await chartInOrg(db, orgId, chartId);
  const rows = await db
    .select({ p: chartPublications, registry: ociRegistries.name, version: chartVersions.version })
    .from(chartPublications)
    .innerJoin(chartVersions, eq(chartVersions.id, chartPublications.chartVersionId))
    .innerJoin(ociRegistries, eq(ociRegistries.id, chartPublications.registryId))
    .where(eq(chartVersions.chartId, chartId))
    .orderBy(asc(chartPublications.createdAt));
  return rows.map(({ p, registry, version }) => ({
    chartVersionId: p.chartVersionId,
    version,
    registryId: p.registryId,
    registry,
    ref: p.ref,
    digest: p.digest,
    publishedBy: p.publishedBy,
    publishedAt: p.createdAt.toISOString(),
  }));
}

/** The registry URL a chart version is published at (for delivery), preferring the first publication. */
export async function publishedSource(db: Db, chartVersionId: string): Promise<{ url: string; pullSecretName: string | null } | null> {
  const [row] = await db
    .select({ url: ociRegistries.url, pullSecretName: ociRegistries.pullSecretName })
    .from(chartPublications)
    .innerJoin(ociRegistries, eq(ociRegistries.id, chartPublications.registryId))
    .where(eq(chartPublications.chartVersionId, chartVersionId))
    .orderBy(asc(chartPublications.createdAt))
    .limit(1);
  return row ?? null;
}

async function failure(res: Response, what: string): Promise<never> {
  const text = (await res.text()).slice(0, 500);
  let detail = text;
  try {
    detail = (JSON.parse(text) as { errors?: { message?: string }[] }).errors?.map((e) => e.message).join("; ") || text;
  } catch {
    // not JSON
  }
  if (res.status === 401 || res.status === 403) throw new DomainError("SOURCE_UNREACHABLE", `${what}: not allowed (${res.status}). Check the registry credentials and push rights.`);
  throw new DomainError("SOURCE_UNREACHABLE", `${what}: ${res.status} ${detail}`.trim());
}

/** Push bytes as a blob unless the registry already has them. */
async function pushBlob(c: Client, repository: string, bytes: Uint8Array, digest: string) {
  const head = await c.call("HEAD", `/v2/${repository}/blobs/${digest}`);
  if (head.ok) return;
  const start = await c.call("POST", `/v2/${repository}/blobs/uploads/`);
  if (start.status !== 202) await failure(start, "Starting blob upload");
  const location = start.headers.get("location");
  if (!location) throw new DomainError("SOURCE_UNREACHABLE", "Registry gave no upload location");
  const target = new URL(location, c.base);
  if (target.origin !== new URL(c.base).origin) throw new DomainError("SOURCE_UNREACHABLE", "Registry sent the upload to another host; refusing");
  target.searchParams.set("digest", digest);
  const put = await c.call("PUT", "", { absolute: target.toString(), body: bytes, headers: { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength) } });
  if (put.status !== 201) await failure(put, "Uploading blob");
}

export type PushInput = { chartName: string; version: string; metadata: Record<string, unknown>; archive: Uint8Array; created: string };

/** Push one chart version. Returns the reference and manifest digest; refuses to overwrite a tag with different content. */
export async function pushChart(registry: StoredRegistry, deps: OciDeps, input: PushInput): Promise<{ ref: string; digest: string; existed: boolean }> {
  const reg = registryConnection(registry);
  if (!reg.path) throw new DomainError("INVALID_CHART", `Registry ${registry.url} has no path: charts are pushed under oci://host/<path>/<chart>`, { problems: [{ field: "url", message: "a path is needed to publish charts" }] });
  const repository = `${reg.path}/${input.chartName}`;
  const tag = ociTag(input.version);
  const c = client(reg, repository, await ociCredentials(deps)(reg), deps.fetch ?? safeFetch);

  const config = new TextEncoder().encode(JSON.stringify(input.metadata));
  const configDigest = sha256(config);
  const layerDigest = sha256(input.archive);
  const manifest = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MEDIA.manifest,
      config: { mediaType: MEDIA.config, digest: configDigest, size: config.byteLength },
      layers: [{ mediaType: MEDIA.chart, digest: layerDigest, size: input.archive.byteLength }],
      annotations: { "org.opencontainers.image.title": input.chartName, "org.opencontainers.image.version": input.version, "org.opencontainers.image.created": input.created },
    }),
  );
  const manifestDigest = sha256(manifest);
  const ref = `oci://${reg.host}/${repository}:${tag}`;

  // Immutable tags: an existing tag must point at exactly this manifest.
  const existing = await c.call("HEAD", `/v2/${repository}/manifests/${tag}`, { headers: { Accept: MEDIA.manifest } });
  if (existing.ok) {
    const digest = existing.headers.get("docker-content-digest");
    if (digest === manifestDigest) return { ref, digest, existed: true };
    throw new DomainError("CONFLICT", `${ref} already exists with different content (${digest ?? "unknown digest"}). Published versions are immutable: publish a new version instead.`);
  }
  if (existing.status !== 404) await failure(existing, "Checking the tag");

  await pushBlob(c, repository, config, configDigest);
  await pushBlob(c, repository, input.archive, layerDigest);
  const put = await c.call("PUT", `/v2/${repository}/manifests/${tag}`, { body: manifest, headers: { "Content-Type": MEDIA.manifest } });
  if (put.status !== 201) await failure(put, "Pushing the manifest");
  return { ref, digest: put.headers.get("docker-content-digest") ?? manifestDigest, existed: false };
}

/** Publish a chart version to a registry of the same organization and record it. */
export async function publishChartVersion(db: Db, orgId: OrgId, blobs: BlobStore, deps: OciDeps, input: { chartVersionId: string; registryId: string; publishedBy: string }) {
  await chartVersionInOrg(db, orgId, input.chartVersionId);
  const [v] = await db
    .select({ id: chartVersions.id, version: chartVersions.version, status: chartVersions.status, metadata: chartVersions.metadata, createdAt: chartVersions.createdAt, chart: charts.name })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(and(eq(chartVersions.id, input.chartVersionId), eq(charts.organizationId, orgId)));
  if (!v) throw new DomainError("NOT_FOUND", "Chart version not found");
  if (v.status === "draft") throw new DomainError("CONFLICT", "Publish the draft as a version first");
  const registry = await registryInOrg(db, orgId, input.registryId);

  const archive = await exportChartVersion(db, orgId, blobs, v.id);
  const { subcharts: _subcharts, ...metadata } = v.metadata as Record<string, unknown>;
  const out = await pushChart(registry, deps, { chartName: v.chart, version: v.version, metadata, archive: archive.bytes, created: v.createdAt.toISOString() });

  const [prior] = await db.select({ id: chartPublications.id }).from(chartPublications).where(and(eq(chartPublications.chartVersionId, v.id), eq(chartPublications.registryId, registry.id)));
  if (!prior) await db.insert(chartPublications).values({ chartVersionId: v.id, registryId: registry.id, ref: out.ref, digest: out.digest, publishedBy: input.publishedBy });
  return { ref: out.ref, digest: out.digest, existed: out.existed, rebuilt: archive.source === "rebuilt" };
}
