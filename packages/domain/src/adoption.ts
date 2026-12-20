/**
 * Adopting a running release into Charthouse (packages/core/src/adoption.ts
 * has the rules and the files). A rollout of kind "adopt" with one target:
 * plan → approval (at least one person besides the drafter; the solo-owner
 * rule applies through approve()) → delivery → done, with the same locks,
 * freezes and activity log as any rollout.
 *
 * - flux: reads the HelmRelease from the cluster's GitOps repo under the
 *   path of the Kustomization the agent says applies it, checks it, and
 *   proposes the move as a PR (never a commit to the base branch). When that
 *   Kustomization prunes, the first delivery proposes only the prune guard;
 *   re-delivering once the agent reports it live proposes the move. Done
 *   when the agent reports the HelmRelease applied by Charthouse's
 *   Kustomization.
 * - argocd: the same for the Application; done when Charthouse's
 *   app-of-apps applies it.
 * - helm, managed: done at delivery (ownership recorded, nothing sent).
 *
 * Everything is checked again at delivery time against the repo and the
 * agent's latest report: a plan that went stale holds instead of proposing.
 */
import {
  adoptedByCharthouse,
  adoptedPaths,
  ADOPT_SEVERITY,
  adoptionApprovals,
  adoptionMethod,
  adoptionNotes,
  argoMoveFiles,
  checkArgoApplication,
  checkFluxHelmRelease,
  chartRefUsers,
  expectedManagedBy,
  findDocs,
  fluxGuardFiles,
  fluxMoveFiles,
  FLUX_KS_NAMESPACE,
  identicalFacts,
  inlineValues,
  needsPruneGuard,
  PRUNE_ANNOTATION,
  setAnnotation,
  splitDocs,
  type AdoptionFile,
  type DocSource,
  type FoundDoc,
  type ReleaseOrigin,
} from "@charthouse/core/adoption";
import { adoptedFluxSettings, chartRefTarget } from "@charthouse/core/flux-release";
import { adoptedArgoSettings, applicationSetRefusal } from "@charthouse/core/argocd";
import { ARGO_IMAGE_UPDATER_PREFIX, markerPolicies, readImageMarkers, stripImageMarkers } from "@charthouse/core/keep-current";
import { FLUX_INDEX_FILE, mergeFluxIndex } from "@charthouse/core/flux-index";
import { automationRef, countImageMarkers, imageAutomationCoverage, proposedUpdatePath, repoDir, setUpdatePath, type ImageUpdateAutomationFact } from "@charthouse/core/image-automation-path";
import { compareSemVer, parseSemVer } from "@charthouse/core/semver";
import { DIRECT_APPROVAL_NOTE, isDirectDriver } from "@charthouse/core/rollout";
import { findSecretLikeValues } from "@charthouse/core/values";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, inArray, ne } from "drizzle-orm";
import { parse, stringify } from "yaml";

import { deliveredBy } from "./cluster-page";
import { DomainError } from "./errors";
import { getRepo, listBaseFiles, proposeChange, readBaseFiles, type GitOpsDeps, type GitopsRepo } from "./gitops";
import { recordWritten } from "./handedits";
import { recordLastKnownGood } from "./rollback";
import { checkLocks } from "./locks";
import { prTracking } from "./pull-requests";
import { checkRolloutPolicies } from "./policies";
import { matchGitopsRepo } from "./repo-identity";
import { log, nextRef, type Actor } from "./rollouts";
import { inOrgFleet, type OrgId } from "./scope";
import { releaseKey, releaseKeyOf } from "./release-key";

const { rollouts, rolloutTargets, charts, chartVersions, clusters, observedReleases, valuesLayers, fluxReleaseSettings, argocdReleaseSettings, releaseImageOwnership } = schema;

export type AdoptionImageChoice = "update-path" | "hand-over";
/** The observed object to adopt (namespace/name: the Helm release, HelmRelease or Application, as the agent reports it). */
export type AdoptionInput = { clusterId: string; namespace: string; name: string; managedBy: "helm" | "flux" | "argocd"; images?: AdoptionImageChoice };

/** Flux: the moved HelmRelease would leave the path of the ImageUpdateAutomation that advances its tags (contracts AdoptionImageAutomation). */
export type AdoptionImageAutomation = {
  warning: string;
  automation: string;
  updatePath: { available: true; file: string; from: string; to: string; how: "repoint" | "widen" | "root"; note: string } | { available: false; reason: string };
  handOver: { policies: string[] };
  choice: AdoptionImageChoice;
};

/**
 * How a stored adoption finds its release again: by the object (plan.adoption.object, newer adoptions), else by the
 * target's release key (release-key.ts; the same thing for Flux and Helm, the Helm release for Argo CD).
 */
function storedInput(r: typeof rollouts.$inferSelect, t: { clusterId: string; releaseNamespace: string; releaseName: string }, managedBy: AdoptionInput["managedBy"]): AdoptionInput & { by: "object" | "release" } {
  const object = (r.plan as { adoption?: { object?: { namespace: string; name: string } } }).adoption?.object;
  return object ? { clusterId: t.clusterId, ...object, managedBy, by: "object" } : { clusterId: t.clusterId, namespace: t.releaseNamespace, name: t.releaseName, managedBy, by: "release" };
}

type Release = typeof observedReleases.$inferSelect;
type Cluster = typeof clusters.$inferSelect;
/** The object's document in the repo; `oci`: the OCIRepository a chartRef HelmRelease points at (it moves too). */
type Source = { path: string; index: number; content: string; kustomization: string | null; kind: string; name: string; oci?: DocSource | null };

export type AdoptionPlan = {
  release: { clusterId: string; cluster: string; driver: Cluster["driver"]; namespace: string; name: string; managedBy: AdoptionInput["managedBy"]; chart: string; version: string };
  chart: { id: string; name: string } | null;
  version: { id: string; version: string } | null;
  method: "pull-request" | "record";
  steps: number;
  refusals: string[];
  identical: string[];
  notes: string[];
  repo: { name: string; baseBranch: string } | null;
  source: { path: string; kind: string; name: string } | null;
  files: AdoptionFile[];
  moveFiles: AdoptionFile[];
  approvalsRequired: number;
  blockedBy: string[];
  imageAutomation: AdoptionImageAutomation | null;
};

/** Most YAML files read under the applying Kustomization's path to find the object. */
const MAX_SCAN_FILES = 400;

const repoPath = (p: string | null | undefined) =>
  (p ?? "")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^\.$/, "");

/**
 * Everything an adoption needs, read now: the cluster and the observed release (NOT_FOUND outside the
 * organization), the catalog chart and version, the repo, the object's source file, and why it can't happen.
 */
