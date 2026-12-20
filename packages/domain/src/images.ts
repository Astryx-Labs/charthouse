/**
 * Image watches: an authored chart follows a container image. When the image
 * moves, Charthouse writes the new tag (and digest) into values.yaml, sets
 * Chart.yaml appVersion, publishes the next chart version, and optionally
 * pushes it to a chart registry. It never deploys anything: a rollout is
 * still a separate, reviewed step.
 *
 * Decisions are deterministic and explained (@charthouse/core/image-policy).
 * A digest builds at most one chart version per watch (a unique index on the
 * events backs this up). A human's open draft is never touched: the watch
 * waits until it's published or discarded.
 *
 * Checks run from the API's poll loop (`runDueWatches`, one replica at a time
 * via a Postgres advisory lock), from a registry webhook, or on demand; each
 * watch is checked by one caller at a time (its own advisory lock).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import {
  applyYamlEdits,
  decideChange,
  pickTag,
  policyProblem,
  valuesEdits,
  valuesWriteProblem,
  type AppliedEdit,
  type ImagePolicy,
  type ValuesWrite,
} from "@charthouse/core/image-policy";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { discardDraft, getDraft, newDraft, publishDraft, saveDraftFile } from "./authoring";
import type { BlobStore } from "./blobs";
import { DomainError } from "./errors";
import { notify } from "./notify";
import { pausedOrgs } from "./org-jobs";
import { parseRegistryUrl, publishChartVersion, type OciDeps } from "./oci";
import { assertRepository, listTags, resolveDigest, type RegistryClientDeps, type RegistryConnection } from "./registry-client";
import { registryInOrg, type OrgId } from "./scope";

const { imageWatches, imageWatchEvents, ociRegistries, charts, chartVersions } = schema;

export type ImageWatchDeps = RegistryClientDeps & { oci: OciDeps };

export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 24 * 60;

// Advisory lock namespaces ("CH" + 1/2): the poll loop, and one watch.
const LOCK_RUN = 0x43480001;
const LOCK_WATCH = 0x43480002;

const problem = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");
const short = (digest: string) => digest.replace(/^sha256:/, "").slice(0, 12);

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)

/**
 * The repository path on a registry. `ghcr.io/acme/api` is accepted for a
 * ghcr.io registry and stored as `acme/api`; another host is refused.
 */
