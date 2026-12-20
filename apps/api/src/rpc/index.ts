import { contract } from "@charthouse/contracts";
import { schema, type Db } from "@charthouse/db";
import { and, eq } from "drizzle-orm";
import { access, agentInstall, apiTokens, audit, authoring, singleOperator, automation, keepCurrent, draftChecks, backup, blastRadius, charts, clusters, commands, crds, DomainError, exceptions, fleetTable, githubApp, listBrowse, savedViews, githubAppManifest, gitops, gitSource, imageInventory, images, issues, mail, misconfigRollup, notifications, oci, ociImport, overview, overviewMetrics, paths, policies, preflight, promotions, registries, releaseDrift, rendering, resourceTree, rollouts, scanning, search, signatures, secrets, setup, system, topology, valuesLayers, versions, type BlobStore, type DomainErrorCode, type GitOpsDeps, type ImageWatchDeps, type NotifyDeps, type OciDeps, type RendererDeps, type SecurityDeps, type SigningInfo, type SourceDeps, type Visible } from "@charthouse/domain";
import { rolesFromMember, type Action, type Subject } from "@charthouse/core/access";
import { implement, ORPCError } from "@orpc/server";

import type { SessionInfo } from "../auth";

export type RpcContext = { db: Db; blobs: BlobStore; gitops: GitOpsDeps; sources: SourceDeps; oci: OciDeps; images: ImageWatchDeps; notify: NotifyDeps; renderer?: RendererDeps | null; security?: SecurityDeps | null; signing?: SigningInfo; agentInstall?: agentInstall.AgentInstallDeps; signingStatus?: setup.SigningKeyStatus | null; session: SessionInfo | null; request?: { ip: string | null; userAgent: string | null };
  /**
   * Re-authenticate the signed-in person on this request (auth.ts reauthenticate): their password, or a sign-in in
   * the last few minutes when they have none. Always false for API tokens. Absent: never re-authenticated.
   */
  reauth?: (password: string | undefined) => Promise<boolean>;
  /** SSO group mapping facts for Settings: an OIDC provider is configured, and the ID token claim read at sign-in. */
  sso?: { configured: boolean; claim: string };
};

const base = implement(contract).$context<RpcContext>();

/** Every procedure needs a signed-in member of an organization. */
const os = base.use(({ context, next }) => {
  if (!context.session) throw new ORPCError("UNAUTHORIZED", { status: 401, message: "Sign in required" });
  if (!context.session.organizationId) {
    throw new ORPCError("FORBIDDEN", { status: 403, message: "You're not a member of an organization yet. Ask an admin to invite you." });
  }
  return next({ context: { session: context.session as SessionInfo & { organizationId: string } } });
});

const STATUS: Record<DomainErrorCode, number> = { NOT_FOUND: 404, INVALID_CHART: 422, SOURCE_UNREACHABLE: 502, CONFLICT: 409, FORBIDDEN: 403 };

/** The viewer's role in their active organization (Better Auth's member table), or null. */
async function roleOf(db: Db, session: SessionInfo & { organizationId: string }): Promise<string | null> {
  const [m] = await db
    .select({ role: schema.member.role })
    .from(schema.member)
    .where(and(eq(schema.member.userId, session.userId), eq(schema.member.organizationId, session.organizationId)));
  return m?.role ?? null;
}

/**
 * The organization's owner, signed in (never an API token): GitHub App creation and single-operator mode.
 * Owner comes only from membership (bindings never give it).
 */
async function requireOwner(db: Db, session: SessionInfo & { organizationId: string }, what: string) {
  if (session.via === "token") throw new ORPCError("FORBIDDEN", { status: 403, message: `${what} while signed in, not with an API token` });
  if (!rolesFromMember(await roleOf(db, session)).includes("owner")) throw new ORPCError("FORBIDDEN", { status: 403, message: "Only the organization's owner can do this" });
}

type Ctx = { db: Db; session: SessionInfo & { organizationId: string } };
/** The caller as an access subject (person, or token ∩ its creator), loaded once per request. */
const subjects = new WeakMap<object, Promise<Subject>>();
function subjectOf(ctx: Ctx): Promise<Subject> {
  let s = subjects.get(ctx.session);
  if (!s) {
    s = access.subjectFor(ctx.db, ctx.session.organizationId, { userId: ctx.session.userId, name: ctx.session.name, tokenId: ctx.session.via === "token" ? (ctx.session.tokenId ?? null) : null });
    subjects.set(ctx.session, s);
  }
  return s;
}

/**
 * The clusters the caller may see (null: the whole organization), resolved once per request and passed into
 * every per-cluster read so lists, single items and counts stay inside the caller's grants.
 */
const visibles = new WeakMap<object, Promise<Visible>>();
function visibleOf(ctx: Ctx): Promise<Visible> {
  let v = visibles.get(ctx.session);
  if (!v) {
    v = subjectOf(ctx).then((s) => access.visibleClusters(ctx.db, ctx.session.organizationId, s));
    visibles.set(ctx.session, v);
  }
  return v;
}

/**
 * The capability check every write runs (core/access ROLE_CAPABILITIES), for people and API tokens alike:
 * cluster actions on every cluster of the target (a rollout's targets, an environment, given clusters),
 * organization actions with a whole-organization grant. FORBIDDEN with the reason otherwise.
 */
async function requireCan(ctx: Ctx, action: Action, target: access.Target = {}) {
  await run(async () => access.assertCan(ctx.db, ctx.session.organizationId, await subjectOf(ctx), action, target));
}
/** For hooks that check after planning (createRollout's every target cluster). */
const authorizeOn = (ctx: Ctx, action: Action) => async (clusterIds: string[]) => access.assertCan(ctx.db, ctx.session.organizationId, await subjectOf(ctx), action, { clusterIds });
/** Whether the caller may (no error): organization-wide, e.g. pushing to registries after a publish. */
const can = async (ctx: Ctx, action: Action) => access.allows(await subjectOf(ctx), action, null);
/** Teams, bindings and SSO mappings: the people capability (Owner), signed in. */
async function requirePeople(ctx: Ctx) {
  if (ctx.session.via === "token") throw new ORPCError("FORBIDDEN", { status: 403, message: "Change teams and access in Settings while signed in, not with an API token" });
  await requireCan(ctx, "people");
}

/** Map DomainErrors onto the contract's error codes (see @charthouse/contracts); anything else stays a 500. */
async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DomainError) {
      throw new ORPCError(err.code, { status: STATUS[err.code], message: err.message, data: err.data, cause: err });
    }
    throw err;
  }
}

const actor = (s: SessionInfo) => ({ id: s.userId, name: s.name });
const owner = (s: SessionInfo & { organizationId: string }) => ({ userId: s.userId, organizationId: s.organizationId });

/** API tokens are managed from a signed-in browser session only: a token can't mint or revoke tokens. */
function requireBrowserSession(s: SessionInfo) {
  if (s.via === "token") throw new ORPCError("FORBIDDEN", { status: 403, message: "Manage API tokens from Settings → API tokens while signed in, not with a token" });
}

/** Signature verification of a version's images before planning (signatures.ts verifyVersion): bounded, never fails the plan. */
async function verifyFirst(ctx: Ctx & { security?: SecurityDeps | null }, chartVersionId: string) {
  await signatures.verifyVersion(ctx.db, ctx.session.organizationId, ctx.security, chartVersionId, { limit: 10 }).catch((err: unknown) => console.error("[signatures] verify before planning failed", err));
}
/** Changing the trust policy or admission settings: Admin / Owner (the settings capability). */
const settingsEdit = async (ctx: Ctx) => {
  const allowed = await can(ctx, "settings");
  return { allowed, reason: allowed ? null : "Only an Admin or Owner changes the signature policy" };
};
const ok = { ok: true as const };
const NO_SIGNING: SigningInfo = { enabled: false, publicKey: null, keyId: null };
const NO_AGENT_INSTALL: agentInstall.AgentInstallDeps = { hubUrl: "http://localhost:3000", internalHubUrl: "http://charthouse-api.charthouse.svc.cluster.local:3001", image: "ghcr.io/astryx-labs/charthouse:v0.0.0-dev-agent", commandPublicKey: null };
type AuditCtx = { db: Db; session: SessionInfo & { organizationId: string }; request?: { ip: string | null; userAgent: string | null } };
/** Append to the audit log as the caller (a person, or their API token). Never fails the call: the change already happened. */
const record = (ctx: AuditCtx, e: Omit<audit.AuditInput, "actor">) =>
  audit.tryRecordAudit(ctx.db, ctx.session.organizationId, {
    ...e,
    actor: ctx.session.via === "token" ? { kind: "token", id: ctx.session.userId, label: `${ctx.session.name} (API token)` } : { kind: "person", id: ctx.session.userId, label: ctx.session.name },
    context: { ip: ctx.request?.ip ?? null, userAgent: ctx.request?.userAgent ?? null, via: ctx.session.via ?? "session", ...e.context },
  });
/** Who did it and from where, for domain operations that write their own audit entry (same shape as `record`). */
const auditActor = (ctx: AuditCtx): audit.AuditActor =>
  ctx.session.via === "token" ? { kind: "token", id: ctx.session.userId, label: `${ctx.session.name} (API token)` } : { kind: "person", id: ctx.session.userId, label: ctx.session.name };
const auditContext = (ctx: AuditCtx) => ({ ip: ctx.request?.ip ?? null, userAgent: ctx.request?.userAgent ?? null, via: ctx.session.via ?? "session" });
/** The rollout's kind (upgrade or remove) for its audit entries. */
const kindContext = async (ctx: AuditCtx, ref: string) => ({ context: { kind: await rollouts.rolloutKind(ctx.db, ctx.session.organizationId, ref) } });
/** One line for an imported chart version. */
const imported = (r: { chartId: string; chartVersionId: string; name: string; version: string; created: boolean; crds: unknown[] }, from: string) => ({
  action: "chart.import",
  resourceType: "chart",
  resourceId: r.chartId,
  resourceLabel: r.name,
  summary: `Imported ${r.name} ${r.version} from ${from}${r.created ? "" : " (already imported)"} · ${r.crds.length} CRD${r.crds.length === 1 ? "" : "s"}`,
  after: { chartVersionId: r.chartVersionId, version: r.version, crds: r.crds.length },
});
const manifestDeps = (g: GitOpsDeps) => ({ publicUrl: g.publicUrl ?? "http://localhost:3000", fetch: g.fetch });