async function context(db: Db, orgId: OrgId, deps: GitOpsDeps, input: AdoptionInput & { by?: "object" | "release" }) {
  const [cluster] = await db.select().from(clusters).where(and(eq(clusters.id, input.clusterId), inOrgFleet(orgId)));
  if (!cluster) throw new DomainError("NOT_FOUND", "Cluster not found");
  const byRelease = input.by === "release";
  const [release] = await db
    .select()
    .from(observedReleases)
    .where(
      and(
        eq(observedReleases.clusterId, cluster.id),
        eq(observedReleases.managedBy, input.managedBy),
        byRelease ? eq(releaseKey.namespace, input.namespace) : eq(observedReleases.namespace, input.namespace),
        byRelease ? eq(releaseKey.name, input.name) : eq(observedReleases.name, input.name),
      ),
    );
  if (!release) throw new DomainError("NOT_FOUND", `${cluster.name}'s agent doesn't report ${input.namespace}/${input.name} (${input.managedBy})`);
  const origin = (release.origin ?? null) as ReleaseOrigin | null;
  const refusals: string[] = [];
  const notes: string[] = [];

  // Already Charthouse's?
  const targets = await db
    .select({ ref: rollouts.ref, kind: rollouts.kind, chart: charts.name, releaseNamespace: rolloutTargets.releaseNamespace, releaseName: rolloutTargets.releaseName, status: rolloutTargets.status, createdAt: rollouts.createdAt })
    .from(rolloutTargets)
    .innerJoin(rollouts, eq(rollouts.id, rolloutTargets.rolloutId))
    .innerJoin(charts, eq(charts.id, rollouts.chartId))
    .where(and(eq(rolloutTargets.clusterId, cluster.id), eq(rollouts.organizationId, orgId)));
  const by = deliveredBy(release, targets);
  if (by.kind === "charthouse") refusals.push(`Charthouse already delivers this release (${by.rolloutRef ?? "its own Kustomization or app-of-apps applies it"}): there's nothing to adopt.`);

  // The catalog chart, by exactly the same name, and the version it runs.
  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.organizationId, orgId), eq(charts.name, release.chart), eq(charts.archived, false)));
  const [version] = chart
    ? await db
        .select({ id: chartVersions.id, version: chartVersions.version })
        .from(chartVersions)
        .where(and(eq(chartVersions.chartId, chart.id), eq(chartVersions.version, release.version), ne(chartVersions.status, "draft")))
    : [];
  if (!chart) refusals.push(`${release.chart} isn't in the catalog. Import ${release.chart} ${release.version} first: Charthouse adopts a release onto a catalog chart of exactly the same name, so the chart name helm-controller sees never changes.`);
  else if (!version) refusals.push(`${release.chart} ${release.version}, the version it runs, isn't imported. Import that version first, so the adopted release points at a version Charthouse knows.`);

  // The cluster's driver must be the controller that delivers it today.
  const want = expectedManagedBy(cluster.driver);
  if (release.managedBy !== want) {
    refusals.push(
      release.managedBy === "helm"
        ? `${cluster.name} delivers through ${cluster.driver}, but this release was installed with plain Helm. Writing a ${cluster.driver === "flux" ? "HelmRelease" : "Application"} for an existing Helm release hands it to a new controller with values Charthouse can't see (the agent never reads them): do that by hand, then adopt it.`
        : `${cluster.name} delivers through ${cluster.driver}, but this release is managed by ${release.managedBy}. Adopt it from a cluster registered with the ${release.managedBy} driver, or move it by hand.`,
    );
  }

  // An Application an ApplicationSet generates: its generator owns it, moving a copy would fight the controller.
  const appSet = release.managedBy === "argocd" ? (release.argo?.applicationSet ?? null) : null;
  if (appSet) refusals.push(applicationSetRefusal(appSet));

  let repo: GitopsRepo | null = null;
  let source: Source | null = null;
  if (adoptionMethod(cluster.driver) === "pull-request" && release.managedBy === want && !appSet) {
    if (!cluster.gitopsRepoId) refusals.push(`${cluster.name} has no GitOps repo connected. Connect the repo that holds its ${cluster.driver === "flux" ? "HelmReleases" : "Applications"} on the cluster page, then plan again.`);
    else {
      repo = await getRepo(db, orgId, cluster.gitopsRepoId);
      const found = await locate(repo, deps, cluster, release, origin);
      refusals.push(...found.refusals);
      notes.push(...found.notes);
      source = found.source;
    }
  }
  return { cluster, release, origin, chart: chart ?? null, version: version ?? null, repo, source, refusals, notes };
}

/** Find the release's object in the repo and check it (core checks), plus the repo-level checks. */
async function locate(repo: GitopsRepo, deps: GitOpsDeps, cluster: Cluster, release: Release, origin: ReleaseOrigin | null): Promise<{ source: Source | null; refusals: string[]; notes: string[] }> {
  const refusals: string[] = [];
  const notes: string[] = [];
  const prefix = repo.pathPrefix.replace(/^\/+|\/+$/g, "");
  const p = adoptedPaths({ prefix, cluster: cluster.name, chart: release.chart });
  const flux = cluster.driver === "flux";
  const kind = flux ? "HelmRelease" : "Application";

  // Something must apply what Charthouse writes for this cluster.
  const bootstrap = flux ? p.index : [prefix, `bootstrap/${cluster.name}.yaml`].filter(Boolean).join("/");
  const present = await readBaseFiles(repo, deps, [bootstrap, flux ? p.fluxFile : p.applicationFile]);
  if (present.get(bootstrap) == null) {
    refusals.push(
      flux
        ? `${bootstrap} isn't on ${repo.baseBranch}: nothing applies what Charthouse writes for ${cluster.name} yet, so the moved HelmRelease would be applied by nobody. Merge the cluster's bootstrap PR (Setup), then plan again.`
        : `${bootstrap} (Charthouse's app-of-apps for ${cluster.name}) isn't on ${repo.baseBranch}: nothing would sync the moved Application. Merge the cluster's bootstrap PR (Setup), then plan again.`,
    );
  }
  if (present.get(flux ? p.fluxFile : p.applicationFile) != null) refusals.push(`${flux ? p.fluxFile : p.applicationFile} already exists on ${repo.baseBranch}: Charthouse already has files for ${release.chart} on ${cluster.name}. Sort that out in the repo first.`);

  // Where to look: the path of the Kustomization that applies it (Flux), else the repo's prefix.
  const owner = origin?.owner ?? null;
  if (flux) {
    if (!owner) {
      refusals.push("The agent doesn't report which Flux Kustomization applies this HelmRelease (an agent older than 0.5.0, or without the kustomizations read rule in deploy/agent/rbac.yaml). Charthouse needs it to find the file and to know whether that Kustomization prunes: update the agent, then plan again.");
      return { source: null, refusals, notes };
    }
    if (owner.name === release.name && owner.namespace === FLUX_KS_NAMESPACE) {
      refusals.push(`The Flux Kustomization that applies it is ${FLUX_KS_NAMESPACE}/${owner.name}: the name Charthouse gives its own Kustomization for this release. Two Kustomizations can't share a name; rename that one (or move the release by hand).`);
    }
    const match = await matchGitopsRepo(repo, deps, owner.sourceUrl);
    if (match.same === false) {
      const canonical = match.canonical ? ` (${match.canonical.url} and ${match.canonical.repo} on the forge)` : "";
      refusals.push(`The Kustomization ${owner.namespace}/${owner.name} applies it from ${owner.sourceUrl}, but ${cluster.name}'s GitOps repo in Charthouse is ${repo.url}${canonical}. Charthouse can only move a HelmRelease within the repo it writes to.`);
      return { source: null, refusals, notes };
    }
    if (match.same === "unknown") {
      refusals.push(
        `The Kustomization ${owner.namespace}/${owner.name} applies it from ${owner.sourceUrl}, but ${cluster.name}'s GitOps repo in Charthouse is ${repo.url}, and Charthouse couldn't ask ${match.forge} whether they're the same repository (renamed or transferred): ${match.error}. If they are, update the Flux GitRepository's URL to ${repo.url}, then plan again; Charthouse can only move a HelmRelease within the repo it writes to.`,
      );
      return { source: null, refusals, notes };
    }
    if (match.same === true && match.redirect) {
      const r = match.redirect;
      notes.push(
        r.stale === "url"
          ? `Flux reads this repo through an old URL (${r.from} → ${r.to}); ${r.forge} redirects it. Consider updating the GitRepository URL.`
          : `Charthouse's GitOps repo URL for ${cluster.name} is an old name (${r.from} → ${r.to}); ${r.forge} redirects it. Consider updating the repo's URL in Charthouse.`,
      );
    }
    if (match.same === null) notes.push(`The agent didn't report which Git repository ${owner.namespace}/${owner.name} applies from; Charthouse assumes ${repo.name}, and found the HelmRelease there.`);
  }
  const dir = flux ? repoPath(owner!.path) : prefix;
  if (!dir) {
    refusals.push(
      flux
        ? `The Kustomization ${owner!.namespace}/${owner!.name} applies the whole repository (path ./), which is too much for Charthouse to search safely. Move the release by hand.`
        : "Charthouse can't tell where the Application is defined (Argo CD doesn't report it, and the repo has no path prefix to search). Move it by hand.",
    );
    return { source: null, refusals, notes };
  }
  const listed = (await listBaseFiles(repo, deps, [dir])).filter((f) => /\.ya?ml$/i.test(f) && !f.startsWith(`${p.clusterDir}/`));
  if (listed.length > MAX_SCAN_FILES) {
    refusals.push(`${dir} has ${listed.length} YAML files, more than Charthouse searches (${MAX_SCAN_FILES}). Move the release by hand.`);
    return { source: null, refusals, notes };
  }
  const contents = await readBaseFiles(repo, deps, listed);
  const docs = findDocs(contents, { kind, name: release.name, namespace: release.namespace });
  if (!docs.length) {
    refusals.push(`No ${kind} ${release.namespace}/${release.name} under ${dir} on ${repo.baseBranch}${flux ? ` (the path ${owner!.namespace}/${owner!.name} applies)` : ""}. It may come from a kustomize base outside that path: move it by hand.`);
    return { source: null, refusals, notes };
  }
  if (docs.length > 1) {
    refusals.push(`${docs.length} ${kind} documents named ${release.namespace}/${release.name} under ${dir} (${docs.map((d) => d.path).join(", ")}): a base and an overlay? Charthouse only moves a single, complete definition.`);
    return { source: null, refusals, notes };
  }
  const doc = docs[0]!;
  const docDir = doc.path.includes("/") ? doc.path.slice(0, doc.path.lastIndexOf("/")) : "";
  const kPath = [docDir, "kustomization.yaml"].filter(Boolean).join("/");
  const kustomization = contents.get(kPath) ?? (await readBaseFiles(repo, deps, [kPath])).get(kPath) ?? null;
  if (kustomization && /^(patches|patchesStrategicMerge|patchesJson6902|replacements|namespace)\s*:/m.test(kustomization)) {
    refusals.push(`${kPath} patches or re-namespaces what it applies (patches, replacements or namespace), so ${doc.path} may not be what runs. Charthouse only moves a definition that is applied as written.`);
  }
  // chartRef: the OCIRepository it points at moves with it, so it must be found under the same path, and be its own.
  let oci: DocSource | null = null;
  let ociCheck: { doc: FoundDoc | null; docs: number; users: number; searched: string } | null = null;
  const target = flux ? chartRefTarget(doc.obj as { metadata?: { namespace?: string }; spec?: { chartRef?: unknown } }) : null;
  if (target && !("refusal" in target)) {
    const found = findDocs(contents, { kind: "OCIRepository", name: target.name, namespace: target.namespace });
    ociCheck = { doc: found[0] ?? null, docs: found.length, users: chartRefUsers(contents, target), searched: dir };
    const o = found.length === 1 ? found[0]! : null;
    if (o) {
      const oDir = o.path.includes("/") ? o.path.slice(0, o.path.lastIndexOf("/")) : "";
      const oKPath = [oDir, "kustomization.yaml"].filter(Boolean).join("/");
      const oK = oKPath === kPath ? kustomization : (contents.get(oKPath) ?? (await readBaseFiles(repo, deps, [oKPath])).get(oKPath) ?? null);
      if (oKPath !== kPath && oK && /^(patches|patchesStrategicMerge|patchesJson6902|replacements|namespace)\s*:/m.test(oK)) {
        refusals.push(`${oKPath} patches or re-namespaces what it applies (patches, replacements or namespace), so ${o.path} may not be what runs. Charthouse only moves a definition that is applied as written.`);
      }
      oci = { path: o.path, index: o.index, content: contents.get(o.path)!, kustomization: oK };
    }
  }
  const check = flux
    ? checkFluxHelmRelease({ doc, release: { name: release.name, namespace: release.namespace, chart: release.chart, version: release.version }, catalogChart: release.chart, origin, oci: ociCheck })
    : checkArgoApplication({ doc, release: { name: release.name, chart: release.chart }, catalogChart: release.chart, origin, liveRelease: { name: release.releaseName, namespace: release.releaseNamespace } });
  refusals.push(...check.refusals);
  notes.push(...check.notes);
  return { source: { path: doc.path, index: doc.index, content: contents.get(doc.path)!, kustomization, kind, name: release.name, oci }, refusals, notes };
}