export function normalizeRepository(registryHost: string, input: string): string {
  let repo = input.trim().replace(/^oci:\/\//, "");
  const first = repo.split("/")[0]!;
  if (repo.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost")) {
    if (first !== registryHost) throw problem("repository", `${first} isn't this registry's host (${registryHost}): pick the registry the image lives in`);
    repo = repo.slice(first.length + 1);
  }
  if (/[:@]/.test(repo)) throw problem("repository", "The repository path has no tag or digest: the policy picks those");
  assertRepository(repo);
  return repo;
}

/** A registry row as the registry client needs it. */
export function connectionOf(row: { url: string; provider?: string | null; credentialsRef: string | null; options?: Record<string, unknown> | null; organizationId?: string | null }): RegistryConnection {
  const { host, plainHttp } = parseRegistryUrl(row.url);
  return { host, plainHttp, provider: row.provider ?? "generic", credentialsRef: row.credentialsRef, options: row.options ?? {}, organizationId: row.organizationId ?? null };
}

/** Which tag the policy points at right now, and its digest. */
export async function resolveCandidate(
  conn: RegistryConnection,
  deps: RegistryClientDeps,
  repository: string,
  policy: ImagePolicy,
): Promise<{ tag: string; digest: string; reason: string } | { tag: null; digest: null; reason: string }> {
  // A tracked tag needs no listing: resolve it directly.
  const pick = policy.kind === "track" ? { tag: policy.tag, reason: `tracking ${policy.tag}` } : pickTag(await listTags(conn, deps, repository), policy);
  if (!pick.tag) return { tag: null, digest: null, reason: pick.reason };
  const digest = await resolveDigest(conn, deps, repository, pick.tag);
  if (!digest) return { tag: null, digest: null, reason: `${conn.host}/${repository}:${pick.tag} doesn't exist` };
  return { tag: pick.tag, digest, reason: pick.reason };
}

/** The new values.yaml and Chart.yaml for a tag/digest, and what changed. Chart.yaml is null when it isn't touched. */
export function editChartFiles(
  files: { valuesYaml: string; chartYaml: string },
  write: ValuesWrite & { setAppVersion: boolean },
  tag: string,
  digest: string,
): { valuesYaml: string; chartYaml: string | null; applied: AppliedEdit[] } {
  let values: ReturnType<typeof applyYamlEdits>;
  try {
    values = applyYamlEdits(files.valuesYaml, valuesEdits(write, tag, digest));
  } catch (err) {
    throw problem("values.yaml", `values.yaml: ${(err as Error).message}`);
  }
  if (!write.setAppVersion) return { valuesYaml: values.yaml, chartYaml: null, applied: values.applied };
  let chart: ReturnType<typeof applyYamlEdits>;
  try {
    chart = applyYamlEdits(files.chartYaml, [{ path: ["appVersion"], value: tag }]);
  } catch (err) {
    throw problem("Chart.yaml", `Chart.yaml: ${(err as Error).message}`);
  }
  return { valuesYaml: values.yaml, chartYaml: chart.yaml, applied: [...values.applied, ...chart.applied.map((a) => ({ ...a, path: `Chart.yaml ${a.path}` }))] };
}

// ---------------------------------------------------------------------------
// Locks

/** Run `fn` holding a session advisory lock on one reserved connection; null when another holder has it. */
async function withTryLock<T>(db: Db, ns: number, key: string, fn: () => Promise<T>): Promise<{ value: T } | null> {
  const conn = await db.$client.reserve();
  try {
    const [row] = await conn`select pg_try_advisory_lock(${ns}::int, hashtext(${key})) as got`;
    if (!row?.got) return null;
    try {
      return { value: await fn() };
    } finally {
      await conn`select pg_advisory_unlock(${ns}::int, hashtext(${key}))`.catch(() => {});
    }
  } finally {
    conn.release();
  }
}

// ---------------------------------------------------------------------------
// CRUD

export type WatchInput = {
  chartId: string;
  registryId: string;
  repository: string;
  policy: ImagePolicy;
  tagPath?: string;
  digestPath?: string | null;
  mode?: "inline" | "split";
  setAppVersion?: boolean;
  bump?: "patch" | "minor";
  publishRegistryId?: string | null;
  enabled?: boolean;
  intervalMinutes?: number;
};

export type WatchUpdate = Partial<Omit<WatchInput, "chartId">>;

const publishRegistries = alias(ociRegistries, "publish_registries");
const lastVersions = alias(chartVersions, "last_versions");

export async function listWatches(db: Db, orgId: OrgId, filter: { chartId?: string } = {}) {
  const rows = await db
    .select({ w: imageWatches, chart: charts.name, registry: ociRegistries.name, registryUrl: ociRegistries.url, publishRegistry: publishRegistries.name, lastVersion: lastVersions.version })
    .from(imageWatches)
    .innerJoin(charts, eq(charts.id, imageWatches.chartId))
    .innerJoin(ociRegistries, eq(ociRegistries.id, imageWatches.registryId))
    .leftJoin(publishRegistries, eq(publishRegistries.id, imageWatches.publishRegistryId))
    .leftJoin(lastVersions, eq(lastVersions.id, imageWatches.lastChartVersionId))
    .where(filter.chartId ? and(eq(charts.organizationId, orgId), eq(imageWatches.chartId, filter.chartId)) : eq(charts.organizationId, orgId))
    .orderBy(imageWatches.createdAt);
  return rows.map(({ w, chart, registry, registryUrl, publishRegistry, lastVersion }) => ({
    id: w.id,
    chartId: w.chartId,
    chartName: chart,
    registryId: w.registryId,
    registry,
    image: `${parseRegistryUrl(registryUrl).host}/${w.repository}`,
    repository: w.repository,
    policy: (w.policyKind === "semver" ? { kind: "semver", range: w.policyValue } : { kind: "track", tag: w.policyValue }) as ImagePolicy,
    tagPath: w.tagPath,
    digestPath: w.digestPath,
    mode: w.mode,
    setAppVersion: w.setAppVersion,
    bump: w.bump,
    publishRegistryId: w.publishRegistryId,
    publishRegistry: publishRegistry ?? null,
    enabled: w.enabled,
    intervalMinutes: w.intervalMinutes,
    webhookConfigured: !!w.webhookTokenSha256,
    lastCheckedAt: w.lastCheckedAt?.toISOString() ?? null,
    lastTag: w.lastTag,
    lastDigest: w.lastDigest,
    lastResult: w.lastResult,
    lastChartVersion: w.lastChartVersionId && lastVersion ? { id: w.lastChartVersionId, version: lastVersion } : null,
    createdBy: w.createdBy,
    createdAt: w.createdAt.toISOString(),
  }));
}

type Resolved = Required<Omit<WatchInput, "digestPath" | "publishRegistryId">> & { digestPath: string | null; publishRegistryId: string | null };

/**
 * Check everything a watch needs and normalise it; throws INVALID_CHART / NOT_FOUND / CONFLICT. The chart and
 * both registries must be the organization's.
 */
async function validate(db: Db, orgId: OrgId, v: Resolved, selfId: string | null): Promise<Resolved> {
  const [chart] = await db
    .select({ id: charts.id, sourceId: charts.sourceId })
    .from(charts)
    .where(and(eq(charts.id, v.chartId), eq(charts.organizationId, orgId)));
  if (!chart) throw new DomainError("NOT_FOUND", "Chart not found");
  if (chart.sourceId) throw new DomainError("CONFLICT", "Image watches build new versions, so they need an authored chart; imported charts get new versions by re-import");
  const registry = await registryInOrg(db, orgId, v.registryId);
  const repository = normalizeRepository(parseRegistryUrl(registry.url).host, v.repository);

  const policy: ImagePolicy = v.policy.kind === "semver" ? { kind: "semver", range: v.policy.range.trim() } : { kind: "track", tag: v.policy.tag.trim() };
  const policyIssue = policyProblem(policy);
  if (policyIssue) throw problem("policy", policyIssue);
  const write: ValuesWrite = { tagPath: v.tagPath.trim(), digestPath: v.digestPath?.trim() || null, mode: v.mode };
  const writeIssue = valuesWriteProblem(write);
  if (writeIssue) throw problem(writeIssue.includes("digest") ? "digestPath" : "tagPath", writeIssue);
  if (!Number.isInteger(v.intervalMinutes) || v.intervalMinutes < MIN_INTERVAL_MINUTES || v.intervalMinutes > MAX_INTERVAL_MINUTES) {
    throw problem("intervalMinutes", `Check every ${MIN_INTERVAL_MINUTES} to ${MAX_INTERVAL_MINUTES} minutes`);
  }
  if (v.publishRegistryId) {
    const [target] = await db
      .select({ id: ociRegistries.id })
      .from(ociRegistries)
      .where(and(eq(ociRegistries.id, v.publishRegistryId), eq(ociRegistries.organizationId, orgId)));
    if (!target) throw new DomainError("NOT_FOUND", "Publish registry not found");
  }
  const [clash] = await db.select({ id: imageWatches.id }).from(imageWatches).where(and(eq(imageWatches.chartId, v.chartId), eq(imageWatches.tagPath, write.tagPath)));
  if (clash && clash.id !== selfId) throw new DomainError("CONFLICT", `Another watch already writes ${write.tagPath} in this chart`);
  return { ...v, repository, policy, tagPath: write.tagPath, digestPath: write.digestPath };
}

const columns = (v: Resolved) => ({
  chartId: v.chartId,
  registryId: v.registryId,
  repository: v.repository,
  policyKind: v.policy.kind,
  policyValue: v.policy.kind === "semver" ? v.policy.range : v.policy.tag,
  tagPath: v.tagPath,
  digestPath: v.digestPath,
  mode: v.mode,
  setAppVersion: v.setAppVersion,
  bump: v.bump,
  publishRegistryId: v.publishRegistryId,
  enabled: v.enabled,
  intervalMinutes: v.intervalMinutes,
});

export async function createWatch(db: Db, orgId: OrgId, input: WatchInput, actor: string): Promise<{ id: string }> {
  const v = await validate(
    db,
    orgId,
    {
      chartId: input.chartId,
      registryId: input.registryId,
      repository: input.repository,
      policy: input.policy,
      tagPath: input.tagPath ?? "image.tag",
      digestPath: input.digestPath ?? null,
      mode: input.mode ?? "inline",
      setAppVersion: input.setAppVersion ?? true,
      bump: input.bump ?? "patch",
      publishRegistryId: input.publishRegistryId ?? null,
      enabled: input.enabled ?? true,
      intervalMinutes: input.intervalMinutes ?? 15,
    },
    null,
  );
  const [row] = await db.insert(imageWatches).values({ ...columns(v), createdBy: actor }).returning({ id: imageWatches.id });
  return { id: row!.id };
}

/** A watch of one of the organization's charts. */
async function loadWatch(db: Db, orgId: OrgId, id: string) {
  const [row] = await db
    .select({ w: imageWatches })
    .from(imageWatches)
    .innerJoin(charts, eq(charts.id, imageWatches.chartId))
    .where(and(eq(imageWatches.id, id), eq(charts.organizationId, orgId)));
  if (!row) throw new DomainError("NOT_FOUND", "Image watch not found");
  return row.w;
}

/** The organization a watch belongs to (its chart's), for callers without a session: the webhook and the poll loop. */
export async function watchOrganization(db: Db, id: string): Promise<OrgId | null> {
  const [row] = await db
    .select({ organizationId: charts.organizationId })
    .from(imageWatches)
    .innerJoin(charts, eq(charts.id, imageWatches.chartId))
    .where(eq(imageWatches.id, id));
  return row?.organizationId ?? null;
}

const orgCharts = (db: Db, orgId: OrgId) => db.select({ id: charts.id }).from(charts).where(eq(charts.organizationId, orgId));

export async function updateWatch(db: Db, orgId: OrgId, id: string, patch: WatchUpdate): Promise<void> {
  const w = await loadWatch(db, orgId, id);
  const current: Resolved = {
    chartId: w.chartId,
    registryId: w.registryId,
    repository: w.repository,
    policy: w.policyKind === "semver" ? { kind: "semver", range: w.policyValue } : { kind: "track", tag: w.policyValue },
    tagPath: w.tagPath,
    digestPath: w.digestPath,
    mode: w.mode,
    setAppVersion: w.setAppVersion,
    bump: w.bump,
    publishRegistryId: w.publishRegistryId,
    enabled: w.enabled,
    intervalMinutes: w.intervalMinutes,
  };
  const defined = Object.fromEntries(Object.entries(patch).filter(([, x]) => x !== undefined)) as WatchUpdate;
  const v = await validate(db, orgId, { ...current, ...defined, chartId: w.chartId }, id);
  // Another image: what was last seen says nothing about it.
  const moved = v.registryId !== w.registryId || v.repository !== w.repository;
  await db
    .update(imageWatches)
    .set({ ...columns(v), ...(moved ? { lastTag: null, lastDigest: null, lastResult: null } : {}) })
    .where(eq(imageWatches.id, id));
}

export async function deleteWatch(db: Db, orgId: OrgId, id: string): Promise<void> {
  const rows = await db
    .delete(imageWatches)
    .where(and(eq(imageWatches.id, id), inArray(imageWatches.chartId, orgCharts(db, orgId))))
    .returning({ id: imageWatches.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Image watch not found");
}

export async function listEvents(db: Db, orgId: OrgId, watchId: string, limit = 100) {
  await loadWatch(db, orgId, watchId);
  const rows = await db
    .select({ e: imageWatchEvents, version: chartVersions.version })
    .from(imageWatchEvents)
    .leftJoin(chartVersions, eq(chartVersions.id, imageWatchEvents.chartVersionId))
    .where(eq(imageWatchEvents.watchId, watchId))
    .orderBy(desc(imageWatchEvents.at))
    .limit(limit);
  return rows.map(({ e, version }) => ({
    id: e.id,
    tag: e.tag,
    digest: e.digest,
    chartVersionId: e.chartVersionId,
    version: e.chartVersionId ? (version ?? null) : null,
    result: e.result,
    message: e.message,
    actor: e.actor,
    at: e.at.toISOString(),
  }));
}

// ---------------------------------------------------------------------------
// Webhook tokens

/** Issue a new webhook token; only its sha256 is stored. The previous token stops working. */
export async function rotateWebhookToken(db: Db, orgId: OrgId, id: string): Promise<{ token: string }> {
  await loadWatch(db, orgId, id);
  const token = `chw_${randomBytes(32).toString("base64url")}`;
  await db.update(imageWatches).set({ webhookTokenSha256: sha256hex(token) }).where(eq(imageWatches.id, id));
  return { token };
}

/**
 * Constant-time check of a webhook token against the stored hash. Unknown watches and missing tokens are
 * "invalid"; a valid token on a paused watch is "paused" (webhooks don't wake a paused watch).
 */
export async function verifyWebhookToken(db: Db, id: string, token: string | null | undefined): Promise<"ok" | "paused" | "invalid"> {
  if (!token || token.length > 200) return "invalid";
  const [w] = await db.select({ hash: imageWatches.webhookTokenSha256, enabled: imageWatches.enabled }).from(imageWatches).where(eq(imageWatches.id, id));
  if (!w?.hash) return "invalid";
  const a = Buffer.from(sha256hex(token), "hex");
  const b = Buffer.from(w.hash, "hex");
  if (!(a.length === b.length && timingSafeEqual(a, b))) return "invalid";
  return w.enabled ? "ok" : "paused";
}

// ---------------------------------------------------------------------------
// Checking

export type CheckOutcome = {
  result: "published" | "unchanged" | "waiting" | "failed" | "busy";
  message: string;
  tag: string | null;
  digest: string | null;
  chartVersionId: string | null;
  version: string | null;
};

type Watch = typeof imageWatches.$inferSelect;

/**
 * Check one watch now: resolve the image, and when it moved, build and publish
 * the next chart version. Failures are recorded and returned, not thrown, so
 * the poll loop and webhooks never crash on a registry hiccup.
 */
export async function checkWatch(db: Db, orgId: OrgId, blobs: BlobStore, deps: ImageWatchDeps, watchId: string, opts: { actor: string }): Promise<CheckOutcome> {
  const w = await loadWatch(db, orgId, watchId);
  const locked = await withTryLock(db, LOCK_WATCH, watchId, () => runCheck(db, orgId, blobs, deps, w, opts.actor));
  return locked?.value ?? { result: "busy", message: "Another check of this watch is running", tag: null, digest: null, chartVersionId: null, version: null };
}

async function runCheck(db: Db, orgId: OrgId, blobs: BlobStore, deps: ImageWatchDeps, stale: Watch, actor: string): Promise<CheckOutcome> {
  // Re-read under the lock: a check that just finished may have moved the state.
  const w = await loadWatch(db, orgId, stale.id);
  const policy: ImagePolicy = w.policyKind === "semver" ? { kind: "semver", range: w.policyValue } : { kind: "track", tag: w.policyValue };
  let tag: string | null = null;
  let digest: string | null = null;
  try {
    const [registry] = await db
      .select()
      .from(ociRegistries)
      .where(and(eq(ociRegistries.id, w.registryId), eq(ociRegistries.organizationId, orgId)));
    if (!registry) throw new DomainError("NOT_FOUND", "The watch's registry no longer exists");
    const candidate = await resolveCandidate(connectionOf(registry), deps, w.repository, policy);
    if (!candidate.tag) return await record(db, w, actor, { result: "failed", message: candidate.reason, tag: null, digest: null, chartVersionId: null, version: null });
    tag = candidate.tag;
    digest = candidate.digest;

    const decision = decideChange(policy, { tag: w.lastTag, digest: w.lastDigest }, { tag, digest });
    if (!decision.changed) return await record(db, w, actor, { result: "unchanged", message: decision.reason, tag, digest, chartVersionId: null, version: null });

    // Idempotency: this digest already built a version (state lost or rolled back by hand).
    const [built] = await db
      .select({ chartVersionId: imageWatchEvents.chartVersionId, version: chartVersions.version })
      .from(imageWatchEvents)
      .leftJoin(chartVersions, eq(chartVersions.id, imageWatchEvents.chartVersionId))
      .where(and(eq(imageWatchEvents.watchId, w.id), eq(imageWatchEvents.digest, digest), eq(imageWatchEvents.result, "published")))
      .limit(1);
    if (built) {
      return await record(db, w, actor, { result: "unchanged", message: `${tag}@${short(digest)} already built ${built.version ?? "a version"}; not building it twice`, tag, digest, chartVersionId: built.chartVersionId, version: built.version ?? null }, { seen: true });
    }

    // A person's draft is theirs: wait for it to be published or discarded.
    const [draft] = await db.select({ id: chartVersions.id }).from(chartVersions).where(and(eq(chartVersions.chartId, w.chartId), eq(chartVersions.status, "draft")));
    if (draft && draft.id !== w.draftId) {
      return await record(db, w, actor, { result: "waiting", message: `waiting: a draft is open. ${tag}@${short(digest)} is ready; it builds once the draft is published or discarded.`, tag, digest, chartVersionId: null, version: null });
    }

    return await build(db, orgId, blobs, deps, w, actor, { tag, digest, reason: decision.reason });
  } catch (err) {
    const message = err instanceof DomainError ? err.message : `Unexpected error: ${(err as Error).message}`;
    if (!(err instanceof DomainError)) console.error("[images]", err);
    return record(db, w, actor, { result: "failed", message, tag, digest, chartVersionId: null, version: null });
  }
}

async function build(db: Db, orgId: OrgId, blobs: BlobStore, deps: ImageWatchDeps, w: Watch, actor: string, c: { tag: string; digest: string; reason: string }): Promise<CheckOutcome> {
  const { draftId } = await newDraft(db, orgId, w.chartId);
  await db.update(imageWatches).set({ draftId }).where(eq(imageWatches.id, w.id));
  let published: { chartVersionId: string; version: string };
  try {
    const draft = await getDraft(db, orgId, draftId);
    const file = (path: string) => draft.files.find((f) => f.path === path)?.content;
    const chartYaml = file("Chart.yaml");
    if (chartYaml === undefined) throw new DomainError("INVALID_CHART", "The chart has no Chart.yaml", { problems: [] });
    const edit = editChartFiles({ valuesYaml: file("values.yaml") ?? "", chartYaml }, { tagPath: w.tagPath, digestPath: w.digestPath, mode: w.mode, setAppVersion: w.setAppVersion }, c.tag, c.digest);

    if (edit.applied.every((a) => a.before === a.after)) {
      await discardOwnDraft(db, orgId, w.id, draftId);
      return record(db, w, actor, { result: "unchanged", message: `the chart already pins ${c.tag}@${short(c.digest)}; nothing to build`, tag: c.tag, digest: c.digest, chartVersionId: null, version: null }, { seen: true });
    }
    await saveDraftFile(db, orgId, draftId, "values.yaml", edit.valuesYaml);
    if (edit.chartYaml !== null) await saveDraftFile(db, orgId, draftId, "Chart.yaml", edit.chartYaml);
    published = await publishDraft(db, orgId, blobs, draftId, w.bump);
  } catch (err) {
    await discardOwnDraft(db, orgId, w.id, draftId);
    throw err;
  }
  await db.update(imageWatches).set({ draftId: null }).where(eq(imageWatches.id, w.id));

  let message = `published ${published.version}: ${c.reason}`;
  if (w.publishRegistryId) {
    try {
      const pushed = await publishChartVersion(db, orgId, blobs, deps.oci, { chartVersionId: published.chartVersionId, registryId: w.publishRegistryId, publishedBy: `image watch (${actor})` });
      message += `; pushed ${pushed.ref}`;
    } catch (err) {
      message += `; pushing to the chart registry failed: ${(err as Error).message}`;
    }
  }
  const [chart] = await db.select({ name: charts.name }).from(charts).where(eq(charts.id, w.chartId));
  await notify(db, orgId, {
    type: "image.version_built",
    title: `${chart?.name ?? "chart"} ${published.version} built from ${w.repository}:${c.tag}`,
    text: message,
    link: `/charts/${w.chartId}/versions/${published.chartVersionId}`,
    facts: [
      { label: "Image", value: `${w.repository}:${c.tag}@${c.digest}` },
      { label: "Chart version", value: published.version },
    ],
    rule: `image watch (${w.policyKind} ${w.policyValue})`,
  });
  return record(db, w, actor, { result: "published", message, tag: c.tag, digest: c.digest, chartVersionId: published.chartVersionId, version: published.version });
}

async function discardOwnDraft(db: Db, orgId: OrgId, watchId: string, draftId: string) {
  await discardDraft(db, orgId, draftId).catch(() => {});
  await db.update(imageWatches).set({ draftId: null }).where(eq(imageWatches.id, watchId));
}

/**
 * Store the outcome on the watch and, when something happened, as an event.
 * lastTag/lastDigest move only when the image was built (or is known built),
 * so a wait or a failure is retried on the next check. A repeated wait or
 * failure with the same message isn't logged again.
 */
async function record(db: Db, w: Watch, actor: string, o: CheckOutcome, opts: { seen?: boolean } = {}): Promise<CheckOutcome> {
  const seen = o.result === "published" || opts.seen;
  await db
    .update(imageWatches)
    .set({
      lastCheckedAt: new Date(),
      lastResult: o.message,
      ...(seen && o.tag && o.digest ? { lastTag: o.tag, lastDigest: o.digest } : {}),
      ...(o.result === "published" ? { lastChartVersionId: o.chartVersionId } : {}),
    })
    .where(eq(imageWatches.id, w.id));
  const logged = o.result === "published" || ((o.result === "waiting" || o.result === "failed") && w.lastResult !== o.message);
  if (logged) {
    await db.insert(imageWatchEvents).values({ watchId: w.id, tag: o.tag, digest: o.digest, chartVersionId: o.chartVersionId, result: o.result as "published" | "waiting" | "failed", message: o.message, actor });
  }
  return o;
}

/**
 * Check every enabled watch whose interval has elapsed, one at a time. Only
 * one API replica runs this at once (a Postgres advisory lock); the others
 * return `skipped`.
 */
export async function runDueWatches(db: Db, blobs: BlobStore, deps: ImageWatchDeps): Promise<{ checked: number; published: number; skipped: boolean }> {
  const out = await withTryLock(db, LOCK_RUN, "run-due-watches", async () => {
    const due = await db
      .select({ id: imageWatches.id, organizationId: charts.organizationId })
      .from(imageWatches)
      .innerJoin(charts, eq(charts.id, imageWatches.chartId))
      .where(and(eq(imageWatches.enabled, true), or(isNull(imageWatches.lastCheckedAt), lte(imageWatches.lastCheckedAt, sql`now() - make_interval(mins => ${imageWatches.intervalMinutes})`))))
      .orderBy(sql`${imageWatches.lastCheckedAt} asc nulls first`)
      .limit(200);
    let published = 0;
    const paused = await pausedOrgs(db, "image-watches");
    for (const { id, organizationId } of due) {
      if (paused.has(organizationId)) continue;
      try {
        if ((await checkWatch(db, organizationId, blobs, deps, id, { actor: "schedule" })).result === "published") published++;
      } catch (err) {
        console.error("[images] check failed", id, err);
      }
    }
    return { checked: due.length, published, skipped: false };
  });
  return out?.value ?? { checked: 0, published: 0, skipped: true };
}
