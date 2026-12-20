/**
 * The generated agent install (core/agent-install) for one cluster: the
 * settings that decide what it grants, the one-time bootstrap token it embeds,
 * and the exchange of that token for the agent's long-lived per-cluster token.
 *
 * Bootstrap tokens: minted by an owner/admin (callers check the role), valid
 * one hour, single use, only their sha256 stored. The bundle URL carries one;
 * on first contact the agent exchanges it (POST /api/agent/bootstrap) for the
 * cluster's agent token (the existing token model: the cluster's earlier agent
 * token stops working, as with a rotation). A used or expired token is refused
 * everywhere, the bundle download included.
 *
 * Settings are names and choices only (namespaces, Secret names, yes/no):
 * never a key, a token or a kubeconfig.
 */
import { createHash, randomBytes } from "node:crypto";

import { agentAccess, checkDeployNamespaces, isDirect, renderAgentInstall, renderAgentValues, type AgentInstallInput } from "@charthouse/core/agent-install";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";

import { rotateAgentToken } from "./clusters";
import { DomainError } from "./errors";
import { activeCluster, clusterInOrg, sees, type OrgId, type Visible } from "./scope";

const { clusterInstallSettings, agentBootstrapTokens, clusters, observedCrds, clusterDirectSettings, setupProgress } = schema;

export const BOOTSTRAP_PREFIX = "chboot_";
export const BOOTSTRAP_TTL_MS = 60 * 60 * 1000;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const K8S_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/** Where the agent's bundle points it, and the image it runs (from the API's environment). */
export type AgentInstallDeps = {
  /** The public agent URL (AGENT_HUB_URL, else PUBLIC_URL): reachable from other clusters. */
  hubUrl: string;
  /** The in-cluster service address, for an agent in the cluster Charthouse runs in. */
  internalHubUrl: string;
  /** Full image reference for the agent (tag = the hub's version). */
  image: string;
  /** The hub's command signing public key (base64 SPKI), when it has one. */
  commandPublicKey: string | null;
};

export async function installSettingsRow(db: Db, orgId: OrgId, clusterId: string) {
  const [row] = await db
    .select()
    .from(clusterInstallSettings)
    .where(and(eq(clusterInstallSettings.clusterId, clusterId), eq(clusterInstallSettings.organizationId, orgId)));
  return row ?? null;
}

export type InstallSettings = {
  fluxSource: { namespace: string; name: string };
  /** Where the Flux source default came from: saved here, found by the agent, or the default. */
  fluxSourceFrom: "saved" | "agent" | "default";
  sopsSecret: string | null;
  namespaces: string[];
  applyCrds: boolean;
  helmHistory: boolean;
  migrateStorage: boolean;
  sopsAgeKey: boolean;
  inClusterHub: boolean;
  saved: boolean;
};

/** A Flux source the agent reported: flux-system/flux-system when it exists, else the only one. */
function detectedSource(sources: { namespace: string; name: string }[] | null) {
  if (!sources?.length) return null;
  return sources.find((s) => s.namespace === "flux-system" && s.name === "flux-system") ?? (sources.length === 1 ? sources[0]! : null);
}

/** The cluster's install settings, with defaults by driver (Helm history on for direct drivers) and the detected Flux source. */
export async function getInstallSettings(db: Db, orgId: OrgId, clusterId: string): Promise<InstallSettings & { clusterId: string; driver: "flux" | "argocd" | "helm" | "managed"; detectedSources: { namespace: string; name: string; url: string | null }[] }> {
  const c = await clusterInOrg(db, orgId, clusterId);
  const [row, [cl], [direct], [p]] = await Promise.all([
    installSettingsRow(db, orgId, c.id),
    db.select({ fluxSources: clusters.fluxSources }).from(clusters).where(eq(clusters.id, c.id)),
    db.select({ migrateStorage: clusterDirectSettings.migrateStorage, applyCrds: clusterDirectSettings.applyCrds }).from(clusterDirectSettings).where(eq(clusterDirectSettings.clusterId, c.id)),
    db.select({ chartSecrets: setupProgress.chartSecrets }).from(setupProgress).where(eq(setupProgress.organizationId, orgId)),
  ]);
  const sources = cl?.fluxSources ?? [];
  const found = detectedSource(sources);
  const directDriver = isDirect(c.driver);
  const base = {
    clusterId: c.id,
    driver: c.driver,
    detectedSources: sources,
  };
  if (row) {
    return {
      ...base,
      fluxSource: { namespace: row.fluxSourceNamespace, name: row.fluxSourceName },
      fluxSourceFrom: "saved",
      sopsSecret: row.sopsSecret,
      namespaces: row.namespaces,
      applyCrds: row.applyCrds,
      helmHistory: row.helmHistory,
      migrateStorage: row.migrateStorage,
      sopsAgeKey: row.sopsAgeKey,
      inClusterHub: row.inClusterHub,
      saved: true,
    };
  }
  return {
    ...base,
    fluxSource: found ?? { namespace: "flux-system", name: "flux-system" },
    fluxSourceFrom: found ? "agent" : "default",
    sopsSecret: null,
    namespaces: [],
    // The cluster's existing opt-ins carry over, so a first generated install doesn't take rights away.
    applyCrds: directDriver && !!direct?.applyCrds,
    helmHistory: directDriver,
    migrateStorage: !!direct?.migrateStorage,
    sopsAgeKey: directDriver && !!p?.chartSecrets,
    inClusterHub: false,
    saved: false,
  };
}