/** The change(s) a PR adoption proposes: step 1 (guard) and the move, from the base branch as it is now. */
async function proposal(db: Db, deps: GitOpsDeps, ctx: Awaited<ReturnType<typeof context>>) {
  const { cluster, release, repo, source } = ctx;
  if (!repo || !source) return { steps: 1, files: [] as AdoptionFile[], moveFiles: [] as AdoptionFile[] };
  const prefix = repo.pathPrefix.replace(/^\/+|\/+$/g, "");
  if (cluster.driver === "argocd") {
    const files = argoMoveFiles({ prefix, cluster: cluster.name, chart: release.chart, source });
    return { steps: 1, files, moveFiles: [] };
  }
  const p = adoptedPaths({ prefix, cluster: cluster.name, chart: release.chart });
  const indexBefore = (await readBaseFiles(repo, deps, [p.index])).get(p.index) ?? null;
  let indexAfter: string;
  try {
    indexAfter = mergeFluxIndex(indexBefore, [p.fluxEntry]);
  } catch (err) {
    throw new DomainError("CONFLICT", `${p.index}: ${(err as Error).message}. Fix it in the repo, then plan again.`);
  }
  const oci = source.oci;
  const move = (after: Map<string, string>) =>
    fluxMoveFiles({
      prefix,
      cluster: cluster.name,
      chart: release.chart,
      releaseName: release.name,
      source: { ...source, content: after.get(source.path) ?? source.content },
      oci: oci ? { ...oci, content: after.get(oci.path) ?? oci.content } : null,
      index: { before: indexBefore, after: indexAfter },
    });
  if (!needsPruneGuard(ctx.origin)) return { steps: 1, files: move(new Map()), moveFiles: [] };
  const guard = fluxGuardFiles(source, oci);
  return { steps: 2, files: guard, moveFiles: move(new Map(guard.map((f) => [f.path, f.after!]))) };
}

// ---------------------------------------------------------------------------
// Flux image automation after the move (core/image-automation-path)

type ImageCheck = { notes: string[]; step: AdoptionImageAutomation | null; edit: AdoptionFile | null };

/**
 * Flux: does the ImageUpdateAutomation that rewrites the HelmRelease's $imagepolicy markers still cover it once
 * it moves? When not: the warning, and the two ways out: (a) the move PR also changes that automation's
 * update.path (only when its file is found once in this repo, outside the files the move changes), or (b) hand the
 * images to Charthouse. `moveFiles`: the move as proposed, to see which markers stay under the old path.
 */
async function imageAutomationCheck(deps: GitOpsDeps, ctx: Awaited<ReturnType<typeof context>>, moveFiles: AdoptionFile[], opts: { choice: AdoptionImageChoice | null; handedOver: boolean }): Promise<ImageCheck> {
  const { cluster, release, repo, source, origin } = ctx;
  const none: ImageCheck = { notes: [], step: null, edit: null };
  if (cluster.driver !== "flux" || !repo || !source) return none;
  const markers = readImageMarkers(splitDocs(source.content)[source.index] ?? "");
  if (!markers.length) return none;
  if (opts.handedOver) return { ...none, notes: [`Images are handed over to Charthouse: the move removes the HelmRelease's $imagepolicy markers (${markerPolicies(markers).join(", ")}) in Charthouse's files, so Flux image automation no longer matters for it.`] };
  const to = adoptedPaths({ prefix: repo.pathPrefix.replace(/^\/+|\/+$/g, ""), cluster: cluster.name, chart: release.chart }).helmRelease;
  const cov = imageAutomationCoverage({
    markers: markers.length,
    policies: markerPolicies(markers),
    from: source.path,
    to,
    automations: (cluster.imageAutomation?.automations ?? null) as ImageUpdateAutomationFact[] | null,
    repoUrls: [origin?.owner?.sourceUrl, repo.url],
    baseBranch: repo.baseBranch,
    cluster: cluster.name,
  });
  if (cov.status !== "outside") return { ...none, notes: cov.notes };
  const a = cov.automations[0]!;
  let updatePath: AdoptionImageAutomation["updatePath"];
  let edit: AdoptionFile | null = null;
  if (cov.automations.length > 1) {
    updatePath = { available: false, reason: `${cov.automations.map(automationRef).join(" and ")} all update it: change their update.path in ${repo.name} by hand before the move, or hand the images over.` };
  } else {
    const found = await findAutomationDoc(repo, deps, a);
    if ("reason" in found) updatePath = { available: false, reason: found.reason };
    else if (moveFiles.some((f) => f.path === found.path)) updatePath = { available: false, reason: `${automationRef(a)} is defined in ${found.path}, a file the move itself changes: change its update.path by hand, or hand the images over.` };
    else {
      const proposal = proposedUpdatePath({ current: a.path, to, otherMarkers: await markersLeft(repo, deps, a.path, moveFiles) });
      const after = setUpdatePath(found.content, found.index, proposal.path);
      if (after === null) updatePath = { available: false, reason: `${found.path} has no spec.update.path line for ${automationRef(a)} to change.` };
      else {
        updatePath = { available: true, file: found.path, from: `./${repoDir(a.path)}`, to: proposal.path, how: proposal.how, note: proposal.note };
        edit = { path: found.path, before: found.content, after, note: `Flux image automation ${automationRef(a)}: update.path ./${repoDir(a.path)} → ${proposal.path}, so it keeps advancing the moved HelmRelease's image tags. ${proposal.note}` };
      }
    }
  }
  const choice: AdoptionImageChoice = opts.choice === "hand-over" || !updatePath.available ? "hand-over" : "update-path";
  return { notes: cov.notes, step: { warning: cov.warning, automation: automationRef(a), updatePath, handOver: { policies: markerPolicies(markers) }, choice }, edit: choice === "update-path" ? edit : null };
}

