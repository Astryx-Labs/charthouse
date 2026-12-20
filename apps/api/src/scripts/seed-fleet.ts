/**
 * Local demo data: register a small fleet and ingest agent reports for it, as
 * if each cluster's spoke agent had reported. Releases must reference chart
 * versions already in the catalog (their CRDs are reported as installed).
 *
 *   bun run --cwd apps/api dev:seed-fleet
 *   bun run --cwd apps/api dev:seed-fleet -- --org platform     (an organization by slug)
 *
 * Everything is created in one organization: the first one (the owner's,
 * from auth:create-owner) unless --org names another by its slug.
 *
 * Simulate an agent reporting an upgrade (e.g. to move a rollout along):
 *
 *   bun run --cwd apps/api dev:seed-fleet -- --report dev-use1-a=traefik@43.0.0
 *   bun run --cwd apps/api dev:seed-fleet -- --report stg-euw1-a=traefik@43.0.0:failed
 *   bun run --cwd apps/api dev:seed-fleet -- --report stg-euw1-a=traefik@43.0.0:crashloop
 *
 * With GITOPS_LOCAL_ROOT set, it also creates a bare repo
 * (<root>/infrastructure.git), registers it as the "infrastructure" GitOps
 * repo, and connects the Flux and Argo CD clusters to it, so rollouts push
 * real branches you can inspect with git.
 *
 * Development only: refuses to run with NODE_ENV=production.
 */
import { crdSpecDigest } from "@charthouse/core/drift";
import { createDb, schema } from "@charthouse/db";
import { clusters as clusterOps, gitops } from "@charthouse/domain";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { parseArgs } from "node:util";
import { parse } from "yaml";

if (process.env.NODE_ENV === "production") {
  console.error("seed-fleet is for local development only");
  process.exit(1);
}

type Driver = "flux" | "argocd" | "helm" | "managed";
type Seed = { name: string; environment: string; region: string; driver: Driver; labels?: Record<string, string>; releases: Record<string, string> };

const FLEET: Seed[] = [
  { name: "dev-use1-a", environment: "dev", region: "us-east-1", driver: "flux", labels: { tier: "edge" }, releases: { traefik: "42.0.0", "cert-manager": "v1.16.0" } },
  { name: "dev-euw1-a", environment: "dev", region: "eu-west-1", driver: "argocd", releases: { traefik: "42.0.0" } },
  { name: "stg-use1-a", environment: "staging", region: "us-east-1", driver: "flux", labels: { tier: "edge" }, releases: { traefik: "42.0.0", "cert-manager": "v1.16.0" } },
  { name: "stg-euw1-a", environment: "staging", region: "eu-west-1", driver: "argocd", releases: { traefik: "33.0.0" } },
  { name: "prod-use1-b", environment: "prod", region: "us-east-1", driver: "flux", labels: { tier: "edge" }, releases: { traefik: "42.0.0", "cert-manager": "v1.16.0" } },
  { name: "prod-use2-a", environment: "prod", region: "us-east-2", driver: "flux", releases: { traefik: "33.0.0" } },
  { name: "prod-euw1-a", environment: "prod", region: "eu-west-1", driver: "argocd", releases: { traefik: "42.0.0" } },
  { name: "prod-euw1-b", environment: "prod", region: "eu-west-1", driver: "helm", releases: { traefik: "42.0.0" } },
  { name: "prod-apse1-a", environment: "prod", region: "ap-southeast-1", driver: "managed", releases: { traefik: "43.0.0" } },
];

