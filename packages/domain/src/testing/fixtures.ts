/**
 * Fixtures for DB tests: organizations and members, authored charts with
 * published versions, clusters with agent reports. They go through the same
 * domain functions the API uses wherever possible, so tests exercise real paths.
 */
import { randomUUID } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { parseDocument } from "yaml";

import { createAuthoredChart, newDraft, publishDraft, saveDraftFile } from "../authoring";
import { memoryBlobStore, type BlobStore } from "../blobs";
import { createCluster, ingestReport } from "../clusters";
import { listEnvironments, saveEnvironment, type EnvironmentInput } from "../policies";

export const blobs: BlobStore = memoryBlobStore();

export type Actor = { id: string; name: string };

/** An organization with an owner (and optionally more members). Returns the owner as an actor. */
export async function org(db: Db, opts: { name?: string; members?: { name: string; role: "owner" | "admin" | "member" }[] } = {}) {
  const orgId = randomUUID();
  const name = opts.name ?? `org-${orgId.slice(0, 8)}`;
  await db.insert(schema.organization).values({ id: orgId, name, slug: name, createdAt: new Date() });
  const people = [{ name: `${name} owner`, role: "owner" as const }, ...(opts.members ?? [])];
  const actors: (Actor & { role: string })[] = [];
  for (const p of people) {
    const id = randomUUID();
    await db.insert(schema.user).values({ id, name: p.name, email: `${id.slice(0, 8)}@example.test` });
    await db.insert(schema.member).values({ id: randomUUID(), organizationId: orgId, userId: id, role: p.role, createdAt: new Date() });
    actors.push({ id, name: p.name, role: p.role });
  }
  return { id: orgId, name, owner: actors[0]!, members: actors.slice(1) };
}

/**
 * An authored chart of organization `orgId` with one published version per entry. Each entry edits
 * values.yaml (set paths) and writes `files` (e.g. a crds/ manifest, see `crd`) into the draft before
 * publishing; versions are 0.1.0, 0.2.0, … Later drafts start from the previous version's files.
 */
export async function authoredChart(
  db: Db,
  orgId: string,
  name: string,
  versions: { values?: Record<string, unknown>; appVersion?: string; files?: Record<string, string> }[] = [{}],
  opts: Record<string, unknown> = {},
) {
  const { chartId, draftId } = await createAuthoredChart(db, orgId, { template: "web", name, image: `ghcr.io/acme/${name}`, ...opts } as Parameters<typeof createAuthoredChart>[2]);
  const published: { id: string; version: string }[] = [];
  let draft = draftId;
  for (const [i, v] of versions.entries()) {
    if (i > 0) draft = (await newDraft(db, orgId, chartId)).draftId;
    if (v.values) {
      const [file] = await db
        .select({ content: schema.chartFiles.content })
        .from(schema.chartFiles)
        .where(and(eq(schema.chartFiles.chartVersionId, draft), eq(schema.chartFiles.path, "values.yaml")));
      const [values] = await db.select({ valuesYaml: schema.chartVersions.valuesYaml }).from(schema.chartVersions).where(eq(schema.chartVersions.id, draft));
      const doc = parseDocument(file?.content ?? values?.valuesYaml ?? "");
      for (const [path, value] of Object.entries(v.values)) doc.setIn(path.split("."), value);
      await saveDraftFile(db, orgId, draft, "values.yaml", doc.toString({ lineWidth: 0 }));
    }
    for (const [path, content] of Object.entries(v.files ?? {})) await saveDraftFile(db, orgId, draft, path, content);
    const out = await publishDraft(db, orgId, blobs, draft, i === 0 ? "patch" : "minor");
    published.push({ id: out.chartVersionId, version: out.version });
  }
  return { chartId, name, versions: published };
}

/** A registered cluster of organization `orgId` whose agent reported these releases (chart@version). */
export async function cluster(
  db: Db,
  orgId: string,
  input: { name: string; environment?: string; region?: string; driver?: "flux" | "argocd" | "helm" | "managed"; labels?: Record<string, string> },
  releases: FixtureRelease[] = [],
) {
  const { id, agentToken } = await createCluster(db, orgId, { name: input.name, environment: input.environment, region: input.region, labels: input.labels, driver: input.driver ?? "flux" });
  await report(db, id, releases);
  return { id, name: input.name, agentToken };
}