/**
 * The automation's document in the repo: YAML files in the folders above its update.path (and their flux-system
 * folders) and under it, read from its top-level folder. Exactly one match, or why not.
 */
async function findAutomationDoc(repo: GitopsRepo, deps: GitOpsDeps, a: ImageUpdateAutomationFact): Promise<{ path: string; index: number; content: string } | { reason: string }> {
  const dir = repoDir(a.path);
  const top = dir.split("/")[0]!;
  const notFound = { reason: `Charthouse couldn't find ImageUpdateAutomation ${automationRef(a)} in ${repo.name} (it looks in the folders above ./${dir} and under it): change its update.path by hand, or hand the images over.` };
  if (!top) return notFound;
  let listed: string[];
  try {
    listed = await listBaseFiles(repo, deps, [top]);
  } catch {
    return notFound;
  }
  const above = (d: string) => d === dir || dir.startsWith(`${d}/`);
  const near = listed.filter((f) => {
    if (!/\.ya?ml$/i.test(f)) return false;
    const d = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    return above(d) || d.startsWith(`${dir}/`) || (d.endsWith("/flux-system") && above(d.slice(0, -"/flux-system".length)));
  });
  if (near.length > MAX_SCAN_FILES) return notFound;
  const docs = findDocs(await readBaseFiles(repo, deps, near), { kind: "ImageUpdateAutomation", name: a.name, namespace: a.namespace });
  if (!docs.length) return notFound;
  if (docs.length > 1) return { reason: `${docs.length} ImageUpdateAutomation documents named ${automationRef(a)} in ${repo.name} (${docs.map((d) => d.path).join(", ")}): change its update.path by hand, or hand the images over.` };
  const d = docs[0]!;
  const content = (await readBaseFiles(repo, deps, [d.path])).get(d.path);
  return content ? { path: d.path, index: d.index, content } : notFound;
}

/** Whether files under the automation's current path still carry $imagepolicy markers once the move is merged (unknown: assume they do). */
async function markersLeft(repo: GitopsRepo, deps: GitOpsDeps, path: string | null, moveFiles: AdoptionFile[]): Promise<boolean> {
  const dir = repoDir(path);
  if (!dir) return true;
  let listed: string[];
  try {
    listed = (await listBaseFiles(repo, deps, [dir])).filter((f) => /\.ya?ml$/i.test(f));
  } catch {
    return true;
  }
  if (listed.length > MAX_SCAN_FILES) return true;
  const base = await readBaseFiles(repo, deps, listed);
  const changed = new Map(moveFiles.map((f) => [f.path, f.after]));
  return listed.some((f) => countImageMarkers(changed.has(f) ? changed.get(f) : base.get(f)) > 0);
}

/** The move's files for a choice: (a) plus the automation's update.path change; (b) without the markers in Charthouse's own files. */
function withImageChoice(files: AdoptionFile[], img: ImageCheck, ownDir: string, handOver: boolean): AdoptionFile[] {
  if (handOver) return files.map((f) => (f.after !== null && f.path.startsWith(ownDir) ? { ...f, after: withoutImageAutomation(f.after), note: `${f.note}; image automation markers removed (images handed over to Charthouse)` } : f));
  return img.edit ? [...files, img.edit] : files;
}

/** Whether and how a release can be adopted, with the PR it would open. Nothing is stored or proposed. */
export async function planAdoption(db: Db, orgId: OrgId, deps: GitOpsDeps, input: AdoptionInput): Promise<AdoptionPlan> {
  const ctx = await context(db, orgId, deps, input);
  const { cluster, release, chart, version, repo, source } = ctx;
  const refusals = [...ctx.refusals];
  // Locks: one active rollout per (cluster, release).
  if (chart && version) {
    try {
      await checkLocks(db, orgId, { chartId: chart.id, toVersionId: version.id, kind: "adopt", targets: [{ clusterId: cluster.id, name: cluster.name, release: releaseKeyOf(release) }] });
    } catch (err) {
      refusals.push((err as Error).message);
    }
  }
  const out: { steps: number; files: AdoptionFile[]; moveFiles: AdoptionFile[] } = refusals.length ? { steps: needsPruneGuard(ctx.origin) && cluster.driver === "flux" ? 2 : 1, files: [], moveFiles: [] } : await proposal(db, deps, ctx);
  let approvalsRequired = adoptionApprovals();
  const blockedBy: string[] = [];
  const notes = [...adoptionNotes({ driver: cluster.driver, steps: out.steps, chart: release.chart }), ...ctx.notes];
  // Adoptions always need one approval; on a direct driver the plan says why (core/rollout directApprovalFloor).
  if (isDirectDriver(cluster.driver)) notes.push(DIRECT_APPROVAL_NOTE);
  // Flux image automation: does it still reach the moved HelmRelease? The choice shapes the move PR (the last one).
  let imageAutomation: AdoptionImageAutomation | null = null;
  if (!refusals.length && repo && source && cluster.driver === "flux") {
    const handedOver = await imagesHandedOver(db, orgId, { clusterId: cluster.id, releaseNamespace: release.namespace, releaseName: release.name });
    const move = out.steps === 2 ? out.moveFiles : out.files;
    const img = await imageAutomationCheck(deps, ctx, move, { choice: input.images ?? null, handedOver });
    notes.push(...img.notes);
    imageAutomation = img.step;
    if (img.step) {
      const ownDir = `${adoptedPaths({ prefix: repo.pathPrefix.replace(/^\/+|\/+$/g, ""), cluster: cluster.name, chart: release.chart }).clusterDir}/`;
      const next = withImageChoice(move, img, ownDir, img.step.choice === "hand-over");
      if (out.steps === 2) out.moveFiles = next;
      else out.files = next;
    }
  }
  if (chart && version) {
    const policy = await checkRolloutPolicies(db, orgId, { chartId: chart.id, toVersionId: version.id, environments: [cluster.environment], severity: ADOPT_SEVERITY, removal: true });
    approvalsRequired = adoptionApprovals(policy.approvalsRequired);
    blockedBy.push(...new Set(policy.blocked));
    notes.push(...policy.warnings);
  }
  if (adoptionMethod(cluster.driver) === "pull-request" && release.managedBy === "flux" && !refusals.length) {
    const layer = await clusterLayer(db, chart!.id, cluster.id);
    const values = source ? inlineValues("flux", splitDocs(source.content)[source.index]!) : null;
    if (layer) notes.push(`${chart!.name} already has a values layer for ${cluster.name}: Charthouse's first upgrade renders from it (and any environment or label layers), not from the HelmRelease's values. Compare them in that upgrade plan's values diff.`);
    else if (values && findSecretLikeValues(values).length) notes.push(`The HelmRelease's values include keys that look like credentials (${findSecretLikeValues(values).join(", ")}), so Charthouse won't copy them into a values layer. Move those to the chart's Secrets tab before the first upgrade.`);
    else if (values) notes.push(`Once adopted, Charthouse saves the HelmRelease's values as ${chart!.name}'s values layer for ${cluster.name}, so its first upgrade renders the same values.`);
  }
  return {
    release: { clusterId: cluster.id, cluster: cluster.name, driver: cluster.driver, namespace: release.namespace, name: release.name, managedBy: release.managedBy, chart: release.chart, version: release.version },
    chart,
    version,
    method: adoptionMethod(cluster.driver),
    steps: out.steps,
    refusals,
    identical: identicalFacts({ managedBy: release.managedBy, name: release.name, namespace: release.namespace, chart: release.chart, version: release.version, helmRelease: { name: release.releaseName, namespace: release.releaseNamespace } }),
    notes,
    repo: repo ? { name: repo.name, baseBranch: repo.baseBranch } : null,
    source: source ? { path: source.path, kind: source.kind, name: source.name } : null,
    files: out.files,
    moveFiles: out.moveFiles,
    approvalsRequired,
    blockedBy,
    imageAutomation,
  };
}

