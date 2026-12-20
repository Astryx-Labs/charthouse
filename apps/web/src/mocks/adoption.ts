/** Import hints and adoption plans for MOCK_API=1, built with the real core rules from a sample infrastructure repo. */
import type { AdoptionInput, AdoptionPlan, ClusterSummary, ImportHint } from "@charthouse/contracts";
import { adoptedPaths, adoptionNotes, fluxGuardFiles, fluxMoveFiles, identicalFacts } from "@charthouse/core/adoption";
import { automationRef, imageAutomationCoverage, proposedUpdatePath, setUpdatePath } from "@charthouse/core/image-automation-path";
import { stripImageMarkers } from "@charthouse/core/keep-current";

import { clusterDetailMock } from "./cluster-detail";
import * as f from "./fixtures";

/** What the mock agents report per chart name. */
export function mockImportHints(names: string[]): ImportHint[] {
  const releases = f.clusters.flatMap((c) => clusterDetailMock(c as ClusterSummary).releases);
  return names.map((chart) => {
    const mine = releases.filter((r) => r.chart === chart);
    const cat = f.charts.find((c) => c.name === chart);
    const detail = cat ? f.chartDetails[cat.name] : undefined;
    return {
      chart,
      chartId: cat?.id ?? null,
      versions: [...new Set(mine.map((r) => r.version))],
      imported: detail ? detail.versions.filter((v) => v.status !== "draft").map((v) => v.version) : [],
      chartUrls: [...new Set(mine.map((r) => r.origin?.chartUrl).filter((u): u is string => !!u))],
      releases: mine.length,
    };
  });
}

const INFRA_FILE = (name: string, namespace: string, chart: string, version: string) => `apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: ${chart}
  namespace: flux-system
spec:
  type: oci
  url: oci://ghcr.io/acme/charts
---
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: ${name}
  namespace: ${namespace}
spec:
  interval: 30m
  chart:
    spec:
      chart: ${chart}
      version: ${version}
      sourceRef:
        kind: HelmRepository
        name: ${chart}
        namespace: flux-system
  values:
    replicaCount: 3
    image:
      tag: v7.1.10 # {"$imagepolicy": "flux-system:${chart}:tag"}
`;

/** The sample repo's image automation: one ImageUpdateAutomation per app, as in the infrastructure repo. */
const AUTOMATION_PATH = "infrastructure/image-automation.yaml";
const AUTOMATION_FILE = (chart: string) => `# --- Image Update Automation ---
apiVersion: image.toolkit.fluxcd.io/v1beta2
kind: ImageUpdateAutomation
metadata:
  name: ${chart}
  namespace: flux-system
spec:
  interval: 5m
  sourceRef:
    kind: GitRepository
    name: flux-system
  git:
    checkout:
      ref:
        branch: main
    push:
      branch: main
  update:
    path: ./infrastructure/apps
    strategy: Setters
`;

