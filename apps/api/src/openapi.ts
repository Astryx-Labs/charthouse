/**
 * The OpenAPI description of the whole contract (@charthouse/contracts),
 * served at /api/openapi.json and rendered by Scalar at /api/reference.
 *
 * Every procedure is also reachable as plain JSON over HTTP at
 * `POST /api/v1/<namespace>/<procedure>` (the OpenAPI handler in app.ts):
 * the body is the procedure's input, the response its output. Same session
 * check as /api/rpc.
 *
 * Tags and summaries are added here rather than in the contract, so the
 * contract (and the RPC wire format) stays exactly as it is. A procedure
 * without an entry below still appears, summarised from its name.
 */
import { contract } from "@charthouse/contracts";
import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";

import pkg from "../package.json" with { type: "json" };

/** Where the OpenAPI handler is mounted; the spec's server URL (relative, so it works behind any origin). */
export const OPENAPI_PREFIX = "/api/v1";

export const TAGS: Record<string, string> = {
  charts: "Chart catalog: imports, authored charts and their drafts, versions, files, upgrade paths.",
  crds: "Every CRD revision charts ship, and the severity of what changed between revisions.",
  clusters: "Registered clusters and their spoke agent tokens.",
  values: "Values layers (chart defaults, environment, cluster) and what a cluster effectively gets.",
  registries: "OCI registries charts are published to.",
  gitops: "GitOps repositories that Flux and Argo CD clusters are delivered through.",
  rollouts: "Rollout plans, approvals, waves, delivery, live checks and reverts.",
  views: "Saved list views: per person, optionally shared with the organization, one default per page.",
  lifecycle: "Environments, promotion policies, change freezes and version policies.",
  metrics: "Dashboard numbers.",
  fleet: "The fleet: which chart versions run where, and drift.",
  search: "Global search over chart names, rollout refs, CRD names, cluster names, releases, CVE ids, running images and issue titles.",
  relations: "Blast radius of a chart upgrade, and a release's live resource tree (read-only).",
  audit: "The append-only audit log: every change by people, automation, agents and API tokens.",
  overview: "The Overview: fleet posture across security and chart health (vulnerabilities, CRD drift, version currency, misconfigurations, delivery, coverage).",
  exceptions: "Accepted findings: misconfigurations accepted with a reason and an expiry (second approver for High in production), CVE not-affected decisions beside them, and the exceptions policy.",
  signatures: "Signature verification: the trust policy (trusted signers, per-environment requirements), image and OCI chart results, signature exceptions, the rollout gate's re-check, and generated admission policies per cluster.",
  security: "Vulnerability scanning: findings per chart version (KEV and EPSS enriched), the fleet rollup, not-affected decisions and per-environment policies.",
  setup: "The first-run setup wizard: step states, skips, the GitHub App checks and the bootstrap pull request per GitOps cluster.",
  topology: "The topology map: every cluster's stage, driver, GitOps repo and agent state, what clusters share, and which run a chart or CRD.",
  promotions: "The promotions board: chart versions across the pipeline, and what promoting one will meet (read-only; plans go through rollouts).",
};