async function clusterLayer(db: Db, chartId: string, clusterId: string) {
  const [row] = await db
    .select({ id: valuesLayers.id })
    .from(valuesLayers)
    .where(and(eq(valuesLayers.chartId, chartId), eq(valuesLayers.scopeKind, "cluster"), eq(valuesLayers.scopeValue, clusterId)));
  return row ?? null;
}

/** Store an adoption as a rollout (kind adopt). Refused while the plan has refusals or a policy blocks it. */
export async function createAdoption(db: Db, orgId: OrgId, deps: GitOpsDeps, input: AdoptionInput, actor: Actor) {
  const plan = await planAdoption(db, orgId, deps, input);
  // The rollout target names the release by its key (release-key.ts), like every other rollout of it.
  const [observed] = await db
    .select({ managedBy: observedReleases.managedBy, name: observedReleases.name, namespace: observedReleases.namespace, releaseName: observedReleases.releaseName, releaseNamespace: observedReleases.releaseNamespace })
    .from(observedReleases)
    .where(and(eq(observedReleases.clusterId, input.clusterId), eq(observedReleases.managedBy, input.managedBy), eq(observedReleases.namespace, input.namespace), eq(observedReleases.name, input.name)));
  const key = observed ? releaseKeyOf(observed) : { namespace: input.namespace, name: input.name };
  if (plan.refusals.length) throw new DomainError("CONFLICT", `Can't adopt ${input.namespace}/${input.name}: ${plan.refusals.join(" ")}`);
  if (plan.blockedBy.length) throw new DomainError("CONFLICT", `Blocked by policy: ${plan.blockedBy.join("; ")}`);
  const [cluster] = await db.select().from(clusters).where(eq(clusters.id, input.clusterId));
  const ref = await nextRef(db, orgId);
  const waves = [{ n: 1, name: "Adopt", clusterIds: [cluster!.id], gate: plan.method === "record" ? "Ownership recorded" : "The agent reports the release applied by Charthouse" }];
  const [row] = await db
    .insert(rollouts)
    .values({
      organizationId: orgId,
      ref,
      kind: "adopt",
      chartId: plan.chart!.id,
      toVersionId: plan.version!.id,
      slice: { clusterIds: [cluster!.id], waves: "single" },
      severity: ADOPT_SEVERITY,
      approvalsRequired: plan.approvalsRequired,
      status: "planned",
      plan: {
        kind: "adopt",
        chart: plan.chart,
        toVersion: plan.version,
        removal: null,
        slice: { clusterIds: [cluster!.id], waves: "single" },
        install: null,
        severity: ADOPT_SEVERITY,
        approvalsRequired: plan.approvalsRequired,
        inSlice: 1,
        notRunning: 0,
        paths: [],
        targets: [{ clusterId: cluster!.id, valuesChanges: [], valuesChangesTotal: 0, overrideWarnings: [] }],
        excluded: [],
        waves,
        notes: [...plan.identical.map((x) => `Stays identical: ${x}`), ...plan.notes],
        bakeMinutesByEnvironment: {},
        adoption: { managedBy: plan.release.managedBy, method: plan.method, steps: plan.steps, source: plan.source, images: plan.imageAutomation?.choice ?? null, object: { namespace: plan.release.namespace, name: plan.release.name } },
      },
      createdBy: actor.id,
      createdByName: actor.name,
    })
    .returning({ id: rollouts.id });
  await db.insert(rolloutTargets).values({ rolloutId: row!.id, clusterId: cluster!.id, wave: 1, fromVersion: plan.release.version, releaseName: key.name, releaseNamespace: key.namespace });
  const how = plan.method === "record" ? "record ownership (no change to the cluster)" : plan.steps === 2 ? `two PRs to ${plan.repo!.name} (prune guard, then the move)` : `one PR to ${plan.repo!.name}`;
  const img = plan.imageAutomation;
  const images = !img
    ? ""
    : img.choice === "update-path" && img.updatePath.available
      ? ` Image automation: the move also changes ${img.automation}'s update.path to ${img.updatePath.to} (${img.updatePath.file}).`
      : ` Image automation: ${img.automation} wouldn't cover the moved HelmRelease, so its images are handed over to Charthouse when the move is delivered.`;
  await log(db, row!.id, actor.name, `Planned adoption of ${plan.release.namespace}/${plan.release.name} (${plan.release.chart} ${plan.release.version}) on ${plan.release.cluster}: ${how}. Release name, namespace, chart name and values stay identical.${images} Needs ${plan.approvalsRequired} ${plan.approvalsRequired === 1 ? "approval" : "approvals"}.`, "info", "planned");
  return { ref };
}

// ---------------------------------------------------------------------------
// Delivery

type Target = typeof rolloutTargets.$inferSelect;