export type InstallSettingsInput = {
  fluxSource?: { namespace: string; name: string };
  sopsSecret?: string | null;
  namespaces?: string[];
  applyCrds?: boolean;
  helmHistory?: boolean;
  migrateStorage?: boolean;
  sopsAgeKey?: boolean;
  inClusterHub?: boolean;
};

const invalid = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });

/** Save what the cluster's agent install includes (owners/admins; callers check the role). Direct-only fields are ignored for GitOps drivers. */
export async function saveInstallSettings(db: Db, orgId: OrgId, clusterId: string, input: InstallSettingsInput, by: string) {
  const current = await getInstallSettings(db, orgId, clusterId);
  const direct = isDirect(current.driver);
  const next = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as InstallSettings;
  for (const [field, v] of [
    ["fluxSource.namespace", next.fluxSource.namespace],
    ["fluxSource.name", next.fluxSource.name],
  ] as const) {
    if (!K8S_NAME.test(v)) throw invalid(field, `${v || "(empty)"}: not a Kubernetes name`);
  }
  if (next.sopsSecret !== null && next.sopsSecret !== undefined) {
    next.sopsSecret = next.sopsSecret.trim() || null;
    if (next.sopsSecret && !K8S_NAME.test(next.sopsSecret)) throw invalid("sopsSecret", `${next.sopsSecret}: not a Secret name`);
  }
  const ns = checkDeployNamespaces(direct ? next.namespaces : []);
  if ("error" in ns) throw invalid("namespaces", ns.error);
  const values = {
    fluxSourceNamespace: next.fluxSource.namespace,
    fluxSourceName: next.fluxSource.name,
    sopsSecret: next.sopsSecret ?? null,
    namespaces: ns.namespaces,
    applyCrds: direct && next.applyCrds,
    helmHistory: next.helmHistory,
    migrateStorage: next.migrateStorage,
    sopsAgeKey: direct && next.sopsAgeKey,
    inClusterHub: next.inClusterHub,
    updatedBy: by,
    updatedAt: new Date(),
  };
  await db
    .insert(clusterInstallSettings)
    .values({ clusterId: current.clusterId, organizationId: orgId, ...values })
    .onConflictDoUpdate({ target: clusterInstallSettings.clusterId, set: values });
  return getInstallSettings(db, orgId, clusterId);
}

/** The custom resource groups the agent reported for this cluster (what a storage migration may rewrite). */
async function crdGroups(db: Db, clusterId: string) {
  const rows = await db.selectDistinct({ group: observedCrds.group }).from(observedCrds).where(eq(observedCrds.clusterId, clusterId));
  return rows.map((r) => r.group).sort();
}

async function installInput(db: Db, orgId: OrgId, clusterId: string, deps: AgentInstallDeps, token: string | null): Promise<AgentInstallInput> {
  const c = await clusterInOrg(db, orgId, clusterId);
  const [s, groups, [p], [direct]] = await Promise.all([
    getInstallSettings(db, orgId, c.id),
    crdGroups(db, c.id),
    db.select({ chartSecrets: setupProgress.chartSecrets }).from(setupProgress).where(eq(setupProgress.organizationId, orgId)),
    // The admission-policy rights follow the cluster's own "admission policies" opt-in (Settings › Supply chain).
    db.select({ admissionPolicies: clusterDirectSettings.admissionPolicies }).from(clusterDirectSettings).where(eq(clusterDirectSettings.clusterId, c.id)),
  ]);
  return {
    clusterId: c.id,
    clusterName: c.name,
    driver: c.driver,
    hubUrl: (s.inClusterHub ? deps.internalHubUrl : deps.hubUrl).replace(/\/$/, ""),
    image: deps.image,
    bootstrapToken: token,
    commandPublicKey: deps.commandPublicKey,
    namespaces: s.namespaces,
    applyCrds: s.applyCrds,
    admissionPolicies: !!direct?.admissionPolicies,
    helmHistory: s.helmHistory,
    migrateStorage: s.migrateStorage,
    migrateGroups: s.migrateStorage ? groups : [],
    sopsAgeKey: s.sopsAgeKey,
    externalSecrets: !!p?.chartSecrets,
  };
}