export const appRouter = os.router({
  charts: {
    list: os.charts.list.handler(({ context, input }) => run(() => charts.listCharts(context.db, context.session.organizationId, input))),
    browse: os.charts.browse.handler(({ context, input }) => run(async () => listBrowse.browseCharts(context.db, context.session.organizationId, input.filter, await visibleOf(context)))),
    get: os.charts.get.handler(({ context, input }) => run(() => charts.getChart(context.db, context.session.organizationId, input.id))),
    version: os.charts.version.handler(({ context, input }) => run(() => versions.getChartVersion(context.db, context.session.organizationId, input))),
    upgradePath: os.charts.upgradePath.handler(({ context, input }) => run(() => paths.upgradePath(context.db, context.session.organizationId, input))),
    file: os.charts.file.handler(({ context, input }) => run(() => charts.getChartFile(context.db, context.session.organizationId, input.chartVersionId, input.path))),
    importArchive: os.charts.importArchive.handler(async ({ context, input }) =>
      run(async () => {
        await requireCan(context, "import");
        const out = await charts.importArchiveBytes(context.db, context.session.organizationId, context.blobs, Uint8Array.from(Buffer.from(input.base64, "base64")));
        await record(context, imported(out, `archive ${input.filename}`));
        return out;
      }),
    ),
    create: os.charts.create.handler(async ({ context, input }) => (await requireCan(context, "author"), run(() => authoring.createAuthoredChart(context.db, context.session.organizationId, input)))),
    newDraft: os.charts.newDraft.handler(async ({ context, input }) => (await requireCan(context, "author"), run(() => authoring.newDraft(context.db, context.session.organizationId, input.chartId, input.fromVersionId)))),
    draft: os.charts.draft.handler(({ context, input }) => run(() => authoring.getDraft(context.db, context.session.organizationId, input.draftId))),
    saveFile: os.charts.saveFile.handler(({ context, input }) => run(async () => (await requireCan(context, "author"), await authoring.saveDraftFile(context.db, context.session.organizationId, input.draftId, input.path, input.content), { ok: true as const }))),
    deleteFile: os.charts.deleteFile.handler(({ context, input }) => run(async () => (await requireCan(context, "author"), await authoring.deleteDraftFile(context.db, context.session.organizationId, input.draftId, input.path), { ok: true as const }))),
    lint: os.charts.lint.handler(async ({ context, input }) => (await requireCan(context, "author"), run(() => authoring.lintDraft(context.db, context.session.organizationId, input.draftId)))),
    changes: os.charts.changes.handler(async ({ context, input }) => (await requireCan(context, "author"), run(() => authoring.draftChanges(context.db, context.session.organizationId, input.draftId)))),
    renderDraft: os.charts.renderDraft.handler(async ({ context, input }) => (await requireCan(context, "author"), run(() => draftChecks.renderDraft(context.db, context.session.organizationId, context.renderer, input)))),
    publish: os.charts.publish.handler(({ context, input }) =>
      run(async () => {
        await requireCan(context, "author");
        const out = await authoring.publishDraft(context.db, context.session.organizationId, context.blobs, input.draftId, input.bump, { renderer: context.renderer });
        await record(context, { action: "chart.publish", resourceType: "chart_version", resourceId: out.chartVersionId, resourceLabel: out.version, summary: `Published version ${out.version} (${input.bump} bump)`, after: { version: out.version, ...(out.notes.length ? { notes: out.notes } : {}) } });
        // Notify and auto-publish to the chart's registries in the background: never blocks or fails the publish.
        // Pushing to a registry is settings work (registries.publish: Owner, Admin), so an Operator's publish skips
        // auto-publish (recorded in the automation log) instead of pushing with the organization's registry credentials.
        const mayPush = await can(context, "settings");
        void automation.chartVersionPublished(context.db, context.session.organizationId, context.blobs, context.oci, { chartVersionId: out.chartVersionId, by: context.session.name, autoPublish: mayPush });
        return out;
      }),
    ),
    archive: os.charts.archive.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => charts.setChartArchived(context.db, context.session.organizationId, input.id, input.archived, auditActor(context), auditContext(context)));
    }),
    delete: os.charts.delete.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await charts.deleteChart(context.db, context.session.organizationId, input.id, input.confirmName, auditActor(context), auditContext(context));
        return ok;
      });
    }),
    discard: os.charts.discard.handler(({ context, input }) =>
      run(async () => {
        await requireCan(context, "author");
        // Throwing away draft edits is any author's; deleting a never-published chart with its only draft is
        // settings work (Owner, Admin), like removing anything else the organization shares.
        const out = await authoring.discardDraft(context.db, context.session.organizationId, input.draftId, { mayDeleteChart: await can(context, "settings") });
        // Discarding the only draft of a never-published chart deletes the chart.
        if (out.chartDeleted) await record(context, { action: "chart.delete", resourceType: "chart", resourceId: null, summary: "Deleted an unpublished chart (discarded its only draft)", before: { draftId: input.draftId } });
        return out;
      }),
    ),
    // Owners and admins only: these fetch user-supplied URLs (server side) or use the org's registry credentials.
    importFromRepo: os.charts.importFromRepo.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await charts.importFromHelmRepo(context.db, context.session.organizationId, context.blobs, input, undefined, context.sources);
        const entry = imported(out, `Helm repo ${input.repoUrl}`);
        await record(context, input.credentialsRef ? { ...entry, after: { ...entry.after, credentialsRef: input.credentialsRef } } : entry);
        return out;
      });
    }),
    importFromGit: os.charts.importFromGit.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await gitSource.importFromGit(context.db, context.session.organizationId, context.blobs, context.sources, input);
        const entry = imported(out, `Git ${out.source} (${out.commit.slice(0, 12)})`);
        await record(context, { ...entry, after: { ...entry.after, source: out.source, commit: out.commit, auth: input.auth ?? (input.credentialsRef ? "token" : "none"), credentialsRef: input.credentialsRef ?? null } });
        return out;
      });
    }),
    ociVersions: os.charts.ociVersions.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => ociImport.ociChartVersions(context.db, context.session.organizationId, context.oci, input));
    }),
    importFromOci: os.charts.importFromOci.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await ociImport.importFromOci(context.db, context.session.organizationId, context.blobs, context.oci, input);
        const entry = imported(out, `OCI ${out.ref}`);
        await record(context, { ...entry, after: { ...entry.after, ref: out.ref, digest: out.digest } });
        return out;
      });
    }),
  },
  crds: {
    list: os.crds.list.handler(({ context }) => run(() => crds.listCrds(context.db, context.session.organizationId))),
    browse: os.crds.browse.handler(({ context, input }) => run(async () => listBrowse.browseCrds(context.db, context.session.organizationId, input.filter, await visibleOf(context)))),
    get: os.crds.get.handler(({ context, input }) => run(() => crds.getCrd(context.db, context.session.organizationId, input.name))),
    diff: os.crds.diff.handler(({ context, input }) => run(() => crds.diffCrdRevisions(context.db, context.session.organizationId, input))),
    clusters: os.crds.clusters.handler(({ context, input }) => run(async () => clusters.crdOnClusters(context.db, context.session.organizationId, input.name, await visibleOf(context)))),
  },
  clusters: {
    list: os.clusters.list.handler(({ context }) => run(async () => clusters.listClusters(context.db, context.session.organizationId, await visibleOf(context)))),
    get: os.clusters.get.handler(({ context, input }) => run(async () => clusters.getCluster(context.db, context.session.organizationId, input.id, await visibleOf(context)))),
    create: os.clusters.create.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const { id, agentToken } = await clusters.createCluster(context.db, context.session.organizationId, input);
        await record(context, { action: "cluster.register", resourceType: "cluster", resourceId: id, resourceLabel: input.name, summary: `Registered cluster ${input.name} (driver ${input.driver})`, after: { name: input.name, environment: input.environment ?? null, region: input.region ?? null, driver: input.driver, labels: input.labels ?? {} }, clusterId: id });
        const cluster = (await clusters.listClusters(context.db, context.session.organizationId)).find((c) => c.id === id)!;
        return { cluster, agentToken };
      });
    }),
    rotateToken: os.clusters.rotateToken.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const agentToken = await clusters.rotateAgentToken(context.db, context.session.organizationId, input.id);
        await record(context, { action: "cluster.rotate_token", resourceType: "cluster", resourceId: input.id, summary: "Rotated the agent token (the old one stopped working)", clusterId: input.id });
        return { agentToken };
      });
    }),
    update: os.clusters.update.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const { id, ...changes } = input;
        await clusters.updateCluster(context.db, context.session.organizationId, id, changes, auditActor(context), auditContext(context));
        const cluster = (await clusters.listClusters(context.db, context.session.organizationId)).find((c) => c.id === id);
        if (!cluster) throw new DomainError("NOT_FOUND", "Cluster not found");
        return cluster;
      });
    }),
    deregister: os.clusters.deregister.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        await clusters.deregisterCluster(context.db, context.session.organizationId, input.id, input.confirmName, auditActor(context), auditContext(context));
        return ok;
      });
    }),
  },
  commands: {
    signing: os.commands.signing.handler(({ context }) => context.signing ?? NO_SIGNING),
    settings: os.commands.settings.handler(({ context, input }) => run(async () => commands.directSettings(context.db, context.session.organizationId, input.clusterId, context.signing ?? NO_SIGNING, await visibleOf(context)))),
    setOptIn: os.commands.setOptIn.handler(async ({ context, input }) => {
      // Direct apply hands Charthouse write access to the cluster: owners and admins only, from a signed-in session.
      await requireCan(context, "clusters");
      if (context.session.via === "token") throw new ORPCError("FORBIDDEN", { status: 403, message: "Change direct delivery opt-ins from the cluster page while signed in, not with an API token" });
      return run(() => commands.setOptIn(context.db, context.session.organizationId, input.clusterId, { directApply: input.directApply, applyCrds: input.applyCrds, migrateStorage: input.migrateStorage }, context.session.name, context.signing ?? NO_SIGNING));
    }),
    list: os.commands.list.handler(({ context, input }) => run(async () => commands.listCommands(context.db, context.session.organizationId, input, await visibleOf(context)))),
    audit: os.commands.audit.handler(({ context, input }) => run(async () => commands.listAudit(context.db, context.session.organizationId, input.clusterId, input.limit, await visibleOf(context)))),
    singleOperator: os.commands.singleOperator.handler(({ context }) => run(() => singleOperator.getSingleOperator(context.db, context.session.organizationId, { id: context.session.userId, viaToken: context.session.via === "token" }))),
    setSingleOperator: os.commands.setSingleOperator.handler(async ({ context, input }) => {
      // The owner, from a signed-in session: it lets them approve their own direct-driver plans.
      await requireOwner(context.db, context.session, "Change single-operator mode from Settings");
      return run(async () => {
        const out = await singleOperator.setSingleOperator(context.db, context.session.organizationId, input.enabled, actor(context.session));
        await record(context, {
          action: "organization.single_operator",
          resourceType: "organization",
          resourceId: context.session.organizationId,
          summary: input.enabled
            ? "Turned on single-operator mode: as the only member, the owner may approve their own direct-driver plans (password and cluster names each time)"
            : "Turned off single-operator mode: direct-driver plans need a second approver",
          before: { singleOperator: !input.enabled },
          after: { singleOperator: input.enabled },
        });
        return out;
      });
    }),
  },
  values: {
    list: os.values.list.handler(({ context, input }) => run(async () => valuesLayers.listLayers(context.db, context.session.organizationId, input.chartId, await visibleOf(context)))),
    save: os.values.save.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await valuesLayers.saveLayer(context.db, context.session.organizationId, { ...input, updatedBy: context.session.name });
        // Values contents never go in the audit log: only which layer changed.
        await record(context, { action: "values.save", resourceType: "values_layer", resourceId: input.chartId, summary: "Saved a values layer", after: { chartId: input.chartId, scope: input.scope } });
        return out;
      });
    }),
    delete: os.values.delete.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await valuesLayers.deleteLayer(context.db, context.session.organizationId, input.id);
        await record(context, { action: "values.delete", resourceType: "values_layer", resourceId: input.id, summary: "Deleted a values layer" });
        return ok;
      });
    }),
    effective: os.values.effective.handler(({ context, input }) => run(async () => valuesLayers.effectiveValues(context.db, context.session.organizationId, input, await visibleOf(context)))),
  },
  registries: {
    list: os.registries.list.handler(({ context }) => run(() => oci.listRegistries(context.db, context.session.organizationId))),
    create: os.registries.create.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await oci.createRegistry(context.db, context.session.organizationId, input, context.oci);
        await record(context, { action: "registry.create", resourceType: "registry", resourceId: out.id, resourceLabel: input.name, summary: `Added OCI registry ${input.name}`, after: input });
        return out;
      });
    }),
    delete: os.registries.delete.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await oci.deleteRegistry(context.db, context.session.organizationId, input.id);
        await record(context, { action: "registry.delete", resourceType: "registry", resourceId: input.id, summary: "Removed an OCI registry" });
        return ok;
      });
    }),
    publish: os.registries.publish.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => oci.publishChartVersion(context.db, context.session.organizationId, context.blobs, context.oci, { ...input, publishedBy: context.session.name }));
    }),
    publications: os.registries.publications.handler(({ context, input }) => run(() => oci.listPublications(context.db, context.session.organizationId, input.chartId))),
    check: os.registries.check.handler(async ({ context, input }) => {
      // Runs with the API's registry credentials: owners and admins only.
      await requireCan(context, "settings");
      return run(() => registries.checkRegistry(context.db, context.session.organizationId, context.oci, input));
    }),
    tags: os.registries.tags.handler(async ({ context, input }) => {
      // Runs with the API's registry credentials: owners and admins only.
      await requireCan(context, "settings");
      return run(() => registries.registryTags(context.db, context.session.organizationId, context.oci, input));
    }),
    resolve: os.registries.resolve.handler(async ({ context, input }) => {
      // Runs with the API's registry credentials: owners and admins only.
      await requireCan(context, "settings");
      return run(() => registries.resolveRegistryTag(context.db, context.session.organizationId, context.oci, input));
    }),
  },
  gitops: {
    list: os.gitops.list.handler(({ context }) => run(() => gitops.listRepos(context.db, context.session.organizationId))),
    config: os.gitops.config.handler(({ context }) => run(async () => ({ githubApp: !!(await gitops.resolveGithubApp(context.gitops, context.session.organizationId)), localRepos: !!context.gitops.localRoot }))),
    create: os.gitops.create.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await gitops.createRepo(context.db, context.session.organizationId, input);
        await record(context, { action: "gitops_repo.create", resourceType: "gitops_repo", resourceId: out.id, resourceLabel: input.name, summary: `Added GitOps repo ${input.name}`, after: input });
        return out;
      });
    }),
    delete: os.gitops.delete.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await gitops.deleteRepo(context.db, context.session.organizationId, input.id);
        await record(context, { action: "gitops_repo.delete", resourceType: "gitops_repo", resourceId: input.id, summary: "Removed a GitOps repo" });
        return ok;
      });
    }),
    check: os.gitops.check.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => gitops.checkRepo(context.db, context.session.organizationId, context.gitops, input.id));
    }),
    assign: os.gitops.assign.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        await gitops.setClusterRepo(context.db, context.session.organizationId, input.clusterId, input.repoId);
        await record(context, { action: "cluster.gitops_repo", resourceType: "cluster", resourceId: input.clusterId, summary: input.repoId ? "Assigned a GitOps repo" : "Removed the GitOps repo", after: { repoId: input.repoId }, clusterId: input.clusterId });
        return ok;
      });
    }),
    githubAppManifest: os.gitops.githubAppManifest.handler(async ({ context, input }) => {
      // Owners in a signed-in browser: the App's private key comes back once.
      await requireOwner(context.db, context.session, "Create the GitHub App");
      return run(() => githubAppManifest.startManifest(context.db, context.session.organizationId, manifestDeps(context.gitops), { userId: context.session.userId, ...input }));
    }),
    githubAppConvert: os.gitops.githubAppConvert.handler(async ({ context, input }) => {
      await requireOwner(context.db, context.session, "Create the GitHub App");
      return run(async () => {
        const app = await githubAppManifest.convertManifest(context.db, context.session.organizationId, manifestDeps(context.gitops), { userId: context.session.userId, ...input });
        // The App ID isn't a secret: save it, so the API needs only the key file (GITHUB_APP_ID still wins when set).
        await githubApp.saveAppId(context.db, context.session.organizationId, { appId: String(app.appId), slug: app.slug, htmlUrl: app.htmlUrl }, context.session.name);
        await record(context, { action: "github_app.create", resourceType: "github_app", resourceId: String(app.appId), resourceLabel: app.slug, summary: `Created GitHub App ${app.slug} (App ID ${app.appId}) from the manifest; its private key was shown once, not stored`, after: { appId: app.appId, slug: app.slug } });
        return app;
      });
    }),
  },
  rollouts: {
    list: os.rollouts.list.handler(({ context }) => run(async () => rollouts.listRollouts(context.db, context.session.organizationId, await visibleOf(context)))),
    browse: os.rollouts.browse.handler(({ context, input }) => run(async () => listBrowse.browseRollouts(context.db, context.session.organizationId, { userId: context.session.userId }, input.filter, await visibleOf(context)))),
    get: os.rollouts.get.handler(({ context, input }) =>
      run(async () => {
        const out = await rollouts.getRollout(context.db, context.session.organizationId, input.ref, context.session.via === "token" ? null : context.session.userId, await visibleOf(context));
        // The viewer's access on every target, with the reason the page shows on disabled buttons.
        const subject = await subjectOf(context);
        const decision = async (action: Action) => {
          const r = await access.checkSubject(context.db, context.session.organizationId, subject, action, { rolloutRef: input.ref }, context.session.userId);
          const why = r.rules.find((x) => !r.allowed && x.startsWith("Rule:")) ?? r.clusters.find((c) => !c.allowed)?.reason ?? r.org?.reason ?? r.summary;
          return { allowed: r.allowed, reason: r.allowed ? r.summary : `${r.summary}. ${why}` };
        };
        const [approve, deliver, plan] = await Promise.all([decision("approve"), decision("deliver"), decision("plan")]);
        return { ...out, viewerAccess: { approve, deliver, plan } };
      }),
    ),
    plan: os.rollouts.plan.handler(({ context, input }) =>
      run(async () => {
        // Signatures: verify what the version runs that has no result yet (bounded), so the plan judges real results.
        await verifyFirst(context, input.toVersionId);
        return rollouts.previewRollout(context.db, context.session.organizationId, input, context.renderer, await visibleOf(context));
      }),
    ),
    create: os.rollouts.create.handler(async ({ context, input }) => {
      // Early refusal when no grant plans anywhere; the hook below checks every target cluster.
      await requireCan(context, "plan");
      return run(async () => {
        const { autoAdvance, autoStart, ...plan } = input;
        await verifyFirst(context, plan.toVersionId);
        // Planning needs Operator (or Owner, Admin) on every target; auto-advance also delivers, so it needs that too.
        const out = await rollouts.createRollout(context.db, context.session.organizationId, plan, actor(context.session), {
          renderer: context.renderer,
          authorize: async (clusterIds) => {
            await authorizeOn(context, "plan")(clusterIds);
            if (autoAdvance) await authorizeOn(context, "deliver")(clusterIds);
          },
        });
        await record(context, { action: "rollout.create", resourceType: "rollout", resourceId: out.ref, resourceLabel: out.ref, summary: `Created rollout ${out.ref}`, after: { kind: "upgrade", chartId: plan.chartId, toVersionId: plan.toVersionId, slice: plan.slice, install: plan.install ?? null, supersede: plan.supersede ?? false, autoAdvance: autoAdvance ?? false } });
        if (autoAdvance) await automation.setRolloutAutomation(context.db, context.session.organizationId, out.ref, { autoAdvance, autoStart }, actor(context.session));
        return out;
      });
    }),
    planRemove: os.rollouts.planRemove.handler(({ context, input }) => run(async () => rollouts.previewRemoval(context.db, context.session.organizationId, input, await visibleOf(context)))),
    createRemove: os.rollouts.createRemove.handler(async ({ context, input }) => {
      await requireCan(context, "plan");
      return run(async () => {
        const out = await rollouts.createRemoval(context.db, context.session.organizationId, input, actor(context.session), { authorize: authorizeOn(context, "plan") });
        await record(context, { action: "rollout.create", resourceType: "rollout", resourceId: out.ref, resourceLabel: out.ref, summary: `Created removal rollout ${out.ref}`, after: { kind: "remove", chartId: input.chartId, slice: input.slice, supersede: input.supersede ?? false } });
        return out;
      });
    }),
    acknowledge: os.rollouts.acknowledge.handler(async ({ context, input }) => {
      await requireCan(context, "approve", { rolloutRef: input.ref });
      return run(async () => {
        await rollouts.acknowledge(context.db, context.session.organizationId, input.ref, actor(context.session));
        await record(context, { ...(await kindContext(context, input.ref)), action: "rollout.acknowledge", resourceType: "rollout", resourceId: input.ref, resourceLabel: input.ref, summary: `Acknowledged the breaking CRD changes of ${input.ref}` });
        return ok;
      });
    }),
    approve: os.rollouts.approve.handler(async ({ context, input }) => {
      await requireCan(context, "approve", { rolloutRef: input.ref });
      const viaToken = context.session.via === "token";
      // Single-operator approval of a direct plan: the password is checked here and never stored, logged or audited.
      const confirm = input.confirm ? { reauthenticated: !viaToken && !!context.reauth && (await context.reauth(input.confirm.password)), phrase: input.confirm.phrase } : undefined;
      return run(async () => {
        const { solo, soloOperator } = await rollouts.approve(context.db, context.session.organizationId, input.ref, actor(context.session), { allowSolo: !viaToken, confirm });
        await record(context, {
          ...(await kindContext(context, input.ref)),
          action: "rollout.approve",
          resourceType: "rollout",
          resourceId: input.ref,
          resourceLabel: input.ref,
          summary: soloOperator
            ? `Approved rollout ${input.ref}, a direct-driver plan they drafted, in single-operator mode (password re-entered, cluster names typed)`
            : solo
              ? `Approved rollout ${input.ref} as the organization's only member (solo-owner approval of their own plan)`
              : `Approved rollout ${input.ref}`,
          after: { approvedBy: context.session.name, ...(solo ? { soloOwner: true } : {}), ...(soloOperator ? { soloOperator: true } : {}) },
        });
        return ok;
      });
    }),
    skipHeld: os.rollouts.skipHeld.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => {
        const out = await rollouts.skipHeld(context.db, context.session.organizationId, input.ref, input.wave, actor(context.session));
        await record(context, {
          ...(await kindContext(context, input.ref)),
          action: "rollout.skip_held",
          resourceType: "rollout",
          resourceId: input.ref,
          resourceLabel: input.ref,
          summary: `Skipped ${out.skipped.length} held ${out.skipped.length === 1 ? "cluster" : "clusters"} in wave ${input.wave} of ${input.ref}: ${out.skipped.join(", ")} (never delivered)`,
          after: { wave: input.wave, skipped: out.skipped },
        });
        return { ok: true as const, skipped: out.skipped };
      });
    }),
    advance: os.rollouts.advance.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => {
        await rollouts.advance(context.db, context.session.organizationId, context.gitops, input.ref, actor(context.session));
        await record(context, { ...(await kindContext(context, input.ref)), action: "rollout.advance", resourceType: "rollout", resourceId: input.ref, resourceLabel: input.ref, summary: `Started the next wave of ${input.ref}` });
        return ok;
      });
    }),
    redeliver: os.rollouts.redeliver.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => {
        await rollouts.redeliver(context.db, context.session.organizationId, context.gitops, input.ref, actor(context.session));
        await record(context, { ...(await kindContext(context, input.ref)), action: "rollout.redeliver", resourceType: "rollout", resourceId: input.ref, resourceLabel: input.ref, summary: `Re-delivered the current wave of ${input.ref}` });
        return ok;
      });
    }),
    pause: os.rollouts.pause.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => {
        await rollouts.setPaused(context.db, context.session.organizationId, input.ref, input.paused, actor(context.session));
        await record(context, { ...(await kindContext(context, input.ref)), action: input.paused ? "rollout.pause" : "rollout.resume", resourceType: "rollout", resourceId: input.ref, resourceLabel: input.ref, summary: `${input.paused ? "Paused" : "Resumed"} rollout ${input.ref}`, before: { paused: !input.paused }, after: { paused: input.paused } });
        return ok;
      });
    }),
    abort: os.rollouts.abort.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => {
        await rollouts.abort(context.db, context.session.organizationId, input.ref, actor(context.session));
        await record(context, { ...(await kindContext(context, input.ref)), action: "rollout.cancel", resourceType: "rollout", resourceId: input.ref, resourceLabel: input.ref, summary: `Cancelled rollout ${input.ref}` });
        return ok;
      });
    }),
    preflight: os.rollouts.preflight.handler(({ context, input }) => run(async () => preflight.preflightForRef(context.db, context.session.organizationId, input.ref, await visibleOf(context)))),
    revertWave: os.rollouts.revertWave.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => {
        await rollouts.revertWave(context.db, context.session.organizationId, context.gitops, input.ref, input.wave, actor(context.session));
        await record(context, { action: "rollout.revert_wave", resourceType: "rollout", resourceId: input.ref, resourceLabel: input.ref, summary: `Reverted wave ${input.wave} of ${input.ref}`, after: { wave: input.wave } });
        return ok;
      });
    }),
    planRollback: os.rollouts.planRollback.handler(({ context, input }) => run(async () => rollouts.previewRollback(context.db, context.session.organizationId, input, context.renderer, await visibleOf(context)))),
    createRollback: os.rollouts.createRollback.handler(async ({ context, input }) => {
      await requireCan(context, "deliver");
      return run(async () => {
        const out = await rollouts.createRollback(context.db, context.session.organizationId, input, actor(context.session), { renderer: context.renderer, authorize: authorizeOn(context, "deliver") });
        await record(context, { action: "rollout.create", resourceType: "rollout", resourceId: out.ref, resourceLabel: out.ref, summary: `Created rollback rollout ${out.ref} (rolls back ${input.ref})`, after: { kind: "rollback", rollsBack: input.ref, clusterIds: input.clusterIds ?? null, supersede: input.supersede ?? false } });
        return out;
      });
    }),
  },
  lifecycle: {
    environments: os.lifecycle.environments.handler(({ context }) => run(async () => policies.listEnvironments(context.db, context.session.organizationId, await visibleOf(context)))),
    saveEnvironment: os.lifecycle.saveEnvironment.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await policies.saveEnvironment(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, { action: "environment.save", resourceType: "environment", resourceLabel: input.name, summary: `Saved environment ${input.name}`, after: input, environment: input.name });
        return out;
      });
    }),
    moveEnvironment: os.lifecycle.moveEnvironment.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await policies.moveEnvironment(context.db, context.session.organizationId, input.id, input.direction, actor(context.session)), ok));
    }),
    deleteEnvironment: os.lifecycle.deleteEnvironment.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await policies.deleteEnvironment(context.db, context.session.organizationId, input.id);
        await record(context, { action: "environment.delete", resourceType: "environment", resourceId: input.id, summary: "Deleted an environment from the pipeline" });
        return ok;
      });
    }),
    freezes: os.lifecycle.freezes.handler(({ context, input }) => run(() => policies.listFreezes(context.db, context.session.organizationId, { includePast: input.includePast }))),
    createFreeze: os.lifecycle.createFreeze.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await policies.createFreeze(context.db, context.session.organizationId, { environment: input.environment, startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), reason: input.reason }, actor(context.session));
        await record(context, { action: "freeze.create", resourceType: "freeze", resourceId: out.id, resourceLabel: input.reason, summary: `Created change freeze "${input.reason}" · ${input.environment ?? "every environment"}, until ${input.endsAt}`, after: input, environment: input.environment });
        return out;
      });
    }),
    deleteFreeze: os.lifecycle.deleteFreeze.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await policies.deleteFreeze(context.db, context.session.organizationId, input.id);
        await record(context, { action: "freeze.delete", resourceType: "freeze", resourceId: input.id, summary: "Deleted a change freeze" });
        return ok;
      });
    }),
    chartPolicy: os.lifecycle.chartPolicy.handler(({ context, input }) => run(() => policies.getChartPolicy(context.db, context.session.organizationId, input.chartId))),
    saveChartPolicy: os.lifecycle.saveChartPolicy.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await policies.saveChartPolicy(context.db, context.session.organizationId, input.chartId, input.policy, actor(context.session));
        await record(context, { action: "policy.save", resourceType: "chart", resourceId: input.chartId, summary: "Changed the chart's promotion policy", after: input.policy as Record<string, unknown> });
        return ok;
      });
    }),
    violations: os.lifecycle.violations.handler(({ context }) => run(async () => policies.policyViolations(context.db, context.session.organizationId, undefined, await visibleOf(context)))),
    attention: os.lifecycle.attention.handler(({ context }) => run(async () => policies.attention(context.db, context.session.organizationId, undefined, await visibleOf(context)))),
    evidence: os.lifecycle.evidence.handler(({ context, input }) => run(async () => policies.promotionEvidence(context.db, context.session.organizationId, input.chartId, input.chartVersionId, input.environment, undefined, await visibleOf(context)))),
    check: os.lifecycle.check.handler(({ context, input }) => run(async () => policies.checkRolloutPolicies(context.db, context.session.organizationId, input, await visibleOf(context)))),
  },
  metrics: {
    overview: os.metrics.overview.handler(({ context }) => run(async () => overviewMetrics(context.db, context.session.organizationId, undefined, await visibleOf(context)))),
  },
  fleet: {
    overview: os.fleet.overview.handler(({ context, input }) => run(async () => clusters.fleetOverview(context.db, context.session.organizationId, input, await visibleOf(context)))),
    table: os.fleet.table.handler(({ context, input }) => run(async () => fleetTable.fleetTable(context.db, context.session.organizationId, context.session.userId, input, await visibleOf(context)))),
    addLabel: os.fleet.addLabel.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const out = await fleetTable.addLabel(context.db, context.session.organizationId, input.clusterIds, input.key, input.value);
        await record(context, { action: "cluster.label", resourceType: "cluster", resourceLabel: out.names.length === 1 ? out.names[0] : `${out.names.length} clusters`, summary: `Set label ${input.key}=${input.value} on ${out.updated} cluster${out.updated === 1 ? "" : "s"}`, after: { label: { [input.key]: input.value }, clusters: out.names }, clusterId: input.clusterIds.length === 1 ? input.clusterIds[0] : null });
        return { updated: out.updated };
      });
    }),
  },
  images: {
    list: os.images.list.handler(({ context, input }) => run(() => images.listWatches(context.db, context.session.organizationId, input))),
    create: os.images.create.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => images.createWatch(context.db, context.session.organizationId, input, context.session.name));
    }),
    update: os.images.update.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      const { id, ...patch } = input;
      return run(async () => (await images.updateWatch(context.db, context.session.organizationId, id, patch), ok));
    }),
    delete: os.images.delete.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await images.deleteWatch(context.db, context.session.organizationId, input.id), ok));
    }),
    check: os.images.check.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => images.checkWatch(context.db, context.session.organizationId, context.blobs, context.images, input.id, { actor: context.session.name }));
    }),
    events: os.images.events.handler(({ context, input }) => run(() => images.listEvents(context.db, context.session.organizationId, input.id))),
    rotateWebhookToken: os.images.rotateWebhookToken.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => images.rotateWebhookToken(context.db, context.session.organizationId, input.id));
    }),
  },
  tokens: {
    list: os.tokens.list.handler(({ context }) => run(() => apiTokens.listTokens(context.db, owner(context.session)))),
    create: os.tokens.create.handler(({ context, input }) => {
      requireBrowserSession(context.session);
      return run(async () => {
        const out = await apiTokens.createToken(context.db, owner(context.session), input);
        // The token itself is returned once and never recorded.
        await record(context, { action: "token.create", resourceType: "api_token", resourceId: out.apiToken.id, resourceLabel: input.name, summary: `Created API token ${input.name} (${out.apiToken.level}, ${out.apiToken.scopeText})`, after: { name: input.name, expiresInDays: input.expiresInDays, level: out.apiToken.level, scope: out.apiToken.scope } });
        return out;
      });
    }),
    revoke: os.tokens.revoke.handler(({ context, input }) => {
      requireBrowserSession(context.session);
      return run(async () => {
        await apiTokens.revokeToken(context.db, owner(context.session), input.id);
        await record(context, { action: "token.revoke", resourceType: "api_token", resourceId: input.id, summary: "Revoked an API token" });
        return ok;
      });
    }),
  },
  notifications: {
    events: os.notifications.events.handler(() => notifications.NOTIFY_EVENTS.map((e) => ({ type: e.type, label: e.label }))),
    channels: os.notifications.channels.handler(({ context }) => run(() => notifications.listChannels(context.db, context.session.organizationId))),
    // The From address and host only: never the SMTP user or password.
    smtp: os.notifications.smtp.handler(({ context }) => mail.mailStatus(context.notify.mailer)),
    saveChannel: os.notifications.saveChannel.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => notifications.saveChannel(context.db, context.session.organizationId, input, context.session.name));
    }),
    deleteChannel: os.notifications.deleteChannel.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await notifications.deleteChannel(context.db, context.session.organizationId, input.id), ok));
    }),
    test: os.notifications.test.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => notifications.sendTest(context.db, context.session.organizationId, context.notify, input.id, context.session.name));
    }),
    deliveries: os.notifications.deliveries.handler(({ context }) => run(() => notifications.recentDeliveries(context.db, context.session.organizationId))),
  },
  backup: {
    get: os.backup.get.handler(({ context }) => run(() => backup.getBackup(context.db, context.session.organizationId))),
    save: os.backup.save.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await backup.saveBackup(context.db, context.session.organizationId, input, context.session.name), ok));
    }),
    delete: os.backup.delete.handler(async ({ context }) => {
      await requireCan(context, "settings");
      return run(async () => (await backup.deleteBackup(context.db, context.session.organizationId), ok));
    }),
    run: os.backup.run.handler(async ({ context }) => {
      await requireCan(context, "settings");
      return run(() => backup.runBackup(context.db, context.session.organizationId, context.gitops, context.session.name));
    }),
  },
  secrets: {
    ageKeys: os.secrets.ageKeys.handler(({ context }) => run(() => secrets.listAgeKeys(context.db, context.session.organizationId))),
    addAgeKey: os.secrets.addAgeKey.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await secrets.addAgeKey(context.db, context.session.organizationId, input, context.session.name);
        await record(context, { action: "secrets.age_key_add", resourceType: "age_key", resourceId: out.id, resourceLabel: input.name, summary: `Added age public key ${input.name} for ${input.scope.kind} ${input.scope.value}`, after: { name: input.name, scope: input.scope, recipient: input.recipient } });
        return out;
      });
    }),
    deleteAgeKey: os.secrets.deleteAgeKey.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await secrets.deleteAgeKey(context.db, context.session.organizationId, input.id);
        await record(context, { action: "secrets.age_key_delete", resourceType: "age_key", resourceId: input.id, summary: "Removed an age public key" });
        return ok;
      });
    }),
    stores: os.secrets.stores.handler(({ context }) => run(() => secrets.listStores(context.db, context.session.organizationId))),
    setStore: os.secrets.setStore.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await secrets.setStore(context.db, context.session.organizationId, input, context.session.name);
        await record(context, { action: "secrets.store_set", resourceType: "secret_store", resourceId: out.id, resourceLabel: input.nameTemplate, summary: `Set the External Secrets store for ${input.scope.kind} ${input.scope.value}`, after: input });
        return out;
      });
    }),
    deleteStore: os.secrets.deleteStore.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await secrets.deleteStore(context.db, context.session.organizationId, input.id);
        await record(context, { action: "secrets.store_delete", resourceType: "secret_store", resourceId: input.id, summary: "Removed an External Secrets store reference" });
        return ok;
      });
    }),
    clusters: os.secrets.clusters.handler(({ context }) => run(async () => secrets.listClusterSettings(context.db, context.session.organizationId, await visibleOf(context)))),
    setCluster: os.secrets.setCluster.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      const { clusterId, ...flags } = input;
      return run(async () => {
        await secrets.setClusterSettings(context.db, context.session.organizationId, clusterId, flags, context.session.name);
        await record(context, { action: "cluster.secrets_settings", resourceType: "cluster", resourceId: clusterId, summary: "Changed the cluster's secret opt-ins", after: flags, clusterId });
        return ok;
      });
    }),
    chart: os.secrets.chart.handler(({ context, input }) => run(() => secrets.getChartSecrets(context.db, context.session.organizationId, input.chartId))),
    setChart: os.secrets.setChart.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await secrets.setChartSecretSettings(context.db, context.session.organizationId, input.chartId, input, context.session.name);
        await record(context, { action: "secrets.chart_settings", resourceType: "chart", resourceId: input.chartId, summary: `Changed the chart's secret keys (${input.keys.length}) and editor keys (${input.editors.length})`, after: { keys: input.keys.map((k) => k.key), editors: input.editors.map((e) => e.name) } });
        return ok;
      });
    }),
    target: os.secrets.target.handler(({ context, input }) => run(async () => secrets.scopeTarget(context.db, context.session.organizationId, input.chartId, input.scope, await visibleOf(context)))),
    save: os.secrets.save.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await secrets.saveChartSecret(context.db, context.session.organizationId, input, context.session.name);
        // References and key names only: never the SOPS document (ciphertext).
        await record(context, { action: "secrets.save", resourceType: "chart_secret", resourceId: out.id, resourceLabel: `${input.scope.kind} ${input.scope.value}`, summary: `Saved chart secrets for ${input.scope.kind} ${input.scope.value}`, after: { chartId: input.chartId, scope: input.scope, externalKeys: input.external?.keys ?? null, sops: input.sops === undefined ? "unchanged" : input.sops === null ? "removed" : "replaced" } });
        return out;
      });
    }),
    delete: os.secrets.delete.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await secrets.deleteChartSecret(context.db, context.session.organizationId, input.id);
        await record(context, { action: "secrets.delete", resourceType: "chart_secret", resourceId: input.id, summary: "Deleted a chart secret scope" });
        return ok;
      });
    }),
  },
  automation: {
    overview: os.automation.overview.handler(({ context }) =>
      run(async () => {
        const visible = await visibleOf(context);
        const [jobs, sources, rollouts, log] = await Promise.all([automation.listJobs(context.db, context.session.organizationId), automation.listSourceSync(context.db, context.session.organizationId), automation.automatedRollouts(context.db, context.session.organizationId, visible), automation.recentLog(context.db, context.session.organizationId, undefined, visible)]);
        return { jobs, sources, rollouts, log };
      }),
    ),
    setJob: os.automation.setJob.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await automation.setJobEnabled(context.db, context.session.organizationId, input.name, input.enabled, actor(context.session)), ok));
    }),
    runJob: os.automation.runJob.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await automation.runJobSoon(context.db, input.name, actor(context.session)), ok));
    }),
    rollout: os.automation.rollout.handler(({ context, input }) => run(async () => automation.getRolloutAutomation(context.db, context.session.organizationId, input.ref, await visibleOf(context)))),
    setRollout: os.automation.setRollout.handler(async ({ context, input }) => {
      await requireCan(context, "deliver", { rolloutRef: input.ref });
      return run(async () => (await automation.setRolloutAutomation(context.db, context.session.organizationId, input.ref, input, actor(context.session)), ok));
    }),
    chart: os.automation.chart.handler(({ context, input }) => run(() => automation.getChartAutomation(context.db, context.session.organizationId, input.chartId))),
    setChart: os.automation.setChart.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await automation.setChartAutomation(context.db, context.session.organizationId, input.chartId, input, actor(context.session)), ok));
    }),
    setSource: os.automation.setSource.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await automation.saveSourceSync(context.db, context.session.organizationId, input.sourceId, input, actor(context.session)), ok));
    }),
  },
  search: {
    query: os.search.query.handler(({ context, input }) => run(async () => search.search(context.db, context.session.organizationId, input.query, input.limit, { issueMaxAgeMs: issues.ISSUE_CACHE_FRESH_MS }, await visibleOf(context)))),
  },
  audit: {
    list: os.audit.list.handler(({ context, input }) =>
      run(async () => {
        const { cursor, limit, filter, ...rest } = input;
        const filters = { ...rest, list: filter };
        const visible = await visibleOf(context);
        const [page, facets, counts] = await Promise.all([
          audit.listAudit(context.db, context.session.organizationId, filters, cursor, limit, visible),
          audit.auditFacets(context.db, context.session.organizationId, visible),
          filter ? audit.auditCounts(context.db, context.session.organizationId, filters, visible) : Promise.resolve({}),
        ]);
        return { ...page, facets, counts };
      }),
    ),
    export: os.audit.export.handler(({ context, input }) =>
      run(async () => {
        const { format, filter, ...filters } = input;
        return audit.exportAudit(context.db, context.session.organizationId, { ...filters, list: filter }, format, await visibleOf(context));
      }),
    ),
  },
  rendering: {
    manifests: os.rendering.manifests.handler(({ context, input }) => run(async () => rendering.renderedManifests(context.db, context.session.organizationId, context.renderer, input, await visibleOf(context)))),
    dependencies: os.rendering.dependencies.handler(({ context, input }) => run(() => rendering.chartVersionDependencies(context.db, context.session.organizationId, input.chartVersionId))),
  },
  overview: {
    posture: os.overview.posture.handler(({ context, input }) => run(async () => overview.postureOverview(context.db, context.session.organizationId, { userId: context.session.userId }, { ...input, issueMaxAgeMs: issues.ISSUE_CACHE_FRESH_MS }, undefined, await visibleOf(context)))),
  },
  system: {
    version: os.system.version.handler(() => system.systemVersion()),
  },
  topology: {
    map: os.topology.map.handler(({ context, input }) => run(async () => topology.topologyMap(context.db, context.session.organizationId, input, undefined, await visibleOf(context)))),
  },
  imports: {
    hints: os.imports.hints.handler(({ context, input }) => run(async () => rollouts.importHints(context.db, context.session.organizationId, input.charts, await visibleOf(context)))),
  },
  adoption: {
    // Planning reads the cluster's GitOps repo with the organization's credentials: owners and admins, like the bootstrap preview.
    plan: os.adoption.plan.handler(async ({ context, input }) => {
      await requireCan(context, "plan", { clusterIds: [input.clusterId] });
      return run(() => rollouts.planAdoption(context.db, context.session.organizationId, context.gitops, input));
    }),
    create: os.adoption.create.handler(async ({ context, input }) => {
      await requireCan(context, "plan", { clusterIds: [input.clusterId] });
      return run(async () => {
        const out = await rollouts.createAdoption(context.db, context.session.organizationId, context.gitops, input, actor(context.session));
        await record(context, {
          action: "rollout.create",
          resourceType: "rollout",
          resourceId: out.ref,
          resourceLabel: out.ref,
          clusterId: input.clusterId,
          summary: `Created adoption rollout ${out.ref} for ${input.namespace}/${input.name}`,
          after: { kind: "adopt", clusterId: input.clusterId, namespace: input.namespace, name: input.name, managedBy: input.managedBy },
        });
        return out;
      });
    }),
  },
  keepCurrent: {
    list: os.keepCurrent.list.handler(({ context }) => run(async () => keepCurrent.listKeepCurrent(context.db, context.session.organizationId, undefined, await visibleOf(context)))),
    chart: os.keepCurrent.chart.handler(({ context, input }) => run(async () => keepCurrent.chartKeepCurrent(context.db, context.session.organizationId, input.chartId, await visibleOf(context)))),
    release: os.keepCurrent.release.handler(({ context, input }) => run(async () => keepCurrent.releaseKeepState(context.db, context.session.organizationId, input, await visibleOf(context)))),
    // A policy can make Charthouse approve and start rollouts by itself (Auto-start): owners and admins only.
    save: os.keepCurrent.save.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await keepCurrent.saveKeepCurrent(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, {
          action: "keep_current.save",
          resourceType: "chart",
          resourceId: input.chartId,
          resourceLabel: input.environment,
          environment: input.environment,
          summary: `Keep current for ${input.environment}: ${input.mode === "auto" ? "Auto-start" : input.mode === "propose" ? "Propose" : "Off"}, follow ${input.follow}`,
          before: out.before,
          after: { mode: input.mode, follow: input.follow },
        });
        return { behind: out.behind, target: out.target, clusters: out.clusters };
      });
    }),
    planNow: os.keepCurrent.planNow.handler(async ({ context, input }) => {
      await requireCan(context, "plan", { environment: input.environment });
      return run(async () => {
        const out = await keepCurrent.planKeepCurrent(context.db, context.session.organizationId, input, { kind: "plan-now", text: `${context.session.name} planned the catch-up from the Keep current policy` }, { force: true });
        await record(context, { action: "keep_current.plan_now", resourceType: "chart", resourceId: input.chartId, resourceLabel: input.environment, environment: input.environment, summary: out.ref ? `Planned keep-current catch-up ${out.ref} (${out.version}) for ${input.environment}` : `Keep-current catch-up for ${input.environment}: nothing planned (${out.message})`, after: { ref: out.ref, version: out.version } });
        return out;
      });
    }),
    handOverImages: os.keepCurrent.handOverImages.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await keepCurrent.handOverImages(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, {
          action: input.handOver ? "keep_current.hand_over_images" : "keep_current.return_images",
          resourceType: "cluster",
          resourceId: input.clusterId,
          resourceLabel: out.cluster,
          clusterId: input.clusterId,
          summary: input.handOver ? `Handed the images of ${out.release} on ${out.cluster} over to Charthouse (from ${out.kind === "flux" ? "Flux image automation" : "Argo CD Image Updater"})` : `Gave the images of ${out.release} on ${out.cluster} back to ${out.kind === "flux" ? "Flux image automation" : "Argo CD Image Updater"}`,
          after: { handOver: input.handOver, policies: out.policies },
        });
        return { ok: true as const, policies: out.policies };
      });
    }),
  },
  promotions: {
    board: os.promotions.board.handler(({ context }) => run(async () => promotions.promotionBoard(context.db, context.session.organizationId, undefined, await visibleOf(context)))),
    check: os.promotions.check.handler(({ context, input }) => run(async () => promotions.promotionCheck(context.db, context.session.organizationId, input, undefined, await visibleOf(context)))),
  },
  views: {
    list: os.views.list.handler(async ({ context, input }) => {
      const canManage = await can(context, "settings");
      return run(() => savedViews.listViews(context.db, context.session.organizationId, { userId: context.session.userId, canManage }, input.page));
    }),
    create: os.views.create.handler(async ({ context, input }) => {
      const canManage = await can(context, "settings");
      return run(async () => {
        const out = await savedViews.createView(context.db, context.session.organizationId, { userId: context.session.userId, canManage }, input);
        if (input.shared) await record(context, { action: "view.share", resourceType: "view", resourceId: out.id, resourceLabel: input.name, summary: `Shared the ${input.page} view “${input.name}” with the organization` });
        return out;
      });
    }),
    update: os.views.update.handler(async ({ context, input }) => {
      const canManage = await can(context, "settings");
      return run(async () => {
        const out = await savedViews.updateView(context.db, context.session.organizationId, { userId: context.session.userId, canManage }, input);
        if (input.shared !== undefined) await record(context, { action: input.shared ? "view.share" : "view.unshare", resourceType: "view", resourceId: input.id, resourceLabel: out.name, summary: `${input.shared ? "Shared" : "Stopped sharing"} the ${out.page} view “${out.name}”` });
        return ok;
      });
    }),
    delete: os.views.delete.handler(async ({ context, input }) => {
      const canManage = await can(context, "settings");
      return run(async () => {
        const out = await savedViews.deleteView(context.db, context.session.organizationId, { userId: context.session.userId, canManage }, input.id);
        if (out.shared) await record(context, { action: "view.delete", resourceType: "view", resourceId: input.id, resourceLabel: out.name, summary: `Deleted the shared ${out.page} view “${out.name}”` });
        return ok;
      });
    }),
    setDefault: os.views.setDefault.handler(({ context, input }) => run(async () => (await savedViews.setDefaultView(context.db, context.session.organizationId, context.session.userId, input.page, input.id), ok))),
  },
  issues: {
    list: os.issues.list.handler(({ context, input }) => run(async () => issues.listIssues(context.db, context.session.organizationId, { userId: context.session.userId }, { ...input, list: input.filter }, new Date(), { maxAgeMs: issues.ISSUE_CACHE_FRESH_MS }, await visibleOf(context)))),
    counts: os.issues.counts.handler(({ context }) => run(async () => issues.issueCounts(context.db, context.session.organizationId, new Date(), { maxAgeMs: issues.ISSUE_CACHE_FRESH_MS }, await visibleOf(context)))),
    assign: os.issues.assign.handler(({ context, input }) => run(async () => (await requireCan(context, "plan"), await issues.assignIssue(context.db, context.session.organizationId, input.key, input.userId, actor(context.session)), ok))),
    snooze: os.issues.snooze.handler(({ context, input }) => run(async () => (await requireCan(context, "plan"), await issues.snoozeIssue(context.db, context.session.organizationId, input.key, new Date(input.until), input.note ?? null, actor(context.session)), ok))),
    acknowledge: os.issues.acknowledge.handler(({ context, input }) => run(async () => (await requireCan(context, "plan"), await issues.acknowledgeIssue(context.db, context.session.organizationId, input.key, input.note ?? null, actor(context.session)), ok))),
    reopen: os.issues.reopen.handler(({ context, input }) => run(async () => (await requireCan(context, "plan"), await issues.reopenIssue(context.db, context.session.organizationId, input.key, actor(context.session)), ok))),
  },
  relations: {
    blastRadius: os.relations.blastRadius.handler(({ context, input }) => run(async () => blastRadius.blastRadius(context.db, context.session.organizationId, input, await visibleOf(context)))),
    releaseTree: os.relations.releaseTree.handler(({ context, input }) => run(async () => resourceTree.getReleaseTree(context.db, context.session.organizationId, input, await visibleOf(context)))),
  },
  drift: {
    // Reads: every signed-in member, over the clusters they see. Actions: "plan" on the release's cluster (Operator
    // and up); a restore's approval still needs an Approver. Settings: "clusters" (Admin) on the cluster, or
    // organization-wide for an environment's defaults.
    list: os.drift.list.handler(({ context, input }) => run(async () => releaseDrift.listDrift(context.db, context.session.organizationId, input.filter, await visibleOf(context), await releaseDrift.planGates(context.db, context.session.organizationId, await subjectOf(context))))),
    get: os.drift.get.handler(({ context, input }) => run(async () => releaseDrift.getDrift(context.db, context.session.organizationId, input, await visibleOf(context), await releaseDrift.planGates(context.db, context.session.organizationId, await subjectOf(context))))),
    counts: os.drift.counts.handler(({ context }) => run(async () => releaseDrift.driftCounts(context.db, context.session.organizationId, await visibleOf(context)))),
    restore: os.drift.restore.handler(async ({ context, input }) => {
      const visible = await run(() => visibleOf(context));
      await run(() => releaseDrift.getDrift(context.db, context.session.organizationId, input, visible));
      await requireCan(context, "plan", { clusterIds: [input.clusterId] });
      return run(() => releaseDrift.restoreDrift(context.db, context.session.organizationId, input, { actor: auditActor(context), id: context.session.userId, name: context.session.name, context: auditContext(context) }, visible, authorizeOn(context, "plan")));
    }),
    accept: os.drift.accept.handler(async ({ context, input }) => {
      const visible = await run(() => visibleOf(context));
      await run(() => releaseDrift.getDrift(context.db, context.session.organizationId, input, visible));
      await requireCan(context, "plan", { clusterIds: [input.clusterId] });
      return run(async () => ({ ok: true as const, ...(await releaseDrift.acceptDrift(context.db, context.session.organizationId, input, { actor: auditActor(context), id: context.session.userId, name: context.session.name, context: auditContext(context) }, context.gitops, visible, authorizeOn(context, "plan"))) }));
    }),
    snooze: os.drift.snooze.handler(async ({ context, input }) => {
      const visible = await run(() => visibleOf(context));
      await run(() => releaseDrift.getDrift(context.db, context.session.organizationId, input, visible));
      await requireCan(context, "plan", { clusterIds: [input.clusterId] });
      return run(() => releaseDrift.snoozeDrift(context.db, context.session.organizationId, { ...input, until: new Date(input.until) }, { actor: auditActor(context), id: context.session.userId, name: context.session.name, context: auditContext(context) }, visible));
    }),
    settings: os.drift.settings.handler(({ context, input }) =>
      run(async () => {
        const scope = input.kind === "cluster" ? { clusterIds: [input.clusterId] } : { environment: input.environment };
        const check = await access.checkSubject(context.db, context.session.organizationId, await subjectOf(context), "clusters", scope).catch(() => null);
        return releaseDrift.getDriftSettings(context.db, context.session.organizationId, input, check?.allowed ? { allowed: true, reason: null } : { allowed: false, reason: check ? `${check.summary}: needs Admin (cluster changes)` : "Needs Admin (cluster changes)" }, await visibleOf(context));
      }),
    ),
    updateSettings: os.drift.updateSettings.handler(async ({ context, input }) => {
      const visible = await run(() => visibleOf(context));
      if (input.scope.kind === "cluster") await requireCan(context, "clusters", { clusterIds: [input.scope.clusterId] });
      else await requireCan(context, "clusters", { environment: input.scope.environment });
      return run(async () => {
        const { scope, ...change } = input;
        await releaseDrift.updateDriftSettings(context.db, context.session.organizationId, scope, change, { actor: auditActor(context), id: context.session.userId, name: context.session.name, context: auditContext(context) }, visible);
        return releaseDrift.getDriftSettings(context.db, context.session.organizationId, scope, { allowed: true, reason: null }, visible);
      });
    }),
  },
  signatures: {
    policy: os.signatures.policy.handler(({ context }) => run(async () => signatures.trustPolicy(context.db, context.session.organizationId, context.security ?? null, await settingsEdit(context)))),
    saveSigner: os.signatures.saveSigner.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await signatures.saveSigner(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, {
          action: out.before ? "signature.signer.updated" : "signature.signer.created",
          resourceType: "signature_signer",
          resourceId: out.id,
          resourceLabel: out.after.name,
          summary: `${out.before ? "Changed" : "Added"} trusted signer ${out.after.name} (${out.after.kind === "keyless" ? `keyless: ${out.after.issuer} · ${out.after.identity}${out.after.identityMatch === "regexp" ? " (regexp)" : ""}` : `key ${out.after.keyRef}`}; ${out.after.trustedFor})`,
          before: out.before,
          after: out.after,
        });
        return { id: out.id };
      });
    }),
    deleteSigner: os.signatures.deleteSigner.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const gone = await signatures.deleteSigner(context.db, context.session.organizationId, input.id);
        await record(context, { action: "signature.signer.deleted", resourceType: "signature_signer", resourceId: input.id, resourceLabel: gone.name, summary: `Removed trusted signer ${gone.name}`, before: gone });
        return ok;
      });
    }),
    previewRequirement: os.signatures.previewRequirement.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => signatures.previewRequirement(context.db, context.session.organizationId, input));
    }),
    saveRequirement: os.signatures.saveRequirement.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await signatures.saveRequirement(context.db, context.session.organizationId, input, actor(context.session));
        const say = (r: { images: string; charts: string; attestations: string }) => `images ${r.images}, charts ${r.charts}, attestations ${r.attestations}`;
        await record(context, {
          action: "signature.requirement.updated",
          resourceType: "signature_requirement",
          resourceId: input.environment,
          resourceLabel: input.environment,
          environment: input.environment,
          summary: `Set ${input.environment}'s signature requirement: ${say(out.after)}${out.before ? ` (was ${say(out.before)})` : ""}`,
          before: out.before,
          after: out.after,
        });
        return ok;
      });
    }),
    image: os.signatures.image.handler(({ context, input }) => run(async () => signatures.imageSignature(context.db, context.session.organizationId, input.digest, await visibleOf(context)))),
    recheck: os.signatures.recheck.handler(async ({ context, input }) => {
      // Security decisions on a cluster that runs it (or organization-wide for an image only the catalog has).
      const running = await run(() => signatures.clustersRunning(context.db, context.session.organizationId, input.digest));
      await requireCan(context, "security", running.length ? { clusterIds: running } : {});
      return run(async () => signatures.recheck(context.db, context.session.organizationId, context.security ?? null, input.digest, await visibleOf(context)));
    }),
    requestException: os.signatures.requestException.handler(async ({ context, input }) => {
      await requireCan(context, "security", { environment: input.environment });
      return run(async () => {
        const out = await signatures.requestException(context.db, context.session.organizationId, input, actor(context.session), await visibleOf(context));
        await record(context, {
          action: "signature.exception.requested",
          resourceType: "exception",
          resourceId: out.id,
          resourceLabel: `${out.display} · ${input.environment}`,
          environment: input.environment,
          summary: `Asked to let ${out.display} through ${input.environment}'s signature requirement for ${input.days} days: ${input.reason}`,
          after: { digest: input.digest, environment: input.environment, reason: input.reason, expiresAt: out.expiresAt.toISOString(), status: "pending_approval" },
        });
        return { id: out.id };
      });
    }),
    approveException: os.signatures.approveException.handler(async ({ context, input }) => {
      const target = await run(() => signatures.exceptionTarget(context.db, context.session.organizationId, input.id));
      // Approver, Admin or Owner on that environment; the domain refuses the requester and API tokens.
      await requireCan(context, "security", { environment: target.environment, securityApproval: true });
      return run(async () => {
        const row = await signatures.approveException(context.db, context.session.organizationId, input.id, actor(context.session), { viaToken: context.session.via === "token" });
        await record(context, {
          action: "signature.exception.approved",
          resourceType: "exception",
          resourceId: input.id,
          resourceLabel: `${row.image} · ${row.environment}`,
          environment: row.environment,
          summary: `Approved the signature exception for ${row.image} in ${row.environment} (asked by ${row.requestedByName}), until ${row.expiresAt.toISOString().slice(0, 10)}`,
          after: { approvedBy: context.session.name, expiresAt: row.expiresAt.toISOString() },
        });
        return ok;
      });
    }),
    revokeException: os.signatures.revokeException.handler(async ({ context, input }) => {
      const target = await run(() => signatures.exceptionTarget(context.db, context.session.organizationId, input.id));
      await requireCan(context, "security", { environment: target.environment });
      return run(async () => {
        const row = await signatures.revokeException(context.db, context.session.organizationId, input.id, input.note, actor(context.session));
        await record(context, { action: "signature.exception.revoked", resourceType: "exception", resourceId: input.id, resourceLabel: `${row.image} · ${row.environment}`, environment: row.environment, summary: `Revoked the signature exception for ${row.image} in ${row.environment}: ${input.note}` });
        return ok;
      });
    }),
    recheckRollout: os.signatures.recheckRollout.handler(async ({ context, input }) => {
      await requireCan(context, "plan", { rolloutRef: input.ref });
      return run(async () => signatures.recheckRollout(context.db, context.session.organizationId, context.security, input.ref, await visibleOf(context)));
    }),
    admissionOverview: os.signatures.admissionOverview.handler(({ context }) => run(async () => signatures.admissionOverview(context.db, context.session.organizationId, await settingsEdit(context), await visibleOf(context)))),
    admissionPreview: os.signatures.admissionPreview.handler(({ context, input }) => run(async () => signatures.admissionPreview(context.db, context.session.organizationId, input, await visibleOf(context)))),
    admissionSet: os.signatures.admissionSet.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await signatures.setAdmission(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, {
          action: "signature.admission.updated",
          resourceType: "cluster",
          resourceId: out.cluster.id,
          resourceLabel: out.cluster.name,
          clusterId: out.cluster.id,
          environment: out.cluster.environment,
          summary: `Set ${out.cluster.name}'s signature admission policy to ${input.engine}, ${input.mode}${out.before ? ` (was ${out.before.engine}, ${out.before.mode})` : ""}`,
          before: out.before,
          after: { engine: input.engine, mode: input.mode },
        });
        return out.view;
      });
    }),
    admissionDeliver: os.signatures.admissionDeliver.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await signatures.deliverAdmission(context.db, context.session.organizationId, context.gitops, input.clusterId, actor(context.session));
        await record(context, { action: "signature.admission.delivered", resourceType: "cluster", resourceId: out.cluster.id, resourceLabel: out.cluster.name, clusterId: out.cluster.id, environment: out.cluster.environment, summary: `Delivered the signature admission policy to ${out.cluster.name}: ${out.summary}` });
        return out.view;
      });
    }),
    admissionSetOptIn: os.signatures.admissionSetOptIn.handler(async ({ context, input }) => {
      // Like direct apply: it lets the agent change cluster-scoped admission objects. Owners and admins, signed in.
      await requireCan(context, "clusters");
      if (context.session.via === "token") throw new ORPCError("FORBIDDEN", { status: 403, message: "Change the admission policies opt-in while signed in, not with an API token" });
      return run(async () => {
        const out = await signatures.setAdmissionOptIn(context.db, context.session.organizationId, input.clusterId, input.on, actor(context.session));
        await record(context, { action: input.on ? "cluster.opt_in" : "cluster.opt_out", resourceType: "cluster", resourceId: out.cluster.id, resourceLabel: out.cluster.name, clusterId: out.cluster.id, summary: `${input.on ? "Turned on" : "Turned off"} admission policies for ${out.cluster.name}` });
        return out.view;
      });
    }),
  },
  exceptions: {
    list: os.exceptions.list.handler(({ context, input }) => run(async () => exceptions.listAllExceptions(context.db, context.session.organizationId, input, undefined, await visibleOf(context)))),
    get: os.exceptions.get.handler(({ context, input }) => run(async () => exceptions.getException(context.db, context.session.organizationId, input.id, { id: context.session.userId, viaToken: context.session.via === "token" }, undefined, await visibleOf(context)))),
    accept: os.exceptions.accept.handler(async ({ context, input }) => {
      // Chart-wide (every cluster): Approver, Admin or Owner organization-wide, or Operators when the policy lets
      // members. One release or object: security decisions on its cluster (Operators within their own scope).
      await requireCan(context, "security", input.scope === "chart" ? {} : { clusterIds: input.release ? [input.release.clusterId] : [] });
      return run(async () => {
        const out = await exceptions.accept(context.db, context.session.organizationId, input, actor(context.session), { viaToken: context.session.via === "token" });
        const where = input.scope === "chart" ? `chart ${input.chart}` : `${input.release?.name}${input.object ? ` ${input.object.kind}/${input.object.name}` : ""}`;
        await record(context, {
          action: "misconfig.accepted",
          resourceType: "exception",
          resourceId: out.id,
          resourceLabel: `${input.rule} · ${where}`,
          clusterId: input.release?.clusterId ?? null,
          summary: `Accepted ${input.rule} on ${where} (${input.scope} scope)${out.status === "pending_approval" ? ", waiting for a second approver" : out.soloOwner ? " as the organization's only member (solo-owner acceptance)" : ""}: ${input.reason}`,
          after: { id: out.id, rule: input.rule, scope: input.scope, reasonKind: input.reasonKind, reason: input.reason, days: input.days ?? null, expiresAt: input.expiresAt ?? null, status: out.status, ...(out.soloOwner ? { soloOwner: true } : {}) },
        });
        return out;
      });
    }),
    approve: os.exceptions.approve.handler(async ({ context, input }) => {
      // A second approval: Approver, Admin or Owner (never an Operator, whatever the policy), on the acceptance's cluster or organization-wide.
      const target = await run(() => exceptions.targetOf(context.db, context.session.organizationId, input.id));
      await requireCan(context, "security", target.scope === "chart" || !target.clusterId ? { securityApproval: true } : { clusterIds: [target.clusterId], securityApproval: true });
      return run(async () => {
        const out = await exceptions.approve(context.db, context.session.organizationId, input.id, actor(context.session), { viaToken: context.session.via === "token" });
        await record(context, {
          action: out.renewal ? "misconfig.acceptance.renewed" : "misconfig.acceptance.approved",
          resourceType: "exception",
          resourceId: input.id,
          resourceLabel: exceptions.auditLabel(out.row),
          environment: out.row.environment,
          summary: `${out.renewal ? "Approved the renewal of" : "Approved"} the acceptance of ${exceptions.auditLabel(out.row)}${out.soloOwner ? " as the organization's only member (solo-owner approval)" : ""}`,
          after: { approvedBy: context.session.name, expiresAt: out.row.expiresAt.toISOString(), ...(out.soloOwner ? { soloOwner: true } : {}) },
        });
        return { status: out.status, soloOwner: out.soloOwner };
      });
    }),
    renew: os.exceptions.renew.handler(async ({ context, input }) => {
      const target = await run(() => exceptions.targetOf(context.db, context.session.organizationId, input.id));
      await requireCan(context, "security", target.scope === "chart" || !target.clusterId ? {} : { clusterIds: [target.clusterId] });
      return run(async () => {
        const { id, ...rest } = input;
        const out = await exceptions.renew(context.db, context.session.organizationId, id, rest, actor(context.session), { viaToken: context.session.via === "token" });
        await record(context, {
          action: "misconfig.acceptance.renewed",
          resourceType: "exception",
          resourceId: id,
          resourceLabel: exceptions.auditLabel(out.row),
          environment: out.row.environment,
          summary: `${out.pendingApproval ? "Asked to renew" : "Renewed"} the acceptance of ${exceptions.auditLabel(out.row)}${out.pendingApproval ? " (waiting for a second approver)" : ""}: ${input.reason}`,
          after: { reasonKind: input.reasonKind, reason: input.reason, days: input.days ?? null, expiresAt: input.expiresAt ?? null, pendingApproval: out.pendingApproval },
        });
        return { status: out.status, pendingApproval: out.pendingApproval };
      });
    }),
    revoke: os.exceptions.revoke.handler(async ({ context, input }) => {
      const target = await run(() => exceptions.targetOf(context.db, context.session.organizationId, input.id));
      await requireCan(context, "security", target.scope === "chart" || !target.clusterId ? {} : { clusterIds: [target.clusterId] });
      return run(async () => {
        const row = await exceptions.revoke(context.db, context.session.organizationId, input.id, input.note, actor(context.session));
        await record(context, { action: "misconfig.acceptance.revoked", resourceType: "exception", resourceId: input.id, resourceLabel: exceptions.auditLabel(row), environment: row.environment, summary: `Revoked the acceptance of ${exceptions.auditLabel(row)}: ${input.note}`, before: { reason: row.reason, expiresAt: row.expiresAt.toISOString() } });
        return ok;
      });
    }),
    policy: os.exceptions.policy.handler(({ context }) => run(() => exceptions.getPolicy(context.db, context.session.organizationId))),
    savePolicy: os.exceptions.savePolicy.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await exceptions.savePolicy(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, { action: "exceptions.policy_save", resourceType: "organization", resourceId: context.session.organizationId, summary: `Saved the exceptions policy: High and critical ${input.maxDaysHigh} days, others ${input.maxDaysOther} days, second approver ${input.secondApprover.replace(/_/g, " ")}, chart-wide by ${input.chartScope}`, after: input });
        return ok;
      });
    }),
  },
  security: {
    version: os.security.version.handler(({ context, input }) => run(async () => scanning.versionSecurity(context.db, context.session.organizationId, input, await visibleOf(context)))),
    diff: os.security.diff.handler(({ context, input }) => run(() => scanning.compareVersions(context.db, context.session.organizationId, input))),
    rescan: os.security.rescan.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await scanning.requestScan(context.db, context.session.organizationId, input.chartVersionId, actor(context.session));
        await record(context, { action: "security.rescan", resourceType: "chart_version", resourceId: input.chartVersionId, summary: "Requested a vulnerability rescan" });
        // Bring the scan job forward; without jobs registered (tests, JOBS=off) the queued scan waits.
        await automation.runJobSoon(context.db, scanning.SCAN_JOB, actor(context.session)).catch(() => {});
        return ok;
      });
    }),
    fleet: os.security.fleet.handler(({ context, input }) => run(async () => scanning.fleetVulnerabilities(context.db, context.session.organizationId, { ...input, list: input.filter }, await visibleOf(context)))),
    images: os.security.images.handler(({ context, input }) => run(async () => imageInventory.imageInventory(context.db, context.session.organizationId, { clusterId: input.clusterId, list: input.filter }, await visibleOf(context)))),
    misconfigurations: os.security.misconfigurations.handler(({ context, input }) => run(async () => misconfigRollup.misconfigurationRollup(context.db, context.session.organizationId, { view: input.view, list: input.filter }, undefined, await visibleOf(context)))),
    markNotAffected: os.security.markNotAffected.handler(async ({ context, input }) => {
      await requireCan(context, "security", { securityApproval: true });
      return run(async () => {
        const out = await scanning.markNotAffected(context.db, context.session.organizationId, input, actor(context.session));
        const scope = input.scope === "chart" ? `chart ${input.chartId}` : `image ${input.image}`;
        await record(context, { action: "security.not_affected", resourceType: "vulnerability", resourceId: input.cve, resourceLabel: input.cve, summary: `Marked ${input.cve} not affected for ${scope}: ${input.reason}`, after: { id: out.id, scope: input.scope, chartId: input.chartId ?? null, image: input.image ?? null, reason: input.reason } });
        return out;
      });
    }),
    revokeNotAffected: os.security.revokeNotAffected.handler(async ({ context, input }) => {
      await requireCan(context, "security", { securityApproval: true });
      return run(async () => {
        await scanning.revokeNotAffected(context.db, context.session.organizationId, input.id, actor(context.session));
        await record(context, { action: "security.not_affected_revoke", resourceType: "vulnerability", resourceId: input.id, summary: "Revoked a not-affected decision", before: { id: input.id } });
        return ok;
      });
    }),
    exceptions: os.security.exceptions.handler(({ context, input }) => run(() => scanning.listExceptions(context.db, context.session.organizationId, input))),
    policies: os.security.policies.handler(({ context }) => run(() => scanning.listScanPolicies(context.db, context.session.organizationId))),
    savePolicy: os.security.savePolicy.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await scanning.saveScanPolicy(context.db, context.session.organizationId, input, actor(context.session));
        await record(context, { action: "security.policy_save", resourceType: "environment", resourceId: input.environment, resourceLabel: input.environment, environment: input.environment, summary: `Saved the vulnerability policy for ${input.environment}`, after: input });
        return ok;
      });
    }),
    deletePolicy: os.security.deletePolicy.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await scanning.deleteScanPolicy(context.db, context.session.organizationId, input.environment);
        await record(context, { action: "security.policy_delete", resourceType: "environment", resourceId: input.environment, resourceLabel: input.environment, environment: input.environment, summary: `Removed the vulnerability policy for ${input.environment}` });
        return ok;
      });
    }),
    feeds: os.security.feeds.handler(({ context }) => run(async () => ({ scanner: { configured: !!context.security?.scanner?.url }, feeds: await scanning.listFeeds(context.db) }))),
    refreshFeeds: os.security.refreshFeeds.handler(async ({ context }) => {
      await requireCan(context, "settings");
      return run(async () => (await automation.runJobSoon(context.db, scanning.FEEDS_JOB, actor(context.session)), ok));
    }),
  },
  setup: {
    status: os.setup.status.handler(({ context }) => run(() => setup.setupStatus(context.db, context.session.organizationId, context.gitops, { signingEnabled: !!context.signing?.enabled, signingStatus: context.signingStatus ?? null }))),
    saveChoices: os.setup.saveChoices.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        const out = await setup.saveChoices(context.db, context.session.organizationId, input, context.session.name);
        await record(context, { action: "setup.choices", resourceType: "organization", resourceId: context.session.organizationId, summary: `Delivery: ${out.drivers.join(", ")}; team size: ${out.teamSize}${input.environmentTemplate ? "; added the dev → staging → prod stages" : ""}`, after: { ...input } });
        return out;
      });
    }),
    registerCluster: os.setup.registerCluster.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const orgId = context.session.organizationId;
        const created = await clusters.createCluster(context.db, orgId, { name: input.name, environment: input.environment, driver: input.driver, ...(input.argocd ? { argocd: input.argocd } : {}) });
        if ((input.driver === "flux" || input.driver === "argocd") && input.repoId) await gitops.setClusterRepo(context.db, orgId, created.id, input.repoId);
        const added = input.environment ? await policies.ensureEnvironments(context.db, orgId, [input.environment], context.session.name) : [];
        await record(context, { action: "cluster.register", resourceType: "cluster", resourceId: created.id, resourceLabel: input.name, clusterId: created.id, environment: input.environment ?? null, summary: `Registered ${input.name} (${input.driver}) from setup${added.length ? `; added the ${added[0]} stage` : ""}`, after: { name: input.name, driver: input.driver, environment: input.environment ?? null } });
        return { id: created.id, environmentAdded: added.length > 0 };
      });
    }),
    agentInstall: os.setup.agentInstall.handler(({ context, input }) =>
      run(async () => {
        const deps = context.agentInstall ?? NO_AGENT_INSTALL;
        const orgId = context.session.organizationId;
        const [summary, pending] = await Promise.all([agentInstall.agentInstallSummary(context.db, orgId, input.clusterId, deps, await visibleOf(context)), agentInstall.pendingBootstrap(context.db, orgId, [input.clusterId])]);
        const until = pending.map((p) => p.expiresAt.getTime()).sort((a, b) => b - a)[0];
        return { ...summary, pendingUntil: until ? new Date(until).toISOString() : null };
      }),
    ),
    saveInstallSettings: os.setup.saveInstallSettings.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const { clusterId, ...changes } = input;
        const out = await agentInstall.saveInstallSettings(context.db, context.session.organizationId, clusterId, changes, context.session.name);
        await record(context, { action: "cluster.install_settings", resourceType: "cluster", resourceId: clusterId, clusterId, summary: "Changed what the agent install includes", after: { ...changes } });
        return out;
      });
    }),
    mintAgentInstall: os.setup.mintAgentInstall.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const deps = context.agentInstall ?? NO_AGENT_INSTALL;
        const orgId = context.session.organizationId;
        const minted = await agentInstall.mintBootstrapToken(context.db, orgId, input.clusterId, context.session.name);
        const url = `${deps.hubUrl.replace(/\/$/, "")}/api/agent/install/${minted.clusterId}.yaml?token=${minted.token}`;
        const valuesYaml = await agentInstall.agentValues(context.db, orgId, input.clusterId, deps, minted.token);
        // The token itself is never logged.
        await record(context, { action: "cluster.agent_install", resourceType: "cluster", resourceId: minted.clusterId, resourceLabel: minted.clusterName, clusterId: minted.clusterId, summary: `Generated an agent install for ${minted.clusterName} (one-time token, valid until ${minted.expiresAt.toISOString()})` });
        return { token: minted.token, expiresAt: minted.expiresAt.toISOString(), url, applyCommand: `kubectl apply -f "${url}"`, valuesYaml, clusterName: minted.clusterName };
      });
    }),
    existingReleases: os.setup.existingReleases.handler(({ context, input }) => run(async () => setup.existingReleases(context.db, context.session.organizationId, input.clusterId, await visibleOf(context)))),
    skip: os.setup.skip.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await setup.skipStep(context.db, context.session.organizationId, input.step, input.skipped), ok));
    }),
    dismiss: os.setup.dismiss.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => (await setup.dismissSetup(context.db, context.session.organizationId, input.dismissed, context.session.name), ok));
    }),
    saveGithubAppId: os.setup.saveGithubAppId.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(async () => {
        await githubApp.saveAppId(context.db, context.session.organizationId, { appId: input.appId }, context.session.name);
        await record(context, { action: "github_app.app_id", resourceType: "github_app", resourceId: input.appId, summary: `Saved GitHub App ID ${input.appId}`, after: { appId: input.appId } });
        return ok;
      });
    }),
    githubAppChecks: os.setup.githubAppChecks.handler(async ({ context, input }) => {
      await requireCan(context, "settings");
      return run(() => setupGithubAppChecks(context, input.repoUrl));
    }),
    bootstrapPreview: os.setup.bootstrapPreview.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(() => setup.previewBootstrap(context.db, context.session.organizationId, context.gitops, input.clusterId, { namespaces: input.namespaces }));
    }),
    bootstrapOpen: os.setup.bootstrapOpen.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const out = await setup.openBootstrap(context.db, context.session.organizationId, context.gitops, input.clusterId, { namespaces: input.namespaces }, context.session.name);
        await record(context, { action: "cluster.bootstrap", resourceType: "cluster", resourceId: input.clusterId, clusterId: input.clusterId, summary: out.changed ? `Proposed the bootstrap on ${out.branch}${out.prUrl ? ` (${out.prUrl})` : ""}` : "Bootstrap already on the base branch", after: { branch: out.branch, prUrl: out.prUrl, files: out.files, namespaces: input.namespaces } });
        const { readyCommand: _r, rootLine: _l, applyCommand: _a, ...state } = out;
        return state;
      });
    }),
    bootstrapRefresh: os.setup.bootstrapRefresh.handler(({ context, input }) => run(async () => setup.refreshBootstrap(context.db, context.session.organizationId, context.gitops, input.clusterId, await visibleOf(context)))),
    bootstrapConfirm: os.setup.bootstrapConfirm.handler(async ({ context, input }) => {
      await requireCan(context, "clusters");
      return run(async () => {
        const out = await setup.confirmBootstrap(context.db, context.session.organizationId, input.clusterId, input.what, context.session.name);
        await record(context, { action: "cluster.bootstrap_confirm", resourceType: "cluster", resourceId: input.clusterId, clusterId: input.clusterId, summary: input.what === "merged" ? "Confirmed the bootstrap pull request is merged" : "Confirmed the bootstrap is Ready in the cluster" });
        return out;
      });
    }),
  },
  access: {
    me: os.access.me.handler(({ context }) => run(async () => ({ ...(await access.viewerAccess(context.db, context.session.organizationId, await subjectOf(context))), viaToken: context.session.via === "token" }))),
    // Owners and admins see everyone; others check themselves and their own tokens.
    subjects: os.access.subjects.handler(({ context }) => run(async () => access.checkSubjects(context.db, context.session.organizationId, { userId: context.session.userId, seeAll: await can(context, "settings") }))),
    check: os.access.check.handler(({ context, input }) =>
      run(async () => {
        const orgId = context.session.organizationId;
        const who = await access.subjectById(context.db, orgId, input.subject.kind === "user" ? { kind: "user", userId: input.subject.userId } : { kind: "token", tokenId: input.subject.tokenId });
        if (who.userId !== context.session.userId && !(await can(context, "settings"))) throw new DomainError("FORBIDDEN", "Checking someone else's access is for owners and admins; you can check yourself and your own tokens");
        return access.checkSubject(context.db, orgId, who.subject, input.action, input.target ?? {}, who.userId);
      }),
    ),
    teams: os.access.teams.handler(({ context }) => run(() => access.listTeams(context.db, context.session.organizationId))),
    createTeam: os.access.createTeam.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.createTeam(context.db, context.session.organizationId, input, context.session.name);
        await record(context, { action: "team.create", resourceType: "team", resourceId: out.id, resourceLabel: out.name, summary: `Created team ${out.name}`, after: { name: out.name, description: input.description ?? null } });
        return { id: out.id };
      });
    }),
    deleteTeam: os.access.deleteTeam.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.deleteTeam(context.db, context.session.organizationId, input.id);
        await record(context, { action: "team.delete", resourceType: "team", resourceId: input.id, resourceLabel: out.name, summary: `Deleted team ${out.name} (${out.members} ${out.members === 1 ? "member" : "members"} and ${out.bindings} ${out.bindings === 1 ? "grant" : "grants"} with it)`, before: { name: out.name, members: out.members, bindings: out.bindings } });
        return ok;
      });
    }),
    addTeamMember: os.access.addTeamMember.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.addTeamMember(context.db, context.session.organizationId, input.teamId, input.userId);
        await record(context, { action: "team.member_add", resourceType: "team", resourceId: input.teamId, resourceLabel: out.team, summary: `Added ${out.person} to team ${out.team}`, after: { userId: input.userId } });
        return ok;
      });
    }),
    removeTeamMember: os.access.removeTeamMember.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.removeTeamMember(context.db, context.session.organizationId, input.teamId, input.userId);
        await record(context, { action: "team.member_remove", resourceType: "team", resourceId: input.teamId, resourceLabel: out.team, summary: `Removed ${out.person} from team ${out.team}${out.source === "sso" ? " (added by SSO; their next SSO sign-in adds them back while the group still maps here)" : ""}`, before: { userId: input.userId, source: out.source } });
        return ok;
      });
    }),
    bindings: os.access.bindings.handler(({ context }) => run(() => access.listBindings(context.db, context.session.organizationId))),
    createBinding: os.access.createBinding.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.createBinding(context.db, context.session.organizationId, input, context.session.name);
        await record(context, { action: "access.grant", resourceType: "role_binding", resourceId: out.id, resourceLabel: out.who, summary: `Gave ${out.who} ${out.role}${input.securityOnly ? " (security decisions only)" : ""} on ${out.scopeText}`, after: { teamId: input.teamId ?? null, userId: input.userId ?? null, role: out.role, scope: out.scope, securityOnly: input.securityOnly } });
        return { id: out.id };
      });
    }),
    deleteBinding: os.access.deleteBinding.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.deleteBinding(context.db, context.session.organizationId, input.id);
        await record(context, { action: "access.revoke", resourceType: "role_binding", resourceId: input.id, resourceLabel: out.who, summary: `Removed ${out.who}'s ${out.role} on ${out.scopeText}`, before: { role: out.role, scope: out.scopeText } });
        return ok;
      });
    }),
    ssoMappings: os.access.ssoMappings.handler(({ context }) => run(async () => ({ configured: !!context.sso?.configured, claim: context.sso?.claim ?? "groups", mappings: await access.listSsoMappings(context.db, context.session.organizationId) }))),
    createSsoMapping: os.access.createSsoMapping.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.createSsoMapping(context.db, context.session.organizationId, input, context.session.name);
        await record(context, { action: "sso_mapping.create", resourceType: "sso_mapping", resourceId: out.id, resourceLabel: out.group, summary: `Mapped SSO group ${out.group} to team ${out.team}`, after: { group: out.group, teamId: input.teamId } });
        return { id: out.id };
      });
    }),
    deleteSsoMapping: os.access.deleteSsoMapping.handler(async ({ context, input }) => {
      await requirePeople(context);
      return run(async () => {
        const out = await access.deleteSsoMapping(context.db, context.session.organizationId, input.id);
        await record(context, { action: "sso_mapping.delete", resourceType: "sso_mapping", resourceId: input.id, resourceLabel: out.group, summary: `Unmapped SSO group ${out.group} from team ${out.team} (memberships it added end at each person's next SSO sign-in)`, before: { group: out.group, team: out.team } });
        return ok;
      });
    }),
  },
});