/** Deliver an adoption (wave 1), or re-deliver it: re-checked against the repo and the agent's latest report first. */
export async function deliverAdoptionWave(db: Db, deps: GitOpsDeps, r: typeof rollouts.$inferSelect, wave: number, actor: Actor, opts: { retry?: boolean } = {}) {
  const [row] = await db.select({ t: rolloutTargets, driver: clusters.driver, name: clusters.name }).from(rolloutTargets).innerJoin(clusters, eq(clusters.id, rolloutTargets.clusterId)).where(and(eq(rolloutTargets.rolloutId, r.id), eq(rolloutTargets.wave, wave)));
  await db.update(rollouts).set({ status: "running", currentWave: wave }).where(eq(rollouts.id, r.id));
  if (!row || (opts.retry && row.t.status === "healthy")) {
    await log(db, r.id, actor.name, `Wave ${wave} of the adoption ${opts.retry ? "re-delivered" : "delivered"}: nothing to deliver`, "info", "delivered");
    return;
  }
  const t = row.t;
  const set = (v: Partial<typeof rolloutTargets.$inferInsert>) => db.update(rolloutTargets).set(v).where(eq(rolloutTargets.id, t.id));
  const managedBy = ((r.plan as { adoption?: { managedBy?: AdoptionInput["managedBy"] } }).adoption?.managedBy ?? expectedManagedBy(row.driver)) as AdoptionInput["managedBy"];
  const input = storedInput(r, t, managedBy);

  if (adoptionMethod(row.driver) === "record") {
    const [rel] = await db.select({ id: observedReleases.id }).from(observedReleases).where(and(eq(observedReleases.clusterId, t.clusterId), eq(observedReleases.managedBy, managedBy), eq(releaseKey.namespace, t.releaseNamespace), eq(releaseKey.name, t.releaseName)));
    if (!rel) {
      await set({ status: "held", note: `${row.name}'s agent no longer reports ${t.releaseNamespace}/${t.releaseName}: nothing to adopt. Check the release, then re-deliver.` });
      await log(db, r.id, actor.name, `Adoption held: ${row.name} no longer reports ${t.releaseNamespace}/${t.releaseName}`, "breaking", "delivery_failed");
      return;
    }
    await set({ status: "healthy", files: [], deliveryRef: null, prUrl: null, note: "Ownership recorded: Charthouse delivers this release from now on. Nothing was sent to the cluster." });
    await recordAdoptedBaseline(db, r, t);
    await log(db, r.id, actor.name, `Adopted ${t.releaseNamespace}/${t.releaseName} on ${row.name}: ownership recorded, nothing sent to the cluster`, "safe", "healthy");
    await finish(db, r);
    return;
  }

  let ctx: Awaited<ReturnType<typeof context>>;
  try {
    ctx = await context(db, r.organizationId, deps, input);
  } catch (err) {
    await set({ status: "held", note: `${(err as Error).message}. Re-deliver once fixed.` });
    await log(db, r.id, actor.name, `Adoption held: ${(err as Error).message}`, "breaking", "delivery_failed");
    return;
  }
  // The rollout itself is "Charthouse delivers it" from the moment it's healthy; until then deliveredBy says gitops, so no refusal for that here.
  const refusals = ctx.refusals.filter((x) => !x.startsWith("Charthouse already delivers"));
  if (refusals.length || !ctx.repo || !ctx.source) {
    await set({ status: "held", files: [], prUrl: null, note: `Nothing proposed: ${refusals.join(" ") || "the object wasn't found in the repo"}. Fix it, then re-deliver.` });
    await log(db, r.id, actor.name, `Adoption held, the release changed since it was planned: ${refusals.join(" ")}`, "breaking", "delivery_failed");
    return;
  }
  const repo = ctx.repo;
  const out = await proposal(db, deps, ctx);
  const guardStep = out.steps === 2;
  if (guardStep) {
    // Merged already, not live yet: wait for Flux and the agent rather than proposing the same change again.
    const doc = parse(splitDocs(ctx.source.content)[ctx.source.index]!) as { metadata?: { annotations?: Record<string, string> } };
    if (doc?.metadata?.annotations?.[PRUNE_ANNOTATION] === "disabled") {
      await set({ status: "delivered", note: `Step 1 of 2 is merged (${ctx.source.path} has the prune guard), but the agent doesn't report it live yet. Once Flux applies it and the agent reports it, re-deliver for step 2, the move.` });
      await log(db, r.id, actor.name, "Adoption waits: the prune guard is merged but not reported live yet", "info", "delivered");
      return;
    }
  }
  // Images handed over before the move (keep-current.ts): the moved object drops its image automation markers /
  // Image Updater annotations, in Charthouse's own files only; the user deletes the ImagePolicies themselves.
  let handedOver = !guardStep && (await imagesHandedOver(db, r.organizationId, t));
  const ownDir = `${adoptedPaths({ prefix: repo.pathPrefix.replace(/^\/+|\/+$/g, ""), cluster: row.name, chart: ctx.release.chart }).clusterDir}/`;
  // Flux image automation, checked again against the repo and the agent's latest report, with the plan's choice.
  let img: ImageCheck = { notes: [], step: null, edit: null };
  if (!guardStep) {
    const choice = (r.plan as { adoption?: { images?: AdoptionImageChoice | null } }).adoption?.images ?? null;
    img = await imageAutomationCheck(deps, ctx, out.files, { choice, handedOver });
    if (img.step) {
      const why =
        choice === "update-path" && !img.step.updatePath.available
          ? `the plan changes its update.path, but Charthouse can't now: ${img.step.updatePath.reason}`
          : choice === null
            ? "the plan doesn't say what to do about it"
            : null;
      if (why) {
        await set({ status: "held", files: [], prUrl: null, note: `Nothing proposed: ${img.step.warning} ${why[0]!.toUpperCase()}${why.slice(1)}. Plan the adoption again and choose how to keep its images advancing.` });
        await log(db, r.id, actor.name, `Adoption held: ${img.step.warning}`, "breaking", "delivery_failed");
        return;
      }
      if (img.step.choice === "hand-over") {
        await handOverAtMove(db, r, t, ctx);
        handedOver = true;
      }
    }
  }
  const files = withImageChoice(out.files, img, ownDir, handedOver);
  const branch = `charthouse/${r.ref.toLowerCase()}/${guardStep ? "guard" : "move"}`;
  const writes = files.filter((f) => f.after !== null).map((f) => ({ path: f.path, content: f.after! }));
  const deletes = files.filter((f) => f.after === null).map((f) => f.path);
  const title = guardStep
    ? `Prepare adopting ${t.releaseName} on ${row.name}: prune guard (${r.ref} step 1 of 2)`
    : `Adopt ${t.releaseName} on ${row.name} into Charthouse (${r.ref}${(r.plan as { adoption?: { steps?: number } }).adoption?.steps === 2 ? " step 2 of 2" : ""})`;
  const body = [
    guardStep
      ? `Charthouse adoption ${r.ref}, step 1 of 2: add ${PRUNE_ANNOTATION}: disabled to the HelmRelease ${t.releaseNamespace}/${t.releaseName}, where it is.`
      : `Charthouse adoption ${r.ref}: move ${ctx.source.kind} ${ctx.release.namespace}/${ctx.release.name} under Charthouse's path for ${row.name}, and remove it from ${ctx.source.path}, in this one change.`,
    "",
    "Stays identical:",
    ...identicalFacts({ managedBy, name: ctx.release.name, namespace: ctx.release.namespace, chart: ctx.release.chart, version: ctx.release.version, helmRelease: { name: ctx.release.releaseName, namespace: ctx.release.releaseNamespace } }).map((x) => `- ${x}`),
    "",
    "Files:",
    ...files.map((f) => `- ${f.path}: ${f.note}`),
    "",
    guardStep
      ? `Why first: the Kustomization that applies this HelmRelease today prunes. With the guard live, it can't delete the HelmRelease when it leaves its path (deleting a HelmRelease makes helm-controller uninstall the release). The annotation doesn't change the spec, so helm-controller does nothing. After merging, Charthouse waits for the agent to report the guard, then proposes the move.`
      : ctx.cluster.driver === "flux"
        ? "Merging this hands the HelmRelease to Charthouse's Flux Kustomization. The spec is unchanged, so helm-controller has nothing to do: no upgrade, no restart, no reinstall."
        : "Merging this hands the Application to Charthouse's app-of-apps. The Application is unchanged (same name, namespace, project, destination and sync policy, which Charthouse keeps on its upgrades) and has no resources finalizer, so its objects keep running throughout.",
    "",
    ...adoptionNotes({ driver: ctx.cluster.driver, steps: out.steps, chart: ctx.release.chart }).map((n) => `> ${n}`),
  ].join("\n");
  try {
    const res = await proposeChange(repo, deps, { branch, files: writes, deletes, title, body });
    // Charthouse's own files, recorded so a later hand edit is merged rather than overwritten.
    const own = writes.filter((w) => w.path.startsWith(`${adoptedPaths({ prefix: repo.pathPrefix.replace(/^\/+|\/+$/g, ""), cluster: row.name, chart: ctx.release.chart }).clusterDir}/`));
    if (!guardStep && own.length) await recordWritten(db, repo, { rolloutId: r.id, branch, files: own, baseSha: new Map(own.map((f) => [f.path, null])) });
    const note = guardStep
      ? `Step 1 of 2 (the prune guard) ${res.prUrl ? "proposed in a pull request" : res.changed ? `pushed to ${branch}` : "already on the branch"}. Merge it; once the agent reports the guard live, re-deliver for the move.`
      : `The move ${res.prUrl ? "is proposed in a pull request" : res.changed ? `is pushed to ${branch}` : "is already on the branch"}; merging it hands the release to Charthouse. Done when the agent reports it applied by Charthouse.`;
    await set({ status: "delivered", files: files.map((f) => ({ path: f.path, content: f.after ?? "", note: f.after === null ? `deleted · ${f.note}` : f.note })), deliveryRef: `${repo.name}:${branch}`, ...prTracking(res.prUrl), note });
    await log(db, r.id, actor.name, `Adoption ${guardStep ? "step 1 (prune guard)" : "move"} ${opts.retry ? "re-delivered" : "delivered"}: ${res.prUrl ? `PR ${res.prUrl}` : `${repo.name} ${branch}`}`, "info", "delivered");
  } catch (err) {
    const msg = (err as Error).message;
    await set({ status: "held", files: [], note: `Couldn't propose to ${repo.name}: ${msg}. Re-deliver once fixed.` });
    await log(db, r.id, "charthouse", `Couldn't propose the adoption to ${repo.name}: ${msg}`, "breaking", "delivery_failed");
  }
}

// ---------------------------------------------------------------------------
// Completion

/**
 * Bring an adoption's delivered target up to date from the agent's last report: applied by Charthouse's own
 * object is done (healthy; the HelmRelease's inline values become the cluster's values layer when it has none);
 * the release gone from the report is a failure. Returns whether it newly failed.
 */