export function mockAdoptionPlan(input: AdoptionInput): AdoptionPlan {
  const c = f.clusters.find((x) => x.id === input.clusterId);
  const rel = c ? clusterDetailMock(c as ClusterSummary).releases.find((r) => r.namespace === input.namespace && r.name === input.name && r.managedBy === input.managedBy) : undefined;
  if (!c || !rel) throw new Error("Release not found");
  const chart = rel.catalog ? { id: rel.catalog.chartId, name: rel.chart } : null;
  const refusals: string[] = [];
  if (!chart) refusals.push(`${rel.chart} isn't in the catalog. Import ${rel.chart} ${rel.version} first: Charthouse adopts a release onto a catalog chart of exactly the same name, so the chart name helm-controller sees never changes.`);
  if (rel.managedBy === "helm" && c.driver === "flux") refusals.push(`${c.name} delivers through flux, but this release was installed with plain Helm. Writing a HelmRelease for an existing Helm release hands it to a new controller with values Charthouse can't see (the agent never reads them): do that by hand, then adopt it.`);
  const content = INFRA_FILE(rel.name, rel.namespace, rel.chart, rel.version);
  const source = { path: "infrastructure/apps/storefront.yaml", index: 1, content, kustomization: "resources:\n  - storefront.yaml\n  - podinfo.yaml\n" };
  const guard = refusals.length ? [] : fluxGuardFiles(source);
  const index = { before: "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - podinfo.flux.yaml\n", after: `apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - ${rel.chart}.flux.yaml\n  - podinfo.flux.yaml\n` };
  let move = refusals.length ? [] : fluxMoveFiles({ prefix: "charthouse", cluster: c.name, chart: rel.chart, releaseName: rel.name, source: { ...source, content: guard[0]!.after! }, index });
  // Flux image automation: the sample automation covers ./infrastructure/apps, not Charthouse's folder.
  let imageAutomation: AdoptionPlan["imageAutomation"] = null;
  const notes: string[] = [];
  if (!refusals.length && c.driver === "flux") {
    const to = adoptedPaths({ prefix: "charthouse", cluster: c.name, chart: rel.chart }).helmRelease;
    const repoUrl = "https://github.com/acme/infrastructure";
    const automation = { namespace: "flux-system", name: rel.chart, path: "./infrastructure/apps", source: { kind: "GitRepository", namespace: "flux-system", name: "flux-system", url: repoUrl }, checkoutBranch: "main", pushBranch: "main" };
    const policies = [`flux-system/${rel.chart}`];
    const cov = imageAutomationCoverage({ markers: 1, policies, from: source.path, to, automations: [automation], repoUrls: [repoUrl], baseBranch: "main", cluster: c.name });
    notes.push(...cov.notes);
    if (cov.status === "outside") {
      const proposal = proposedUpdatePath({ current: automation.path, to, otherMarkers: false });
      const choice = input.images ?? "update-path";
      imageAutomation = { warning: cov.warning, automation: automationRef(automation), updatePath: { available: true, file: AUTOMATION_PATH, from: automation.path, to: proposal.path, how: proposal.how, note: proposal.note }, handOver: { policies }, choice };
      const own = `${adoptedPaths({ prefix: "charthouse", cluster: c.name, chart: rel.chart }).clusterDir}/`;
      const before = AUTOMATION_FILE(rel.chart);
      move =
        choice === "update-path"
          ? [...move, { path: AUTOMATION_PATH, before, after: setUpdatePath(before, 0, proposal.path)!, note: `Flux image automation ${automationRef(automation)}: update.path ${automation.path} → ${proposal.path}, so it keeps advancing the moved HelmRelease's image tags. ${proposal.note}` }]
          : move.map((m) => (m.after !== null && m.path.startsWith(own) ? { ...m, after: stripImageMarkers(m.after), note: `${m.note}; image automation markers removed (images handed over to Charthouse)` } : m));
    }
  }
  return {
    release: { clusterId: c.id, cluster: c.name, driver: c.driver, namespace: rel.namespace, name: rel.name, managedBy: rel.managedBy, chart: rel.chart, version: rel.version },
    chart,
    version: chart ? { id: "00000000-0000-4000-8000-000000000b02", version: rel.version } : null,
    method: c.driver === "flux" || c.driver === "argocd" ? "pull-request" : "record",
    steps: 2,
    refusals,
    identical: identicalFacts({ managedBy: rel.managedBy, name: rel.name, namespace: rel.namespace, chart: rel.chart, version: rel.version }),
    notes: [...adoptionNotes({ driver: c.driver, steps: 2, chart: rel.chart }), "Kept while adopted, but not carried by Charthouse's own HelmRelease, so its first upgrade drops them: spec.interval. None of them changes the chart, the release name or the values.", ...notes],
    repo: { name: "infrastructure", baseBranch: "main" },
    source: refusals.length ? null : { path: source.path, kind: "HelmRelease", name: rel.name },
    files: guard,
    moveFiles: move,
    approvalsRequired: 2,
    blockedBy: [],
    imageAutomation,
  };
}