/**
 * A release as the fixtures report it; `images` are what its pods run (agent 0.4.0+). `owner`: who applies it
 * (cluster-page deliveredBy): "charthouse" (default: Charthouse's own Flux Kustomization, so rollouts may upgrade
 * it), "repo" (the GitOps repo's own Kustomization, flux-system/app-<name>) or "outside" (plain Helm, no Git).
 */
export type FixtureRelease = {
  chart: string;
  version: string;
  status?: string;
  namespace?: string;
  revision?: number;
  health?: Record<string, number>;
  images?: { image: string; digest: string | null; containers?: string[]; init?: boolean }[];
  owner?: "charthouse" | "repo" | "outside";
  appVersion?: string | null;
};

/** The origin an agent reports for a fixture release's owner. */
export function fixtureOrigin(r: { chart: string }, owner: FixtureRelease["owner"] = "charthouse") {
  if (owner === "outside") return null;
  return owner === "repo"
    ? { chartUrl: null, owner: { kind: "Kustomization" as const, name: `app-${r.chart}`, namespace: "flux-system", path: `./apps/${r.chart}`, prune: true, sourceUrl: null } }
    : { chartUrl: null, owner: { kind: "Kustomization" as const, name: r.chart, namespace: "flux-system", path: `./charthouse/clusters/fixture/${r.chart}`, prune: true, sourceUrl: null } };
}

/** Re-report a cluster's releases (as its agent would). */
export async function report(db: Db, clusterId: string, releases: FixtureRelease[]) {
  await ingestReport(db, clusterId, {
    agentVersion: "test",
    kubeVersion: "v1.33.5",
    releases: releases.map((r) => ({
      namespace: r.namespace ?? r.chart,
      name: r.chart,
      chart: r.chart,
      version: r.version,
      appVersion: r.appVersion ?? null,
      status: r.status ?? "deployed",
      revision: r.revision ?? 1,
      managedBy: r.owner === "outside" ? ("helm" as const) : ("flux" as const),
      ...(fixtureOrigin(r, r.owner) ? { origin: fixtureOrigin(r, r.owner) } : {}),
      updatedAt: new Date().toISOString(),
      ...(r.health ? { health: r.health } : {}),
      ...(r.images ? { images: r.images.map((i) => ({ image: i.image, digest: i.digest, containers: i.containers ?? ["app"], init: i.init ?? false })) } : {}),
    })),
    crds: [],
  } as Parameters<typeof ingestReport>[2]);
}

/**
 * A CRD manifest for a chart's crds/ directory: `versions` in order, the one named by `storage` (default
 * the last) stored. Charts that write the same name ship the same CRD.
 */
export function crd(name: string, opts: { versions?: string[]; storage?: string } = {}) {
  const [plural, ...group] = name.split(".");
  const versions = opts.versions ?? ["v1"];
  const storage = opts.storage ?? versions.at(-1)!;
  const kind = plural!.replace(/s$/, "").replace(/^./, (c) => c.toUpperCase());
  const entries = versions.map((v) => `    - name: ${v}\n      served: true\n      storage: ${v === storage}\n      schema:\n        openAPIV3Schema: { type: object }`);
  return `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: ${name} }
spec:
  group: ${group.join(".")}
  scope: Namespaced
  names: { kind: ${kind}, plural: ${plural} }
  versions:
${entries.join("\n")}
`;
}

/** Workload health an agent reports for a release: every workload ready. */
export const HEALTHY = { workloads: 1, ready: 1, restarts: 0, crashLooping: 0, imagePullBackOff: 0 };
/** A pod in CrashLoopBackOff: the release is degraded. */
export const CRASH_LOOPING = { workloads: 1, ready: 0, restarts: 7, crashLooping: 1, imagePullBackOff: 0 };

/**
 * Change one stage of the organization's environment pipeline (seeded from its clusters on first use), as
 * Settings → Environments would. Plans keep the bake times they were made with, so set them first.
 */
export async function updateStage(db: Db, orgId: string, environment: string, patch: Partial<Omit<EnvironmentInput, "id" | "name">>, actor: Actor) {
  const stage = (await listEnvironments(db, orgId)).stages.find((s) => s.name === environment);
  if (!stage) throw new Error(`${environment} isn't in the pipeline`);
  const { approvalsRequired, bakeMinutes, allowedDrivers, promotion } = stage;
  await saveEnvironment(db, orgId, { id: stage.id, name: stage.name, approvalsRequired, bakeMinutes, allowedDrivers, promotion, ...patch }, actor);
}
