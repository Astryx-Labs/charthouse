import "server-only";

import type { Contract } from "@charthouse/contracts";
import { ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";

import { blastRadius as blastRadiusOf } from "@charthouse/core/blast-radius";

import { clusterDetailMock, releaseTreeMock, BILLING_API_IMAGES } from "./cluster-detail";
import * as f from "./fixtures";
import { notifyChannels, notifyDeliveries, notifyEvents, smtpStatus } from "./notifications";
import { mockOverview } from "./overview";
import { exceptionsMock } from "./exceptions";
import { driftMock } from "./drift";
import { sampleCves, sampleImages, securityMock } from "./security";
import { signaturesMock } from "./signatures";
import { mockPromotionBoard, mockPromotionCheck, mockTopology } from "./topology";
import { mockAdoptionPlan, mockImportHints } from "./adoption";
import { mockSetup } from "./setup";
import { mockAccessCheck, mockViewerAccess } from "./access";
import { mockKeepCurrent, mockKeepCurrentChart, mockKeepState } from "./keep-current";
import { mockCharts, mockCrds, mockIssues, mockRollouts, mockViews, or } from "./lists";
import { AUDIT, CLUSTERS } from "@charthouse/core/list-pages";
import { haystack, runListFilter } from "@charthouse/core/list-filter";
import { rollbackPlanMock, rolloutDetailMock, varaPlanMock } from "./rollouts";
import { mockRenderDraft, VARA_WEB_DRAFT_ID, varaWebChanges, varaWebDetail, varaWebDraft, varaWebLint } from "./drafts";

const MOCK_GITHUB_APP = { appId: null, appIdFrom: null, slug: null, htmlUrl: null, installUrl: null, key: { state: "missing" as const, path: "/var/run/secrets/charthouse/github-app/private-key.pem", message: "Not available with MOCK_API=1" }, configured: false };

const notFound = (what: string) => new ORPCError("NOT_FOUND", { status: 404, message: `${what} not found` });
/** Writes and authoring need the real API; mock mode is for browsing. */
const needsApi = async (): Promise<never> => {
  throw new ORPCError("FORBIDDEN", { status: 403, message: "Authoring needs the API (not available with MOCK_API=1)" });
};

/** The sample rollout's storage-version migration (cert-manager drops v1alpha2 of a CRD clusters still store). */
const MOCK_MIGRATION = { crd: "certificaterequests.cert-manager.io", from: ["v1", "v1alpha2"], to: "v1", group: "cert-manager.io", resource: "certificaterequests", scope: "Namespaced" as const, objects: 3000 };

/**
 * The contract served from fixtures. `MOCK_API=1` swaps it in for the real
 * client (src/lib/rpc.ts) so the web app runs with no API and no database.
 * Writes are accepted and return canned results; nothing is stored.
 */
export function mockClient(): ContractRouterClient<Contract> {
  const setupState = mockSetup(MOCK_GITHUB_APP, f.charts.length);
  const { adopt, signing: mockSigning, ...setupMock } = setupState;
  return {
    signatures: signaturesMock(),
    charts: {
      list: async (input) => (input?.includeArchived ? f.charts : f.charts.filter((c) => !c.archived)),
      browse: async (input) => {
        // Sample running versions: the first chart runs behind on one release; billing-api's 0.99.58 is app-current via image automation.
        const rows = f.charts.map((c, i) => {
          const running = [
            ...(c.latestVersion && i < 3 ? [{ version: c.latestVersion, releases: 2, behind: false, appCurrent: 0 }] : []),
            ...(i === 0 && c.latestVersion ? [{ version: "0.1.0", releases: 1, behind: true, appCurrent: 0 }] : []),
            ...(c.name === "billing-api" ? [{ version: "0.99.58", releases: 1, behind: false, appCurrent: 1 }] : []),
          ];
          const behindReleases = running.filter((v) => v.behind).reduce((n, v) => n + v.releases, 0);
          const appCurrentReleases = running.reduce((n, v) => n + v.appCurrent, 0);
          return { ...c, deployed: running.reduce((n, v) => n + v.releases, 0), releases: running.reduce((n, v) => n + v.releases, 0), behindReleases, appCurrentReleases, running, behind: behindReleases > 0 };
        });
        const r = mockCharts(rows, input?.filter);
        return { rows: r.rows, matching: r.matching, total: r.total, facets: r.facets, groups: null };
      },
      get: async ({ id }) => {
        if (id === varaWebDetail.id) return varaWebDetail;
        const summary = f.charts.find((c) => c.id === id);
        const detail = summary && f.chartDetails[summary.name];
        if (!detail) throw notFound("Chart");
        return detail;
      },
      version: async ({ chartVersionId }) => {
        const detail = Object.values(f.chartDetails).find((d) => d.versions.some((v) => v.id === chartVersionId));
        const i = detail?.versions.findIndex((v) => v.id === chartVersionId) ?? -1;
        const v = detail?.versions[i];
        if (!detail || !v) throw notFound("Chart version");
        const prev = detail.versions[i + 1] ?? null;
        const crds = (i === 0 && detail.name === f.lastImport.name ? f.lastImport.crds : []).map((c, n) => ({
          name: c.name,
          kind: c.name.split(".")[0]!,
          revisionId: `00000000-0000-4000-8000-${(0xa00 + n).toString(16).padStart(12, "0")}`,
          subchart: c.subchart,
          templated: c.templated,
          status: "changed" as const,
          severity: c.severity,
          changes: [{ severity: c.severity, path: "v1", message: c.severity === "safe" ? "field added" : "see the CRD page for details" }],
        }));
        const count = (s: string) => crds.filter((c) => c.severity === s).length;
        return {
          id: v.id,
          version: v.version,
          appVersion: v.appVersion,
          status: v.status,
          digest: null,
          provenance: detail.source?.kind === "git" ? { kind: "git" as const, repo: "https://github.com/acme/charts", ref: "main", path: `charts/${detail.name}`, commit: "4f1c2a9e0b7d3c5a8e6f1b2d4c6a8e0f1b3d5c7a" } : null,
          createdAt: v.createdAt,
          chart: { id: detail.id, name: detail.name, source: detail.source },
          comparedTo: prev ? { id: prev.id, version: prev.version } : null,
          versions: detail.versions.map((x) => ({ id: x.id, version: x.version })),
          crds,
          removed: [],
          summary: { added: 0, changed: crds.length, unchanged: 0, removed: 0, breaking: count("breaking"), warning: count("warning"), worst: crds.length ? (count("breaking") ? "breaking" : count("warning") ? "warning" : "safe") : null },
        };
      },
      upgradePath: async ({ chartId, fromVersion, toVersionId }) => {
        const to = Object.values(f.chartDetails).find((d) => d.id === chartId)?.versions.find((v) => v.id === toVersionId);
        if (!to) throw notFound("Chart version");
        return {
          ok: true,
          steps: [{ kind: "upgrade" as const, from: fromVersion, to: to.version, severity: "safe" as const, reason: `${to.version} still serves every stored version (mock)` }],
          hops: 1,
          breakingHops: 0,
          migrations: 0,
          blocking: null,
          summary: `${fromVersion} → ${to.version}`,
          assumed: true,
        };
      },
      file: async ({ path }) => ({ path, role: "template", content: `# ${path}\n# (mock content)\n` }),
      create: needsApi,
      newDraft: needsApi,
      // vara-web has a draft: saves are accepted and forgotten, checks and renders are canned.
      draft: async ({ draftId }) => {
        if (draftId !== VARA_WEB_DRAFT_ID) throw notFound("Draft");
        return varaWebDraft;
      },
      saveFile: async () => ({ ok: true as const }),
      deleteFile: async () => ({ ok: true as const }),
      lint: async () => varaWebLint,
      changes: async () => varaWebChanges,
      renderDraft: async (input) => mockRenderDraft(input),
      publish: needsApi,
      discard: needsApi,
      archive: async () => ({ changed: true, runningReleases: 0 }),
      delete: async () => ({ ok: true as const }),
      importArchive: async () => f.lastImport,
      importFromRepo: async () => f.lastImport,
      importFromGit: async ({ repoUrl, ref, path }) => {
        if (!/^https:\/\//.test(repoUrl)) throw new ORPCError("INVALID_CHART", { status: 422, message: "An https URL of a repository: https://github.com/<owner>/<repo> (SSH URLs and credentials in the URL aren't supported)", data: { problems: [{ field: "repoUrl", message: "https only" }] } });
        const repo = repoUrl.replace(/^https:\/\//, "").replace(/\.git$/, "").replace(/\/$/, "");
        return { ...f.lastImport, commit: "4f1c2a9e0b7d3c5a8e6f1b2d4c6a8e0f1b3d5c7a", source: `${repo}${path ? `/${path.replace(/^\.?\/+|\/+$/g, "")}` : ""}@${ref}` };
      },
      ociVersions: async ({ ref }) => {
        const repo = ref.replace(/^oci:\/\//, "").replace(/:[^/]*$/, "");
        const versions = ["0.21.0", "0.21.0-rc.1", "0.20.4", "0.20.3"].map((version) => ({ version, tag: version, prerelease: version.includes("-") }));
        return { ref: `oci://${repo}`, chart: repo.split("/").at(-1) ?? repo, registry: null, versions, total: versions.length, truncated: false };
      },
      importFromOci: async ({ ref, version }) => {
        const repo = ref.replace(/^oci:\/\//, "").replace(/:[^/]*$/, "");
        const tag = (version || f.lastImport.version).replaceAll("+", "_");
        return { ...f.lastImport, ref: `oci://${repo}:${tag}`, digest: `sha256:${"ab".repeat(32)}` };
      },
    },
    crds: {
      list: async () => f.crds,
      browse: async (input) => {
        const r = mockCrds(f.crds.map((c, i) => ({ ...c, clusters: c.charts.length ? 2 : 0, drifted: i === 0 ? 1 : 0, storedVersions: c.storageVersion ? [c.storageVersion] : [] })), input?.filter);
        return { rows: r.rows, matching: r.matching, total: r.total, facets: r.facets, groups: r.groups };
      },
      get: async ({ name }) => {
        const detail = f.crdDetail(name);
        if (!detail) throw notFound("CRD");
        return detail;
      },
      diff: async ({ toRevisionId, fromRevisionId }) => {
        const key = fromRevisionId
          ? `${fromRevisionId}..${toRevisionId}`
          : Object.keys(f.crdDiffs).find((k) => k.endsWith(`..${toRevisionId}`));
        const diff = key && f.crdDiffs[key];
        if (!diff) throw notFound("CRD revision");
        return diff;
      },
      clusters: async ({ name }) =>
        f.clusters.flatMap((c) =>
          clusterDetailMock(c)
            .crds.filter((x) => x.name === name)
            .map((x) => ({
              clusterId: c.id,
              cluster: c.name,
              environment: c.environment,
              driver: c.driver,
              drift: x.drift,
              storageVersion: x.storageVersion,
              storedVersions: x.storedVersions,
              objects: x.objects,
              ownedBy: x.ownedBy ? { ...x.ownedBy, managedBy: clusterDetailMock(c).releases.find((r) => r.name === x.ownedBy!.release)?.managedBy ?? "flux" } : null,
              observedAt: c.lastSeenAt ?? new Date().toISOString(),
            })),
        ),
    },
    clusters: {
      list: async () => f.clusters,
      get: async ({ id }) => {
        const c = f.clusters.find((x) => x.id === id);
        if (!c) throw notFound("Cluster");
        return clusterDetailMock(c);
      },
      create: async () => {
        throw new ORPCError("FORBIDDEN", { status: 403, message: "Registering clusters needs the API (not available with MOCK_API=1)" });
      },
      rotateToken: async () => {
        throw new ORPCError("FORBIDDEN", { status: 403, message: "Not available with MOCK_API=1" });
      },
      update: async ({ id }) => {
        const c = f.clusters.find((x) => x.id === id);
        if (!c) throw notFound("Cluster");
        return c;
      },
      deregister: async () => ({ ok: true as const }),
    },
    values: {
      list: async () => [],
      save: needsApi,
      delete: needsApi,
      effective: needsApi,
    },
    registries: {
      list: async () => [],
      create: needsApi,
      delete: needsApi,
      publish: needsApi,
      publications: async () => [],
      check: needsApi,
      tags: needsApi,
      resolve: needsApi,
    },
    images: {
      list: async () => [],
      create: needsApi,
      update: needsApi,
      delete: needsApi,
      check: needsApi,
      events: async () => [],
      rotateWebhookToken: needsApi,
    },
    gitops: {
      list: async () => [
        {
          id: "00000000-0000-4000-8000-000000000701",
          name: "infrastructure",
          provider: "github" as const,
          url: "https://github.com/acme/infrastructure",
          apiUrl: null,
          baseBranch: "main",
          pathPrefix: "charthouse",
          auth: "app" as const,
          credentialsRef: null,
          clusters: 1,
          createdAt: "2026-11-01T00:00:00.000Z",
        },
      ],
      config: async () => ({ githubApp: false, localRepos: false }),
      create: needsApi,
      delete: needsApi,
      check: needsApi,
      assign: needsApi,
      githubAppManifest: needsApi,
      githubAppConvert: needsApi,
    },
    rollouts: {
      browse: async (input) => {
        const list = [
          { id: "00000000-0000-4000-8000-000000000a02", ref: "R-0002", kind: "remove" as const, chart: "podinfo", toVersion: "6.7.0", slice: "dev", status: "done" as const, severity: "warning" as const, crdsLeft: 0, targets: 1, healthy: 1, failed: 0, currentWave: 1, waves: 1, createdByName: "Mock User", createdAt: "2026-12-02T10:00:00.000Z", environments: ["dev"] },
          { id: "00000000-0000-4000-8000-000000000a01", ref: "R-0001", kind: "upgrade" as const, chart: "cert-manager", toVersion: "v1.21.3", slice: "prod", status: "running" as const, severity: "safe" as const, crdsLeft: null, targets: 4, healthy: 2, failed: 0, currentWave: 1, waves: 2, createdByName: "Mock User", createdAt: "2026-12-01T10:00:00.000Z", environments: ["prod", "staging"] },
        ];
        const r = mockRollouts(list, input?.filter);
        return { rows: r.rows, matching: r.matching, total: r.total, facets: r.facets, groups: null };
      },
      list: async () => [
        { id: "00000000-0000-4000-8000-000000000a05", ref: "R-0005", kind: "upgrade" as const, chart: "billing-api", toVersion: "0.99.61", slice: "1 picked cluster", status: "approved" as const, severity: "safe" as const, crdsLeft: null, targets: 1, healthy: 0, failed: 0, currentWave: 0, waves: 1, createdByName: "Mock User", createdAt: "2026-12-04T12:00:00.000Z" },
        { id: "00000000-0000-4000-8000-000000000a04", ref: "R-0004", kind: "rollback" as const, chart: "podinfo", toVersion: "6.16.0", slice: "1 picked cluster", status: "planned" as const, severity: "warning" as const, crdsLeft: null, targets: 1, healthy: 0, failed: 0, currentWave: 0, waves: 1, createdByName: "Mock User", createdAt: "2026-12-04T09:00:00.000Z" },
        { id: "00000000-0000-4000-8000-000000000a03", ref: "R-0003", kind: "upgrade" as const, chart: "podinfo", toVersion: "6.17.0", slice: "1 picked cluster", status: "done" as const, severity: "safe" as const, crdsLeft: null, targets: 1, healthy: 1, failed: 0, currentWave: 1, waves: 1, createdByName: "Mock User", createdAt: "2026-12-02T09:00:00.000Z" },
        { id: "00000000-0000-4000-8000-000000000a02", ref: "R-0002", kind: "remove" as const, chart: "podinfo", toVersion: "6.7.0", slice: "dev", status: "done" as const, severity: "warning" as const, crdsLeft: 0, targets: 1, healthy: 1, failed: 0, currentWave: 1, waves: 1, createdByName: "Mock User", createdAt: "2026-12-02T10:00:00.000Z" },
        { id: "00000000-0000-4000-8000-000000000a01", ref: "R-0001", kind: "upgrade" as const, chart: "cert-manager", toVersion: "v1.21.3", slice: "prod", status: "running" as const, severity: "safe" as const, crdsLeft: null, targets: 4, healthy: 2, failed: 0, currentWave: 1, waves: 2, createdByName: "Mock User", createdAt: "2026-12-01T10:00:00.000Z" },
      ],
      get: async ({ ref }) => {
        const r = rolloutDetailMock(ref);
        if (!r) throw notFound(`Rollout ${ref}`);
        return r;
      },
      // billing-api is the repo's on prod-use1-a: the planner holds it (adopt first). Other plans need the API.
      plan: async (input) => (input.chartId === "00000000-0000-4000-8000-000000000207" ? varaPlanMock(input.slice.clusterIds) : needsApi()),
      create: needsApi,
      planRemove: needsApi,
      createRemove: needsApi,
      acknowledge: needsApi,
      approve: needsApi,
      skipHeld: needsApi,
      advance: needsApi,
      redeliver: needsApi,
      pause: needsApi,
      abort: needsApi,
      preflight: async () => ({ clusters: [] }),
      revertWave: needsApi,
      planRollback: async ({ ref }) => {
        const p = rollbackPlanMock(ref);
        if (!p) throw new ORPCError("CONFLICT", { status: 409, message: `Only a done rollout can be rolled back (${ref} isn't done in the mock data)` });
        return p;
      },
      // Accepted (nothing is stored): opens the sample rollback rollout.
      createRollback: async () => ({ ref: "R-0004" }),
    },
    lifecycle: {
      environments: async () => ({ stages: [], unstaged: [] }),
      saveEnvironment: needsApi,
      moveEnvironment: needsApi,
      deleteEnvironment: needsApi,
      freezes: async () => [],
      createFreeze: needsApi,
      deleteFreeze: needsApi,
      chartPolicy: async ({ chartId }) => {
        const c = f.charts.find((x) => x.id === chartId);
        if (!c) throw notFound("Chart");
        return { chart: { id: c.id, name: c.name }, policy: { allowed: [], blocked: [], maxMinorSkew: null, skewEnvironments: [], eol: [] }, configured: false, updatedBy: null, updatedAt: null, newestApproved: c.latestVersion, versions: [], violations: [] };
      },
      saveChartPolicy: needsApi,
      violations: async () => [],
      attention: async () => ({ freezes: [], violations: [] }),
      evidence: needsApi,
      check: needsApi,
    },
    metrics: {
      overview: async () => f.overviewMetrics,
    },
    fleet: {
      overview: async (input) => ({
        totals: { clusters: f.fleet.totals.clusters, environments: f.fleet.totals.environments, crdsAhead: f.fleet.totals.crdsAhead, crdsBehind: f.fleet.totals.crdsBehind, crdsModified: 0, notSeen: f.fleet.totals.notSeen },
        charts: [f.fleet.chart],
        chart: input?.chart ?? null,
        latest: input?.chart ? f.fleet.latest : null,
        spread: input?.chart ? f.fleet.spread.map((s) => ({ version: s.version, clusters: s.clusters, severity: s.severity, inCatalog: true })) : [],
        clusters: f.clusters.map((c) => ({ ...c, chartVersion: input?.chart ? "0.16.2" : null })),
      }),
      table: async (input) => {
        const all = f.clusters.map((c) => ({ ...c, health: "healthy" as const, chartVersion: input?.filter?.chart ? "0.16.2" : null }));
        const listed = runListFilter(
          all,
          CLUSTERS,
          {
            text: (r) => haystack(r.name, r.environment, r.region, r.driver, Object.entries(r.labels).map(([k, v]) => `${k}=${v}`)),
            facets: { env: (r) => r.environment, health: (r) => r.health, driver: (r) => r.driver, region: (r) => r.region, label: (r) => Object.entries(r.labels).map(([k, v]) => `${k}=${v}`), agent: (r) => r.agentVersion, kube: (r) => r.kubeVersion, drift: (r) => r.drift.behind + r.drift.ahead + r.drift.modified > 0, silent: (r) => !r.lastSeenAt },
          },
          { ...or(input?.listFilter), sort: undefined },
        );
        const rows = listed.rows;
        return {
          counts: listed.facets,
          rows,
          total: rows.length,
          clusters: all.length,
          page: 1,
          pageSize: input?.pageSize ?? 50,
          ids: input?.includeIds ? rows.map((r) => r.id) : null,
          facets: {
            environments: [...new Set(rows.map((r) => r.environment).filter((e): e is string => !!e))].sort(),
            regions: [...new Set(rows.map((r) => r.region).filter((e): e is string => !!e))].sort(),
            labels: [...new Set(rows.flatMap((r) => Object.entries(r.labels).map(([k, v]) => `${k}=${v}`)))].sort(),
            charts: [f.fleet.chart],
          },
        };
      },
      addLabel: needsApi,
    },
    audit: {
      list: async (input) => {
        const events = f.auditEvents;
        const r = runListFilter(
          events,
          AUDIT,
          {
            text: (e) => haystack(e.summary, e.actor.label, e.resourceLabel, e.resourceId),
            facets: { actor: (e) => e.actor.label, action: (e) => e.action, resource: (e) => e.resourceType, via: (e) => e.actor.kind, outcome: (e) => (/\.(failed|rejected)$/.test(e.action) ? "failure" : "success") },
            ranges: { at: (e) => e.occurredAt },
          },
          or(input?.filter),
        );
        return { events: r.rows, nextCursor: null, facets: { actions: [...new Set(events.map((e) => e.action))].sort(), resourceTypes: [...new Set(events.map((e) => e.resourceType))].sort() }, counts: r.facets };
      },
      export: needsApi,
    },
    tokens: { list: async () => [], create: needsApi, revoke: needsApi },
    access: {
      me: async () => mockViewerAccess(),
      subjects: async () => ({ people: [], tokens: [] }),
      check: async (input) => mockAccessCheck(input.action),
      teams: async () => [],
      createTeam: needsApi,
      deleteTeam: needsApi,
      addTeamMember: needsApi,
      removeTeamMember: needsApi,
      bindings: async () => [],
      createBinding: needsApi,
      deleteBinding: needsApi,
      ssoMappings: async () => ({ configured: false, claim: "groups", mappings: [] }),
      createSsoMapping: needsApi,
      deleteSsoMapping: needsApi,
    },
    backup: { get: async () => null, save: needsApi, delete: needsApi, run: needsApi },
    secrets: {
      ageKeys: async () => [],
      addAgeKey: needsApi,
      deleteAgeKey: needsApi,
      stores: async () => [],
      setStore: needsApi,
      deleteStore: needsApi,
      clusters: async () => [],
      setCluster: needsApi,
      chart: async () => ({ keys: [], editors: [], scopes: [] }),
      setChart: needsApi,
      target: needsApi,
      save: needsApi,
      delete: needsApi,
    },
    notifications: { events: async () => notifyEvents, channels: async () => notifyChannels, smtp: async () => smtpStatus, saveChannel: needsApi, deleteChannel: needsApi, test: needsApi, deliveries: async () => notifyDeliveries },
    automation: {
      overview: async () => ({ jobs: [], sources: f.sourceSync, rollouts: [], log: [] }),
      setJob: needsApi,
      runJob: needsApi,
      rollout: async () => ({ autoAdvance: false, autoStart: false, stoppedReason: null, stoppedAt: null, updatedBy: null }),
      setRollout: needsApi,
      chart: async () => ({ autoPublishRegistryIds: [], updatedBy: null }),
      setChart: needsApi,
      setSource: needsApi,
    },
    rendering: {
      manifests: async () => ({ status: "not_configured" as const, message: "Rendering needs the API and its renderer (not available with MOCK_API=1)", cluster: null, manifests: [], errors: [], cached: false }),
      dependencies: async () => ({ source: "templates" as const, dependsOn: [], usedBy: [] }),
    },
    relations: {
      blastRadius: async ({ chartId, toVersionId }) => {
        const summary = f.charts.find((c) => c.id === chartId);
        const detail = summary && f.chartDetails[summary.name];
        if (!detail) throw notFound("Chart");
        const versions = detail.versions.filter((v) => v.status !== "draft").map((v) => ({ id: v.id, version: v.version }));
        const target = toVersionId ? versions.find((v) => v.id === toVersionId) : versions[0];
        if (!target) throw notFound("Chart version");
        // Each fixture cluster runs one of the chart's versions; older versions change the chart's CRDs safely.
        const releases = f.clusters.map((c, i) => ({
          clusterId: c.id,
          cluster: c.name,
          environment: c.environment,
          driver: c.driver,
          managedBy: c.driver === "argocd" ? ("argocd" as const) : c.driver === "flux" ? ("flux" as const) : ("helm" as const),
          namespace: detail.name,
          name: detail.name,
          // billing-api: prod runs chart 0.99.58 with the images of 0.99.61 (Flux image automation).
          version: detail.name === "billing-api" ? (i === 0 ? "0.99.58" : versions[0]!.version) : versions[Math.min(i, versions.length - 1)]!.version,
          health: c.lastSeenAt ? ("healthy" as const) : ("unknown" as const),
        }));
        const crdNames = f.crds.filter((c) => c.charts.includes(detail.name)).map((c) => c.name);
        const paths = versions
          .filter((v) => v.version !== target.version)
          .map((v) => ({ from: v.version, inCatalog: true, removed: [], crds: crdNames.slice(0, 2).map((name) => ({ name, kind: name.split(".")[0]!, status: "changed" as const, severity: "safe" as const, changes: [{ severity: "safe" as const, path: "spec", message: "new optional field" }] })) }));
        const b = blastRadiusOf({ target: target.version, releases, paths, targetCrds: crdNames, objects: [] });
        return {
          chart: { id: chartId, name: detail.name },
          versions,
          target,
          totals: b.totals,
          versionsNow: b.versions.map((v) => ({ ...v, chartVersionId: versions.find((x) => x.version === v.version)?.id ?? null })),
          latest: versions[0] ?? null,
          environments: b.environments.map((e) => ({
            ...e,
            clusters: e.clusters.map((r) => ({
              ...r,
              // billing-api on prod-use1-a: the repo's own HelmRelease, app-current via image automation.
              currency: detail.name === "billing-api" && r.version !== versions[0]!.version ? { state: "app-current" as const, images: BILLING_API_IMAGES.version, basis: "files" as const, changedFiles: [] } : null,
              deliveredBy: detail.name === "billing-api" && r.clusterId === f.clusters[0]!.id ? ("gitops" as const) : ("charthouse" as const),
              runningImages:
                detail.name !== "billing-api"
                  ? null
                  : r.version !== versions[0]!.version
                    ? BILLING_API_IMAGES
                    : { ...BILLING_API_IMAGES, differsFromChartDefaults: false, matchesLatestDefaults: null },
            })),
          })),
          crds: b.crds,
          unchangedCrds: b.unchangedCrds,
          cantRollBack: b.cantRollBack,
        };
      },
      releaseTree: async ({ clusterId, namespace, name }) => {
        const c = f.clusters.find((x) => x.id === clusterId);
        const r = c && clusterDetailMock(c).releases.find((x) => x.namespace === namespace && x.name === name);
        if (!c || !r) throw notFound("Release");
        return releaseTreeMock(c, r);
      },
    },
    commands: {
      signing: async () => mockSigning(),
      settings: async ({ clusterId }) => ({
        clusterId,
        eligible: true,
        directApply: { on: false, by: null, at: null },
        applyCrds: { on: false, by: null, at: null },
        migrateStorage: { on: false, by: null, at: null },
        agent: null,
        warnings: [],
        signing: { enabled: false, publicKey: null, keyId: null },
      }),
      setOptIn: needsApi,
      list: async () => [],
      audit: async () => [],
      // A one-person organization, mode off: the owner may turn it on (writes need the API).
      singleOperator: async () => ({ enabled: false, by: null, at: null, offReason: null, members: 1, canEnable: true, problem: null }),
      setSingleOperator: needsApi,
    },
    search: {
      query: async ({ query, limit = 5 }) => {
        const hit = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());
        return {
          charts: f.charts
            .filter((c) => hit(c.name))
            .slice(0, limit)
            .map((c) => ({ id: c.id, name: c.name, description: c.description, latestVersion: c.latestVersion, source: c.source?.name ?? null, archived: false })),
          rollouts: [],
          crds: f.crds
            .filter((c) => hit(c.name) || hit(c.kind))
            .slice(0, limit)
            .map((c) => ({ name: c.name, kind: c.kind, group: c.group })),
          clusters: f.clusters
            .filter((c) => hit(c.name))
            .slice(0, limit)
            .map((c) => ({ id: c.id, name: c.name, environment: c.environment, region: c.region, driver: c.driver })),
          cves: sampleCves.filter((c) => c.id.toLowerCase().startsWith(query.trim().toLowerCase())).slice(0, limit),
          images: sampleImages
            .filter((i) => [i.repository ?? "", ...(i.repository ?? "").split("/"), i.tag ?? "", i.digest ?? "", (i.digest ?? "").replace(/^sha256:/, "")].some((s) => s.toLowerCase().startsWith(query.trim().toLowerCase())))
            .slice(0, limit)
            .map((i) => ({ key: i.key, display: i.display, digest: i.digest, releases: i.uses.length })),
          releases: f.clusters
            .flatMap((c) => clusterDetailMock(c).releases.map((r) => ({ clusterId: c.id, cluster: c.name, managedBy: r.managedBy, namespace: r.namespace, name: r.name, chart: r.chart, version: r.version, inCatalog: !!r.catalog })))
            .filter((r) => hit(r.name) || hit(r.chart))
            .slice(0, limit),
          issues: query.trim().length >= 3 ? f.issues.filter((i) => hit(i.title)).slice(0, limit).map((i) => ({ key: i.key, title: i.title, kind: i.kind, severity: i.severity })) : [],
        };
      },
    },
    overview: { posture: async (input) => mockOverview(input) },
    imports: { hints: async ({ charts }) => mockImportHints(charts) },
    adoption: {
      plan: async (input) => {
        try {
          return mockAdoptionPlan(input);
        } catch {
          throw notFound("Release");
        }
      },
      create: async (input) => adopt(input) ?? needsApi(),
    },
    keepCurrent: {
      list: async () => mockKeepCurrent(),
      chart: async ({ chartId }) => mockKeepCurrentChart(chartId),
      release: async (input) => {
        const s = mockKeepState(input);
        if (!s) throw notFound("Release");
        return s;
      },
      // Accepted and answered as the API would for the sample fleet; nothing is stored.
      save: async ({ chartId, environment, mode }) => {
        const row = mockKeepCurrentChart(chartId).find((r) => r.environment === environment);
        return mode === "off" || !row ? { behind: 0, target: null, clusters: [] } : { behind: row.behind, target: row.target, clusters: [] };
      },
      planNow: async ({ environment }) => ({ ref: null, version: null, decision: null, message: `Nothing to plan in ${environment} with MOCK_API=1 (no API)`, skipped: [] }),
      handOverImages: async (input) => ({ ok: true as const, policies: mockKeepState(input)?.automation?.policies ?? [] }),
    },
    topology: { map: async (input) => mockTopology(input) },
    system: { version: async () => ({ version: "0.4.1", dev: false }) },
    promotions: {
      board: async () => mockPromotionBoard(),
      check: async (input) => {
        const c = mockPromotionCheck(input);
        if (!c) throw notFound("Chart version");
        return c;
      },
    },
    views: {
      list: async (input) => mockViews(input.page),
      create: needsApi,
      update: needsApi,
      delete: needsApi,
      setDefault: needsApi,
    },
    issues: {
      list: async (input) => ({
        ...(() => {
          const r = mockIssues(f.issues, input?.filter);
          return { issues: r.rows, matching: r.matching, facets: r.facets, groups: null };
        })(),
        totals: { active: f.issues.length, open: f.issues.length, acknowledged: 0, snoozed: 0, mine: 0, all: f.issues.length },
        environments: [...new Set(f.issues.flatMap((i) => i.environments))].sort(),
        members: [{ id: "mock-user", name: "Mock User" }],
      }),
      counts: async () => ({ critical: 0, high: 1, medium: 0, low: 1, total: 2, byKind: { crd_drift: 1, vulnerability: 1 } }),
      assign: needsApi,
      snooze: needsApi,
      acknowledge: needsApi,
      reopen: needsApi,
    },
    security: securityMock(),
    exceptions: exceptionsMock(),
    drift: driftMock(),
    setup: {
      ...setupMock,
      saveGithubAppId: needsApi,
      githubAppChecks: needsApi,
      bootstrapPreview: needsApi,
      bootstrapOpen: needsApi,
      bootstrapRefresh: needsApi,
      bootstrapConfirm: needsApi,
    },
  };
}