const { values } = parseArgs({ options: { report: { type: "string", multiple: true, default: [] }, org: { type: "string" } } });
const db = createDb(process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:55434/charthouse");

const [org] = values.org
  ? await db.select({ id: schema.organization.id, slug: schema.organization.slug }).from(schema.organization).where(eq(schema.organization.slug, values.org))
  : await db.select({ id: schema.organization.id, slug: schema.organization.slug }).from(schema.organization).orderBy(asc(schema.organization.createdAt)).limit(1);
if (!org) {
  console.error(values.org ? `No organization with slug ${values.org}` : "No organization yet: create the owner first (bun run --cwd apps/api auth:create-owner)");
  process.exit(1);
}
const orgId = org.id;
console.log(`Seeding organization ${org.slug}`);

async function crdsOf(chart: string, version: string) {
  const [v] = await db
    .select({ id: schema.chartVersions.id })
    .from(schema.chartVersions)
    .innerJoin(schema.charts, eq(schema.charts.id, schema.chartVersions.chartId))
    .where(and(eq(schema.charts.organizationId, orgId), eq(schema.charts.name, chart), eq(schema.chartVersions.version, version)));
  if (!v) throw new Error(`${chart} ${version} isn't in the catalog; import it first`);
  const revs = await db.select({ manifest: schema.crdRevisions.manifest }).from(schema.crdRevisions).where(eq(schema.crdRevisions.chartVersionId, v.id));
  return revs.map(({ manifest }) => {
    const m = parse(manifest) as { metadata: { name: string }; spec: { group: string; names: { kind: string }; scope: "Namespaced" | "Cluster"; versions: { name: string; served: boolean; storage: boolean }[] } };
    const storage = m.spec.versions.find((x) => x.storage)?.name ?? null;
    return {
      name: m.metadata.name,
      group: m.spec.group,
      kind: m.spec.names.kind,
      scope: m.spec.scope,
      servedVersions: m.spec.versions.filter((x) => x.served).map((x) => x.name),
      storageVersion: storage,
      storedVersions: storage ? [storage] : [],
      specDigest: crdSpecDigest(m.spec),
    };
  });
}

async function report(seed: Seed, statuses: Record<string, string> = {}) {
  const [row] = await db
    .select({ id: schema.clusters.id })
    .from(schema.clusters)
    .where(and(eq(schema.clusters.organizationId, orgId), eq(schema.clusters.name, seed.name)));
  const id = row?.id ?? (await clusterOps.createCluster(db, orgId, { name: seed.name, environment: seed.environment, region: seed.region, labels: seed.labels, driver: seed.driver })).id;
  const managedBy = seed.driver === "flux" || seed.driver === "argocd" ? seed.driver : "helm";
  const releases = Object.entries(seed.releases).map(([chart, version]) => ({
    namespace: chart,
    name: chart,
    chart,
    version,
    appVersion: null,
    // "crashloop" simulates a bad release: deployed, but a pod is in CrashLoopBackOff.
    status: statuses[chart] === "crashloop" ? "deployed" : (statuses[chart] ?? (managedBy === "argocd" ? "Synced / Healthy" : "deployed")),
    health:
      statuses[chart] === "crashloop"
        ? { workloads: 2, ready: 1, restarts: 7, crashLooping: 1, imagePullBackOff: 0 }
        : { workloads: 2, ready: 2, restarts: 0, crashLooping: 0, imagePullBackOff: 0 },
    revision: 1,
    managedBy: managedBy as "helm" | "flux" | "argocd",
    updatedAt: new Date().toISOString(),
  }));
  const crds = (await Promise.all(releases.map((r) => crdsOf(r.chart, r.version)))).flat();
  await clusterOps.ingestReport(db, id, { agentVersion: "seed", kubeVersion: "v1.33.5", releases, crds });
  console.log(`${seed.name}: ${releases.map((r) => `${r.chart}@${r.version} (${r.status})`).join(", ")}`);
}

if (values.report!.length) {
  // Re-report only the named clusters, with the given release versions.
  for (const spec of values.report!) {
    const m = /^([^=]+)=([^@]+)@([^:]+)(?::(.+))?$/.exec(spec);
    if (!m) throw new Error(`--report cluster=chart@version[:status], got ${spec}`);
    const [, cluster, chart, version, status] = m;
    const seed = FLEET.find((s) => s.name === cluster);
    if (!seed) throw new Error(`${cluster} isn't in the demo fleet`);
    const live = await db
      .select({ chart: schema.observedReleases.chart, version: schema.observedReleases.version })
      .from(schema.observedReleases)
      .innerJoin(schema.clusters, eq(schema.clusters.id, schema.observedReleases.clusterId))
      .where(and(eq(schema.clusters.organizationId, orgId), eq(schema.clusters.name, cluster!)));
    const releases = { ...Object.fromEntries(live.map((r) => [r.chart, r.version])), [chart!]: version! };
    await report({ ...seed, releases }, status ? { [chart!]: status } : {});
  }
} else {
  for (const seed of FLEET) await report(seed);
  await seedGitopsRepo();
}

async function run(args: string[], cwd?: string) {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`git ${args.join(" ")}: ${await new Response(p.stderr).text()}`);
}

async function seedGitopsRepo() {
  const root = process.env.GITOPS_LOCAL_ROOT;
  if (!root) return console.log("GITOPS_LOCAL_ROOT not set: no local GitOps repo");
  const bare = join(root, "infrastructure.git");
  if (!existsSync(bare)) {
    await run(["init", "--quiet", "--bare", "--initial-branch=main", bare]);
    const work = join(root, ".seed-work");
    await run(["clone", "--quiet", bare, work]);
    await Bun.write(join(work, "README.md"), "# infrastructure\n\nFlux and Argo CD config. Charthouse proposes changes on charthouse/* branches.\n");
    await run(["add", "."], work);
    await run(["-c", "user.name=seed", "-c", "user.email=seed@localhost", "commit", "--quiet", "-m", "Initial commit"], work);
    await run(["push", "--quiet", "origin", "HEAD:main"], work);
    await Bun.$`rm -rf ${work}`;
  }
  const existing = (await gitops.listRepos(db, orgId)).find((r) => r.name === "infrastructure");
  const repoId = existing?.id ?? (await gitops.createRepo(db, orgId, { name: "infrastructure", provider: "local", url: `file://${bare}` })).id;
  const all = await db
    .select({ id: schema.clusters.id, name: schema.clusters.name, driver: schema.clusters.driver })
    .from(schema.clusters)
    .where(eq(schema.clusters.organizationId, orgId));
  for (const c of all) if ((c.driver === "flux" || c.driver === "argocd") && FLEET.some((s) => s.name === c.name)) await gitops.setClusterRepo(db, orgId, c.id, repoId);
  console.log(`GitOps repo "infrastructure" at ${bare}, connected to the demo Flux and Argo CD clusters`);
}
process.exit(0);