export async function refreshAdoptionTargets(db: Db, r: typeof rollouts.$inferSelect, delivered: Target[]): Promise<boolean> {
  if (!delivered.length) return false;
  const managedBy = (r.plan as { adoption?: { managedBy?: AdoptionInput["managedBy"] } }).adoption?.managedBy;
  let newlyFailed = false;
  for (const t of delivered) {
    const [c] = await db.select({ name: clusters.name, driver: clusters.driver }).from(clusters).where(eq(clusters.id, t.clusterId));
    if (!c || adoptionMethod(c.driver) === "record") continue;
    const [rel] = await db
      .select({ origin: observedReleases.origin, version: observedReleases.version })
      .from(observedReleases)
      .where(and(eq(observedReleases.clusterId, t.clusterId), eq(observedReleases.managedBy, managedBy ?? expectedManagedBy(c.driver)), eq(releaseKey.namespace, t.releaseNamespace), eq(releaseKey.name, t.releaseName)));
    const release = `${t.releaseNamespace}/${t.releaseName}`;
    if (!rel) {
      if (t.status !== "failed") {
        await db.update(rolloutTargets).set({ status: "failed", note: `${c.name}'s agent no longer reports ${release}. Check helm-controller / Argo CD for it before anything else.` }).where(eq(rolloutTargets.id, t.id));
        await log(db, r.id, "agent", `${c.name} no longer reports ${release} after the adoption was delivered`, "breaking", "failed");
        newlyFailed = true;
      }
      continue;
    }
    const origin = (rel.origin ?? null) as ReleaseOrigin | null;
    if (t.status === "delivered" && t.deliveryRef?.endsWith("/guard") && origin?.pruneDisabled && !(t.note ?? "").startsWith("The prune guard is live")) {
      await db.update(rolloutTargets).set({ note: "The prune guard is live: re-deliver to propose step 2, the move." }).where(eq(rolloutTargets.id, t.id));
      await log(db, r.id, "agent", `${c.name} reports the prune guard on ${release}: ready for the move (re-deliver)`, "info", "delivered");
      continue;
    }
    if (adoptedByCharthouse({ driver: c.driver, cluster: c.name, releaseName: t.releaseName, origin }) && t.status !== "healthy") {
      await db.update(rolloutTargets).set({ status: "healthy", note: `Adopted: ${c.name}'s agent reports ${release} applied by Charthouse's ${c.driver === "flux" ? "Flux Kustomization" : "app-of-apps"}` }).where(eq(rolloutTargets.id, t.id));
      await log(db, r.id, "agent", `${c.name} reports ${release} applied by Charthouse: adopted`, "safe", "healthy");
      await saveAdoptedValues(db, r, t, c);
      if (c.driver === "flux") await saveFluxSettings(db, r, t, c, rel.version);
      if (c.driver === "argocd") await saveArgoSettings(db, r, t, c);
      await recordImageAutomation(db, r, t, c, origin);
      await recordAdoptedBaseline(db, r, t);
    }
  }
  return newlyFailed;
}

/** The adopted object's inline values as the cluster's values layer, when the chart has none for it (and they don't look like credentials). */
async function saveAdoptedValues(db: Db, r: typeof rollouts.$inferSelect, t: Target, c: { name: string; driver: Cluster["driver"] }) {
  const file = (t.files ?? []).find((f) => f.path.endsWith("/helmrelease.yaml") || f.path.endsWith(".application.yaml"));
  if (!file?.content) return;
  const values = inlineValues(c.driver === "flux" ? "flux" : "argocd", file.content);
  if (!values) return;
  if (await clusterLayer(db, r.chartId, t.clusterId)) return;
  const secrets = findSecretLikeValues(values);
  if (secrets.length) {
    await log(db, r.id, "charthouse", `Not saved as a values layer: ${secrets.join(", ")} look like credentials. Move them to the chart's Secrets tab before the first upgrade.`, "breaking", "healthy");
    return;
  }
  await db.insert(valuesLayers).values({ chartId: r.chartId, scopeKind: "cluster", scopeValue: t.clusterId, valuesYaml: stringify(values, { lineWidth: 0 }), updatedBy: `adoption ${r.ref}` }).onConflictDoNothing();
  await log(db, r.id, "charthouse", `Saved the adopted values as the values layer for ${c.name}, so the first upgrade renders the same values`, "info", "healthy");
}

/**
 * The adopted HelmRelease's chart form and Flux settings, stored with the release (core/flux-release): every later
 * render keeps the form (chartRef stays chartRef, with its OCIRepository) and carries its spec fields.
 */