/** Summaries by `namespace.procedure`. Keep them short; the schema says the rest. */
export const SUMMARIES: Record<string, string> = {
  "charts.list": "List charts",
  "charts.browse": "The charts list page: filtered, with facet counts and what clusters run",
  "crds.browse": "The CRDs list page: filtered, with facet counts, drift and stored versions",
  "rollouts.browse": "The rollouts list page: filtered, with facet counts",
  "views.list": "Your saved views for a list page, and the shared ones",
  "views.create": "Save a view (sharing it needs owner or admin)",
  "views.update": "Rename, change or share a saved view",
  "views.delete": "Delete a saved view",
  "views.setDefault": "Set or clear your default view for a list page",
  "charts.get": "Get a chart with its versions, files and subcharts",
  "charts.version": "Get one chart version and its CRD changes",
  "charts.upgradePath": "Safe upgrade path between two versions",
  "charts.file": "Read one file of a chart version",
  "charts.importArchive": "Import a packaged chart (.tgz, base64)",
  "charts.create": "Author a new chart from a template",
  "charts.newDraft": "Start (or return) a chart's draft",
  "charts.draft": "Get a draft with every file",
  "charts.saveFile": "Create or replace a draft file",
  "charts.deleteFile": "Delete a draft file",
  "charts.lint": "Lint a draft",
  "charts.changes": "What a draft changes, and the suggested SemVer bump",
  "charts.publish": "Publish a draft as the next version",
  "charts.discard": "Discard a draft",
  "charts.importFromRepo": "Import a chart from a Helm repository",
  "charts.ociVersions": "List a chart's versions in an OCI registry",
  "charts.importFromOci": "Import a chart from an OCI registry",
  "crds.list": "List CRDs",
  "crds.get": "Get a CRD with every revision",
  "crds.diff": "Diff two CRD revisions",
  "crds.clusters": "Clusters running a CRD, with drift",
  "clusters.list": "List clusters",
  "clusters.get": "Get a cluster: releases, live CRDs, drift",
  "clusters.create": "Register a cluster (owners/admins; returns the agent token once)",
  "clusters.rotateToken": "Rotate a cluster's agent token (owners/admins)",
  "values.list": "List a chart's values layers",
  "values.save": "Create or replace a values layer (owners/admins)",
  "values.delete": "Delete a values layer (owners/admins)",
  "values.effective": "Effective values for one cluster",
  "registries.list": "List OCI registries",
  "registries.create": "Add an OCI registry (owners/admins)",
  "registries.delete": "Remove an OCI registry (owners/admins)",
  "registries.publish": "Push a chart version to a registry (owners/admins)",
  "registries.publications": "Where a chart's versions are published",
  "gitops.list": "List GitOps repositories",
  "gitops.config": "How the API authenticates to GitHub",
  "gitops.create": "Connect a GitOps repository (owners/admins)",
  "gitops.delete": "Remove a GitOps repository (owners/admins)",
  "gitops.check": "Check access to a GitOps repository (owners/admins)",
  "gitops.assign": "Point a Flux / Argo CD cluster at a repository (owners/admins)",
  "gitops.githubAppManifest": "Start creating the Charthouse GitHub App from a manifest (owners)",
  "gitops.githubAppConvert": "Finish creating the GitHub App: returns its private key once (owners)",
  "rollouts.list": "List rollouts",
  "rollouts.get": "Get a rollout",
  "rollouts.plan": "Compute a rollout plan without storing it",
  "rollouts.create": "Create a rollout from a plan (owners/admins)",
  "rollouts.planRemove": "Compute a removal plan (take a chart's release off clusters) without storing it",
  "rollouts.createRemove": "Create a removal rollout from a plan (owners/admins; always needs an approval)",
  "rollouts.acknowledge": "Acknowledge breaking CRD changes (owners/admins)",
  "rollouts.approve": "Approve a rollout (owners/admins, not the drafter)",
  "rollouts.skipHeld": "Skip the current wave's held clusters (owners/admins; audited; the rollout ends done with skipped clusters)",
  "rollouts.advance": "Start a rollout or promote it past its gate (owners/admins)",
  "rollouts.redeliver": "Deliver the current wave again (owners/admins)",
  "rollouts.pause": "Pause or resume a rollout (owners/admins)",
  "rollouts.abort": "Abort a rollout (owners/admins)",
  "rollouts.preflight": "Live object check against the target CRD schemas",
  "rollouts.revertWave": "Propose a revert of one delivered wave (owners/admins)",
  "lifecycle.environments": "The environment pipeline",
  "lifecycle.saveEnvironment": "Create or update an environment (owners/admins)",
  "lifecycle.moveEnvironment": "Move an environment up or down (owners/admins)",
  "lifecycle.deleteEnvironment": "Delete an environment (owners/admins)",
  "lifecycle.freezes": "List change freezes",
  "lifecycle.createFreeze": "Schedule a change freeze (owners/admins)",
  "lifecycle.deleteFreeze": "Delete a change freeze (owners/admins)",
  "lifecycle.chartPolicy": "A chart's version policy",
  "lifecycle.saveChartPolicy": "Replace a chart's version policy (owners/admins)",
  "lifecycle.violations": "Clusters violating a version policy",
  "lifecycle.attention": "Freezes and violations that need attention",
  "lifecycle.evidence": "Promotion evidence for a version entering an environment",
  "lifecycle.check": "Check freezes, promotion, drivers and approvals for a move",
  "metrics.overview": "Dashboard metrics",
  "fleet.overview": "Fleet overview",
  "search.query": "Search charts, rollouts, CRDs, clusters, releases, CVEs, images and issues",
  "relations.blastRadius": "Blast radius of moving a chart to a version",
  "relations.releaseTree": "A release's live resource tree",
  "fleet.table": "The fleet table: filtered, sorted and paged on the server, with facet counts",
  "fleet.addLabel": "Set a label on many clusters (owners/admins; audited)",
  "audit.list": "The audit log, newest first (cursor-paged)",
  "audit.export": "Export the filtered audit log as CSV or JSON (capped)",
  "overview.posture": "Fleet posture, charts by risk and charts across environments, optionally for one environment",
  "topology.map": "Every cluster with its stage, driver, repo and agent state; what clusters share; clusters running a matching chart or CRD",
  "promotions.board": "Catalog charts across the pipeline stages: what runs where and what is ready to promote",
  "promotions.check": "What promoting a chart version into an environment will meet: evidence, freezes, scan and fleet policy, CRD changes",
  "security.version": "A chart version's vulnerabilities, misconfigurations, images and policy verdicts",
  "security.diff": "Vulnerabilities fixed and introduced between two chart versions",
  "security.rescan": "Queue a rescan of a chart version (owners/admins; audited)",
  "security.fleet": "Vulnerabilities running across the fleet, grouped by CVE",
  "security.images": "Every distinct image releases run, with signature, findings and what fixing takes",
  "security.misconfigurations": "Misconfigurations of every release grouped by rule (chart defaults, or rendered with your values)",
  "security.markNotAffected": "Mark a CVE not affected for a chart or image, with a reason (owners/admins; audited)",
  "security.revokeNotAffected": "Revoke a not-affected decision (owners/admins; audited)",
  "security.exceptions": "Not-affected decisions",
  "security.policies": "Per-environment vulnerability policies",
  "security.savePolicy": "Set an environment's vulnerability policy (owners/admins; audited)",
  "security.deletePolicy": "Remove an environment's vulnerability policy (owners/admins; audited)",
  "security.feeds": "Scanner and feed status (Trivy DB, CISA KEV, FIRST EPSS)",
  "security.refreshFeeds": "Refresh the vulnerability feeds now (owners/admins)",
  "exceptions.list": "Every exception: misconfiguration acceptances and CVE not-affected decisions",
  "exceptions.get": "One acceptance with its history",
  "exceptions.accept": "Accept a misconfiguration with a reason and an expiry (chart-wide: owners/admins by default; audited)",
  "exceptions.approve": "Approve a pending acceptance or renewal (owners/admins, not the requester unless solo owner; audited)",
  "exceptions.renew": "Renew an acceptance: the reason again, a second approver again where needed (audited)",
  "exceptions.revoke": "Revoke an acceptance with a short note (audited)",
  "exceptions.policy": "The exceptions policy: longest acceptance, second approver, who accepts chart-wide",
  "exceptions.savePolicy": "Set the exceptions policy (owners/admins; audited)",
  "setup.status": "Where setup stands: each step from real data, skips, bootstrap PRs",
  "setup.skip": "Skip a setup step, or take the skip back (owners/admins)",
  "setup.dismiss": "Hide the setup wizard, or bring it back (owners/admins)",
  "setup.saveGithubAppId": "Save the organization's GitHub App ID (owners/admins; not a secret)",
  "setup.githubAppChecks": "GitHub App live checks: App ID, key file, token mint (owners/admins)",
  "setup.bootstrapPreview": "Preview a GitOps cluster's bootstrap files (owners/admins)",
  "setup.bootstrapOpen": "Open the bootstrap pull request (owners/admins; audited)",
  "setup.bootstrapRefresh": "Check whether the bootstrap pull request is merged",
  "setup.bootstrapConfirm": "Confirm the bootstrap is merged or Ready (owners/admins; audited)",
};