export type AppRouter = typeof appRouter;

/** The GitHub App's live checks for the setup wizard: App ID, key file, and the token mint (the write test). */
async function setupGithubAppChecks(context: RpcContext & { session: SessionInfo & { organizationId: string } }, repoUrl?: string) {
  const orgId = context.session.organizationId;
  const source = context.gitops.githubAppSource;
  if (!source) {
    const fixed = await gitops.resolveGithubApp(context.gitops, orgId);
    const status = { appId: fixed?.appId ?? null, appIdFrom: fixed ? ("env" as const) : null, slug: null, htmlUrl: null, installUrl: null, key: { state: fixed ? ("ok" as const) : ("missing" as const), path: "", message: fixed ? "Key loaded" : "No GitHub App on this API" }, configured: !!fixed };
    return { status, checks: [{ id: "app", label: "GitHub App configured", status: fixed ? ("passed" as const) : ("failed" as const), message: status.key.message }] };
  }
  const status = await githubApp.githubAppStatus(context.db, orgId, source);
  type Check = { id: string; label: string; status: "passed" | "failed" | "waiting"; message: string };
  const checks: Check[] = [
    { id: "app-id", label: "App ID saved (not a secret)", status: status.appId ? "passed" : "failed", message: status.appId ? `App ID ${status.appId}${status.appIdFrom === "env" ? " (GITHUB_APP_ID on the API)" : ""}` : "Not saved yet" },
    { id: "key", label: `API can read the key at ${status.key.path}`, status: status.key.state === "ok" ? "passed" : status.key.state === "missing" ? "waiting" : "failed", message: status.key.message },
  ];
  let mint: Check = { id: "mint", label: "Mint a token for the installed repo with contents: write", status: "waiting", message: "After the App ID and the key" };
  if (status.configured) {
    const url = repoUrl?.trim() || (await gitops.listRepos(context.db, orgId)).find((r) => r.provider === "github" && r.auth === "app")?.url;
    if (!url) mint = { ...mint, message: "Enter the GitOps repo you installed the App on" };
    else {
      const r = await gitops.checkGithubAppMint(context.db, orgId, context.gitops, { url });
      mint = { ...mint, status: r.ok ? "passed" : "failed", message: r.message };
    }
  }
  checks.push(mint);
  return { status, checks };
}