/** What the install for this cluster includes and doesn't, without a token (for the page). */
export async function agentInstallSummary(db: Db, orgId: OrgId, clusterId: string, deps: AgentInstallDeps, visible?: Visible) {
  if (!sees(visible, clusterId)) throw new DomainError("NOT_FOUND", "Cluster not found");
  const input = await installInput(db, orgId, clusterId, deps, null);
  return {
    settings: await getInstallSettings(db, orgId, clusterId),
    access: agentAccess(input),
    hubUrl: input.hubUrl,
    image: input.image,
    commandPublicKey: input.commandPublicKey,
    commandKeyIncluded: !!input.commandPublicKey && (isDirect(input.driver) || input.migrateStorage),
  };
}

/** Mint a one-time bootstrap token for this cluster's install (owners/admins). Shown once, in the install URL. */
export async function mintBootstrapToken(db: Db, orgId: OrgId, clusterId: string, by: string, now = new Date()) {
  const c = await clusterInOrg(db, orgId, clusterId);
  const token = BOOTSTRAP_PREFIX + randomBytes(24).toString("base64url");
  const expiresAt = new Date(now.getTime() + BOOTSTRAP_TTL_MS);
  await db.insert(agentBootstrapTokens).values({ organizationId: orgId, clusterId: c.id, tokenHash: hash(token), expiresAt, createdBy: by });
  return { token, expiresAt, clusterId: c.id, clusterName: c.name };
}

/** The live, unused token row for this token (and cluster, when given), or null. */
async function liveToken(db: Db, token: string | null | undefined, now: Date, clusterId?: string) {
  if (!token?.startsWith(BOOTSTRAP_PREFIX) || token.length > 128) return null;
  const [row] = await db
    .select({ id: agentBootstrapTokens.id, organizationId: agentBootstrapTokens.organizationId, clusterId: agentBootstrapTokens.clusterId })
    .from(agentBootstrapTokens)
    .innerJoin(clusters, eq(clusters.id, agentBootstrapTokens.clusterId))
    .where(and(eq(agentBootstrapTokens.tokenHash, hash(token)), isNull(agentBootstrapTokens.usedAt), gt(agentBootstrapTokens.expiresAt, now), activeCluster(), ...(clusterId ? [eq(agentBootstrapTokens.clusterId, clusterId)] : [])));
  return row ?? null;
}

/**
 * The bundle for GET /api/agent/install/<clusterId>.yaml?token=…: the token must be a live bootstrap token of
 * that cluster. Null otherwise (the route answers 401). Reading doesn't use the token up; the exchange does.
 */
export async function installBundle(db: Db, clusterId: string, token: string | null | undefined, deps: AgentInstallDeps, now = new Date()): Promise<{ yaml: string; clusterName: string } | null> {
  const row = await liveToken(db, token, now, clusterId);
  if (!row) return null;
  const input = await installInput(db, row.organizationId, row.clusterId, deps, token!);
  return { yaml: renderAgentInstall(input), clusterName: input.clusterName };
}

/** The same choices as a values file for charts/charthouse-agent (with the token when given). */
export async function agentValues(db: Db, orgId: OrgId, clusterId: string, deps: AgentInstallDeps, token: string | null) {
  return renderAgentValues(await installInput(db, orgId, clusterId, deps, token));
}

/**
 * Exchange a bootstrap token for the cluster's long-lived agent token. Single use: the token is marked used in
 * the same statement that checks it, so two concurrent exchanges can't both win. Null when it's unknown, used,
 * expired, or its cluster was deregistered.
 */
export async function exchangeBootstrapToken(db: Db, token: string | null | undefined, now = new Date()): Promise<{ clusterId: string; organizationId: OrgId; agentToken: string } | null> {
  const row = await liveToken(db, token, now);
  if (!row) return null;
  const used = await db
    .update(agentBootstrapTokens)
    .set({ usedAt: now })
    .where(and(eq(agentBootstrapTokens.id, row.id), isNull(agentBootstrapTokens.usedAt)))
    .returning({ id: agentBootstrapTokens.id });
  if (!used.length) return null;
  const agentToken = await rotateAgentToken(db, row.organizationId, row.clusterId);
  return { clusterId: row.clusterId, organizationId: row.organizationId, agentToken };
}

/** Bootstrap tokens of these clusters that are still usable (for "an install is waiting" on the page). */
export async function pendingBootstrap(db: Db, orgId: OrgId, clusterIds: string[], now = new Date()) {
  if (!clusterIds.length) return [];
  return db
    .select({ clusterId: agentBootstrapTokens.clusterId, expiresAt: agentBootstrapTokens.expiresAt, createdBy: agentBootstrapTokens.createdBy })
    .from(agentBootstrapTokens)
    .where(and(eq(agentBootstrapTokens.organizationId, orgId), inArray(agentBootstrapTokens.clusterId, clusterIds), isNull(agentBootstrapTokens.usedAt), gt(agentBootstrapTokens.expiresAt, now)));
}