type Operation = { operationId?: string; summary?: string; tags?: string[]; security?: unknown };
type Spec = Awaited<ReturnType<OpenAPIGenerator["generate"]>>;

const humanize = (id: string) => id.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`).replace(/^./, (c) => c.toUpperCase());

export async function generateOpenApiSpec(): Promise<Spec> {
  const generator = new OpenAPIGenerator({ schemaConverters: [new ZodToJsonSchemaConverter()] });
  const spec = await generator.generate(contract, {
    info: {
      title: "Charthouse API",
      version: pkg.version,
      description: [
        "Helm charts and their CRDs as versioned objects, and rollouts across a fleet.",
        "",
        `Every procedure is \`POST ${OPENAPI_PREFIX}/<namespace>/<procedure>\` with its input as the JSON body (\`{}\` when it takes none) and its output as the JSON response.`,
        "Every call needs a signed-in member of an organization: the session cookie the web app sets on sign-in. Procedures marked owners/admins also need that role.",
      ].join("\n"),
    },
    servers: [{ url: OPENAPI_PREFIX }],
    tags: Object.entries(TAGS).map(([name, description]) => ({ name, description })),
    components: {
      securitySchemes: {
        session: { type: "apiKey", in: "cookie", name: "better-auth.session_token", description: "Better Auth session cookie (`__Secure-better-auth.session_token` over HTTPS), set by signing in on the web app." },
      },
    },
    security: [{ session: [] }],
  });

  for (const item of Object.values(spec.paths ?? {})) {
    for (const op of Object.values(item as Record<string, Operation>)) {
      if (!op || typeof op !== "object" || !op.operationId) continue;
      const [namespace, name = ""] = op.operationId.split(".");
      op.tags ??= namespace ? [namespace] : undefined;
      op.summary ??= SUMMARIES[op.operationId] ?? humanize(name);
    }
  }
  return spec;
}

let cached: Promise<Spec> | null = null;

/** The spec is a pure function of the contract: build it once per process. */
export function openApiSpec(): Promise<Spec> {
  cached ??= generateOpenApiSpec().catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}