async function saveFluxSettings(db: Db, r: typeof rollouts.$inferSelect, t: Target, c: { name: string }, version: string) {
  const [chart] = await db.select({ name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  if (!chart) return;
  const p = adoptedPaths({ prefix: "", cluster: c.name, chart: chart.name });
  const at = (path: string) => (t.files ?? []).find((f) => f.path === path || f.path.endsWith(`/${path}`))?.content || null;
  const hr = at(p.helmRelease);
  if (!hr) return;
  const settings = adoptedFluxSettings(hr, at(p.ociRepository), version);
  if (!settings) {
    await log(db, r.id, "charthouse", `Couldn't read the adopted HelmRelease's chart form for ${c.name}: the first upgrade would use Charthouse's default form. Don't upgrade it before this is sorted out.`, "breaking", "healthy");
    return;
  }
  const row = { organizationId: r.organizationId, clusterId: t.clusterId, chartId: r.chartId, releaseNamespace: t.releaseNamespace, releaseName: t.releaseName, ...settings, source: `adoption ${r.ref}` };
  await db
    .insert(fluxReleaseSettings)
    .values(row)
    .onConflictDoUpdate({ target: [fluxReleaseSettings.clusterId, fluxReleaseSettings.releaseNamespace, fluxReleaseSettings.releaseName], set: { ...settings, chartId: r.chartId, source: row.source, updatedAt: new Date() } });
  const kept = Object.keys(settings.carriedSpec);
  await log(db, r.id, "charthouse", `Kept ${c.name}'s ${settings.chartForm === "chartRef" ? `spec.chartRef form (OCIRepository ${settings.ociRepository!.namespace}/${settings.ociRepository!.name})` : "spec.chart form"}${kept.length ? ` and spec.${kept.join(", spec.")}` : ""} for its upgrades`, "info", "healthy");
}

/**
 * The adopted Application's own settings, stored with the release (core/argocd): every later upgrade renders the
 * same Application (name, namespace, project, destination, syncPolicy, other spec fields) with Charthouse's sources.
 */
async function saveArgoSettings(db: Db, r: typeof rollouts.$inferSelect, t: Target, c: { name: string }) {
  const file = (t.files ?? []).find((f) => f.path.endsWith(".application.yaml"));
  const settings = file?.content ? adoptedArgoSettings(file.content) : null;
  if (!settings) {
    await log(db, r.id, "charthouse", `Couldn't read the adopted Application for ${c.name}: the first upgrade would use the cluster's Argo CD settings instead of the Application's own. Don't upgrade it before this is sorted out.`, "breaking", "healthy");
    return;
  }
  const row = { organizationId: r.organizationId, clusterId: t.clusterId, chartId: r.chartId, releaseNamespace: t.releaseNamespace, releaseName: t.releaseName, ...settings, source: `adoption ${r.ref}` };
  await db
    .insert(argocdReleaseSettings)
    .values(row)
    .onConflictDoUpdate({ target: [argocdReleaseSettings.clusterId, argocdReleaseSettings.releaseNamespace, argocdReleaseSettings.releaseName], set: { ...settings, chartId: r.chartId, source: row.source, updatedAt: new Date() } });
  const kept = Object.keys(settings.carriedSpec);
  await log(db, r.id, "charthouse", `Kept ${c.name}'s Application ${settings.applicationNamespace}/${settings.applicationName} (project ${settings.project}, ${settings.syncPolicy?.automated ? "automated" : "manual"} sync${kept.length ? `, spec.${kept.join(", spec.")}` : ""}) for its upgrades`, "info", "healthy");
}

/** Has a person handed this release's image tags over to Charthouse (keep-current.ts)? */
async function imagesHandedOver(db: Db, orgId: OrgId, t: Pick<Target, "clusterId" | "releaseNamespace" | "releaseName">): Promise<boolean> {
  const [row] = await db
    .select({ owner: releaseImageOwnership.owner })
    .from(releaseImageOwnership)
    .where(and(eq(releaseImageOwnership.organizationId, orgId), eq(releaseImageOwnership.clusterId, t.clusterId), eq(releaseImageOwnership.releaseNamespace, t.releaseNamespace), eq(releaseImageOwnership.releaseName, t.releaseName)));
  return row?.owner === "charthouse";
}

/**
 * The plan chose to hand the images over because Flux image automation wouldn't reach the moved HelmRelease:
 * recorded with the move (after approval), as keep-current's hand-over would. Charthouse never deletes the
 * ImagePolicies; keep-current lists them for the user.
 */
async function handOverAtMove(db: Db, r: typeof rollouts.$inferSelect, t: Target, ctx: Awaited<ReturnType<typeof context>>) {
  const markers = ctx.source ? readImageMarkers(splitDocs(ctx.source.content)[ctx.source.index] ?? "") : [];
  const values = { owner: "charthouse" as const, automation: "flux" as const, markers, updatedBy: `adoption ${r.ref}` };
  await db
    .insert(releaseImageOwnership)
    .values({ organizationId: r.organizationId, clusterId: t.clusterId, releaseNamespace: t.releaseNamespace, releaseName: t.releaseName, ...values })
    .onConflictDoUpdate({ target: [releaseImageOwnership.clusterId, releaseImageOwnership.releaseNamespace, releaseImageOwnership.releaseName], set: values });
  await log(db, r.id, "charthouse", `Images handed over to Charthouse with the move (Flux image automation wouldn't cover the moved HelmRelease): the $imagepolicy markers are removed in Charthouse's files, and you can delete the ImagePolicies ${markerPolicies(markers).join(", ")} once nothing else uses them`, "info", "delivered");
}

/** A moved object without image automation: Flux $imagepolicy markers and Argo CD Image Updater annotations removed, nothing else touched. */
function withoutImageAutomation(text: string): string {
  let out = stripImageMarkers(text);
  const keys = [...out.matchAll(/^\s+(argocd-image-updater\.argoproj\.io\/[A-Za-z0-9_.\-/]+):/gm)].map((m) => m[1]!);
  for (const key of new Set(keys)) out = setAnnotation(out, key, null);
  return out;
}

/**
 * After an adoption: the image automation the moved object carries (Flux $imagepolicy markers in its values,
 * Argo CD Image Updater annotations), so Charthouse's own renders keep carrying it until a person hands the
 * images over. A release already handed over stays handed over.
 */
async function recordImageAutomation(db: Db, r: typeof rollouts.$inferSelect, t: Target, c: { name: string; driver: Cluster["driver"] }, origin: ReleaseOrigin | null) {
  const file = (t.files ?? []).find((f) => f.path.endsWith("/helmrelease.yaml") || f.path.endsWith(".application.yaml"));
  const markers = c.driver === "flux" && file?.content ? readImageMarkers(file.content) : [];
  const annotations = c.driver === "argocd" ? Object.fromEntries(Object.entries(origin?.imageUpdater ?? {}).filter(([k]) => k.startsWith(ARGO_IMAGE_UPDATER_PREFIX))) : {};
  if (!markers.length && !Object.keys(annotations).length) return;
  const key = { organizationId: r.organizationId, clusterId: t.clusterId, releaseNamespace: t.releaseNamespace, releaseName: t.releaseName };
  const automation = markers.length ? ("flux" as const) : ("argocd-image-updater" as const);
  const done = await db
    .insert(releaseImageOwnership)
    .values({ ...key, owner: "automation", automation, markers, annotations, updatedBy: `adoption ${r.ref}` })
    .onConflictDoNothing()
    .returning({ id: releaseImageOwnership.id });
  if (!done.length) {
    await db
      .update(releaseImageOwnership)
      .set({ automation, markers, annotations, updatedBy: `adoption ${r.ref}` })
      .where(and(eq(releaseImageOwnership.clusterId, t.clusterId), eq(releaseImageOwnership.releaseNamespace, t.releaseNamespace), eq(releaseImageOwnership.releaseName, t.releaseName), eq(releaseImageOwnership.owner, "automation")));
  }
  const what = markers.length ? `${markers.length} Flux image automation ${markers.length === 1 ? "marker" : "markers"} (${markerPolicies(markers).join(", ")})` : "its Argo CD Image Updater annotations";
  await log(db, r.id, "charthouse", `Images on ${c.name} stay with image automation: Charthouse's renders keep ${what}, and keep-current moves only the chart until the images are handed over`, "info", "healthy");
}

/** A direct adoption is done at delivery: close the rollout. */
async function finish(db: Db, r: typeof rollouts.$inferSelect) {
  const left = await db.select({ id: rolloutTargets.id }).from(rolloutTargets).where(and(eq(rolloutTargets.rolloutId, r.id), ne(rolloutTargets.status, "healthy")));
  if (left.length) return;
  await db.update(rollouts).set({ status: "done" }).where(eq(rollouts.id, r.id));
  await log(db, r.id, "charthouse", "Adoption done: Charthouse delivers this release from now on", "safe", "done");
}

/** Rollback rows for an adoption: nothing to revert (nothing about the release changed). */
export function adoptionRollbackRows(waves: { n: number; name: string }[], targets: { wave: number; name: string }[]) {
  return waves.map((w) => ({
    wave: w.n,
    name: w.name,
    clusters: targets.filter((t) => t.wave === w.n).map((t) => t.name),
    class: "irreversible" as const,
    reasons: targets.filter((t) => t.wave === w.n).map((t) => `${t.name}: delivery moved to Charthouse; the release itself didn't change`),
    action: "Nothing to revert: the release runs as before. To hand it back, move its file back in Git (Flux / Argo CD), or stop delivering it from Charthouse.",
    lastKnownGood: targets.filter((t) => t.wave === w.n).map((t) => ({ cluster: t.name, version: null })),
  }));
}

// ---------------------------------------------------------------------------
// Import hints

/** What the organization's agents report about these charts: versions running, source URLs, what's imported. */
export async function importHints(db: Db, orgId: OrgId, names: string[]) {
  const wanted = [...new Set(names.map((n) => n.trim()).filter(Boolean))].slice(0, 50);
  if (!wanted.length) return [];
  const rels = await db
    .select({ chart: observedReleases.chart, version: observedReleases.version, origin: observedReleases.origin })
    .from(observedReleases)
    .innerJoin(clusters, eq(clusters.id, observedReleases.clusterId))
    .where(and(inOrgFleet(orgId), inArray(observedReleases.chart, wanted)));
  const catalog = await db.select({ id: charts.id, name: charts.name }).from(charts).where(and(eq(charts.organizationId, orgId), inArray(charts.name, wanted)));
  const imported = catalog.length
    ? await db.select({ chartId: chartVersions.chartId, version: chartVersions.version }).from(chartVersions).where(and(inArray(chartVersions.chartId, catalog.map((c) => c.id)), ne(chartVersions.status, "draft")))
    : [];
  const newestFirst = (a: string, b: string) => {
    const x = parseSemVer(a);
    const y = parseSemVer(b);
    return x && y ? compareSemVer(y, x) : b.localeCompare(a);
  };
  return wanted.map((chart) => {
    const mine = rels.filter((r) => r.chart === chart);
    const urls = new Map<string, number>();
    for (const r of mine) {
      const u = (r.origin as ReleaseOrigin | null)?.chartUrl;
      if (u) urls.set(u, (urls.get(u) ?? 0) + 1);
    }
    const cat = catalog.find((c) => c.name === chart);
    return {
      chart,
      chartId: cat?.id ?? null,
      versions: [...new Set(mine.map((r) => r.version))].sort(newestFirst),
      imported: cat ? [...new Set(imported.filter((v) => v.chartId === cat.id).map((v) => v.version))].sort(newestFirst) : [],
      chartUrls: [...urls].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([u]) => u),
      releases: mine.length,
    };
  });
}

/**
 * An adopted release's drift baseline (release-drift.ts): the state it ran in when Charthouse took it over (version,
 * Helm revision, values fingerprint when the agent sends one). Nothing was rendered, so no delivered files.
 */
async function recordAdoptedBaseline(db: Db, r: typeof rollouts.$inferSelect, t: { clusterId: string; releaseNamespace: string; releaseName: string }) {
  const [rel] = await db
    .select({ version: observedReleases.version, revision: observedReleases.revision, fp: observedReleases.valuesFingerprint })
    .from(observedReleases)
    .where(and(eq(observedReleases.clusterId, t.clusterId), eq(releaseKey.namespace, t.releaseNamespace), eq(releaseKey.name, t.releaseName)));
  if (!rel) return;
  const [ver] = await db.select({ id: chartVersions.id }).from(chartVersions).where(and(eq(chartVersions.chartId, r.chartId), eq(chartVersions.version, rel.version)));
  await recordLastKnownGood(db, { clusterId: t.clusterId, release: { namespace: t.releaseNamespace, name: t.releaseName }, chartId: r.chartId, chartVersionId: ver?.id ?? r.toVersionId, version: rel.version, files: [], rolloutId: r.id, revision: rel.revision, valuesFingerprint: rel.fp });
}
