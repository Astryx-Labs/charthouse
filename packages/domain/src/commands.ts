/**
 * Direct delivery (helm and managed drivers) through the spoke agent.
 *
 * Nothing reaches a direct cluster unless an owner or admin turned on its
 * direct apply opt-in (and, for CRDs, the separate apply-CRDs opt-in), the
 * rollout was approved and is running, and the agent reported that it can
 * verify commands. Commands are queued unsigned; they're signed (Ed25519, a
 * 15-minute envelope, a fresh nonce) only when the agent leases them, and
 * each is leased at most once. Every opt-in change and every command's
 * queueing, lease and result is an audit entry; delivery commands are also
 * rollout activity.
 *
 * The hub never connects to the cluster: the agent polls
 * GET /api/agent/commands and posts results back (apps/api/src/app.ts).
 */
import { randomBytes } from "node:crypto";

import {
  archivePathFor,
  buildEnvelope,
  commandSecrets,
  keyId as keyIdOf,
  MAX_COMMAND_TTL_MS,
  payloadProblem,
  privateKeyFromPem,
  publicKeyToBase64,
  secretsProblem,
  signEnvelope,
  type CommandEnvelope,
  type CommandSecrets,
  type CommandKind,
  type SignedCommand,
} from "@charthouse/core/commands";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import type { AgentRights, CommandProgress, CommandResult } from "@charthouse/db/schema";
import { dropped, MAX_MIGRATION_RUNS, MIGRATION_HOLD_REF, migrationPayload, migrationStepText, progressText, type StorageMigration } from "@charthouse/core/storage-migration";
import { SECRETS_HOLD_REF } from "@charthouse/core/secrets";
import { mergeValues, type Values } from "@charthouse/core/values";
import { and, asc, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { createPublicKey } from "node:crypto";
import { parse, stringify } from "yaml";

import type { BlobStore } from "./blobs";
import { exportChartVersion } from "./charts";
import { commandExpectations, type PlanSignaturesSection } from "./signatures";
import { DomainError } from "./errors";
import { notifyRolloutEvent } from "./notify";
import { publishRollout } from "./realtime";
import { publishedSource } from "./oci";
import { enforceFailureBudget, INSTALL_NOT_REVERTABLE, rollbackTarget } from "./rollback";
import { clusterInOrg, rolloutByRef, visibleIn, type OrgId, type Visible } from "./scope";
import { secretPlanFor } from "./secrets";
import { effectiveValues } from "./values";

const { agentCommands, clusterDirectSettings, commandAudit, clusters, rollouts, rolloutTargets, rolloutEvents, charts, chartVersions, crdRevisions, crds, observedCrds, clusterAdmission } = schema;

/** Queued commands nobody leased in this long expire. */
export const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
/** Default helm --timeout for delivery commands. */
export const DEFAULT_TIMEOUT_SECONDS = 300;
/** After a lease, how long the hub waits for a result beyond the command's own timeout. */
const RESULT_GRACE_MS = 5 * 60 * 1000;

export const isDirectDriver = (d: string) => d === "helm" || d === "managed";

// ---------------------------------------------------------------------------
// Signing

/** The hub's command signer: the private key stays in memory; the public half goes to agents. */
export type CommandSigner = { keyId: string; publicKey: string; sign(envelope: CommandEnvelope): SignedCommand };
export type SigningInfo = { enabled: boolean; publicKey: string | null; keyId: string | null };

export function commandSigner(privateKeyPem: string): CommandSigner {
  const key = privateKeyFromPem(privateKeyPem);
  const pub = createPublicKey(key);
  return { keyId: keyIdOf(pub), publicKey: publicKeyToBase64(pub), sign: (envelope) => signEnvelope(envelope, key) };
}
export const signingInfo = (signer: CommandSigner | null | undefined): SigningInfo => (signer ? { enabled: true, publicKey: signer.publicKey, keyId: signer.keyId } : { enabled: false, publicKey: null, keyId: null });

// ---------------------------------------------------------------------------
// Audit and rollout activity

type AuditAction = (typeof commandAudit.$inferInsert)["action"];

async function audit(db: Db, e: { orgId: OrgId; clusterId: string; commandId?: string | null; rolloutId?: string | null; actor: string; action: AuditAction; message: string }) {
  await db.insert(commandAudit).values({ organizationId: e.orgId, clusterId: e.clusterId, commandId: e.commandId ?? null, rolloutId: e.rolloutId ?? null, actor: e.actor, action: e.action, message: e.message });
}

type EventKind = NonNullable<(typeof rolloutEvents.$inferInsert)["kind"]>;
async function rolloutLog(db: Db, rolloutId: string, actor: string, message: string, tone: "info" | "breaking" | "safe", kind: EventKind) {
  await db.insert(rolloutEvents).values({ rolloutId, actor, message, tone, kind });
  await notifyRolloutEvent(db, { rolloutId, kind, actor, message });
  await publishRollout(db, rolloutId);
}

// ---------------------------------------------------------------------------
// Opt-ins and agent capabilities

type SettingsRow = typeof clusterDirectSettings.$inferSelect;

async function settingsRow(db: Db, clusterId: string): Promise<SettingsRow | null> {
  const [row] = await db.select().from(clusterDirectSettings).where(eq(clusterDirectSettings.clusterId, clusterId));
  return row ?? null;
}

/** What's wrong with an opt-in given what the agent reported (shown on the cluster page). */
function warningsFor(row: SettingsRow | null, signing: SigningInfo): string[] {
  const out: string[] = [];
  if (!row) return out;
  const a = row.agentRights;
  if (row.directApply) {
    if (!signing.enabled) out.push("Direct apply is on, but the hub has no command signing key (COMMAND_SIGNING_KEY_FILE): commands stay queued.");
    if (!a) out.push("Direct apply is on, but the agent hasn't reported what it can do. It needs COMMAND_PUBLIC_KEY (see the install snippet); until then deliveries are held.");
    else {
      if (!a.commandsEnabled) out.push("Direct apply is on, but the agent has no command verification key (COMMAND_PUBLIC_KEY), so it won't run commands.");
      if (!a.helm.available) out.push("Direct apply is on, but the agent can't run Helm actions. Upgrade the agent to the current image.");
      if (a.releases.allNamespaces === false && !Object.values(a.releases.namespaces).some(Boolean)) out.push("Opted in, but the agent lacks RBAC to manage releases (create secrets, patch deployments). Bind deploy/agent/direct/rbac-direct.yaml.");
      if (!a.secrets) out.push("The agent predates chart-secrets delivery: charts with secrets are held for this cluster until it's upgraded.");
      else if (!a.secrets.sopsKey) out.push("The agent has no age key (SOPS_AGE_KEY_FILE): charts with SOPS secrets are held for this cluster. Mount the charthouse-sops-age Secret (deploy/agent/deployment.yaml).");
    }
  }
  if (row.applyCrds) {
    if (!row.directApply) out.push("Apply CRDs is on, but direct apply is off: nothing is sent until both are on.");
    if (a?.applyCrds === false) out.push("Opted in, but the agent lacks RBAC: it can't patch customresourcedefinitions. Bind deploy/agent/direct/rbac-crds.yaml.");
  }
  if (row.migrateStorage) {
    const why = migrationAgentProblem(row, signing);
    if (why) out.push(`Storage-version migrations are on, but ${why}`);
  }
  return out;
}

/** Why this cluster's agent can't run a migrate-storage command now (from its capability report), or null. Shared by the settings warnings and delivery holds. */
function migrationAgentProblem(row: SettingsRow | null, signing: SigningInfo | null): string | null {
  const a = row?.agentRights;
  if (signing && !signing.enabled) return "the hub has no command signing key (COMMAND_SIGNING_KEY_FILE), so migrations stay queued.";
  if (!a) return "the agent hasn't reported what it can do. It needs COMMAND_PUBLIC_KEY from the install snippet, on GitOps clusters too: migrations are signed commands.";
  if (!a.commandsEnabled) return "the agent has no command verification key (COMMAND_PUBLIC_KEY), so it won't run them.";
  if (!a.migrateStorage) return "the agent predates storage-version migrations: upgrade it.";
  if (a.migrateStorage.crdStatus === false) return "the agent lacks RBAC to patch customresourcedefinitions/status. Bind deploy/agent/opt-in/rbac-storage-migration.yaml (with the CRDs' groups).";
  return null;
}

function settingsView(clusterId: string, driver: string, row: SettingsRow | null, signing: SigningInfo) {
  return {
    clusterId,
    eligible: isDirectDriver(driver),
    directApply: { on: !!row?.directApply, by: row?.directApplyBy ?? null, at: row?.directApplyAt?.toISOString() ?? null },
    applyCrds: { on: !!row?.applyCrds, by: row?.applyCrdsBy ?? null, at: row?.applyCrdsAt?.toISOString() ?? null },
    migrateStorage: { on: !!row?.migrateStorage, by: row?.migrateStorageBy ?? null, at: row?.migrateStorageAt?.toISOString() ?? null },
    agent: row?.agentRights && row.rightsReportedAt ? { ...row.agentRights, reportedAt: row.rightsReportedAt.toISOString() } : null,
    warnings: warningsFor(row, signing),
    signing,
  };
}

export async function directSettings(db: Db, orgId: OrgId, clusterId: string, signing: SigningInfo, visible?: Visible) {
  const c = await clusterInOrg(db, orgId, clusterId, visible);
  return settingsView(c.id, c.driver, await settingsRow(db, c.id), signing);
}

/** What the storage-version migration opt-in is called in the audit log. */
const MIGRATE_STORAGE_OPT_IN = "storage-version migrations (rewrite custom resources in their storage version, trim CRD status.storedVersions)";

/**
 * Turn direct apply / CRD apply (helm and managed clusters only) or storage-version migrations (any driver: a
 * migration is an in-cluster data operation the agent performs, not a manifest change) on or off. Callers check
 * the owner/admin role. Each change is audited.
 */
export async function setOptIn(db: Db, orgId: OrgId, clusterId: string, input: { directApply?: boolean; applyCrds?: boolean; migrateStorage?: boolean }, actor: string, signing: SigningInfo) {
  const c = await clusterInOrg(db, orgId, clusterId);
  const row = await settingsRow(db, c.id);
  const direct = (input.directApply !== undefined && input.directApply !== !!row?.directApply) || (input.applyCrds !== undefined && input.applyCrds !== !!row?.applyCrds);
  if (direct && !isDirectDriver(c.driver)) throw new DomainError("CONFLICT", `${c.name} delivers through ${c.driver === "flux" ? "Flux" : "Argo CD"}: changes go through Git, so there's no direct apply to turn on`);
  const now = new Date();
  const patch: Partial<typeof clusterDirectSettings.$inferInsert> = {};
  const changes: { what: string; on: boolean }[] = [];
  if (input.directApply !== undefined && input.directApply !== !!row?.directApply) {
    Object.assign(patch, { directApply: input.directApply, directApplyBy: actor, directApplyAt: now });
    changes.push({ what: "direct apply", on: input.directApply });
  }
  if (input.applyCrds !== undefined && input.applyCrds !== !!row?.applyCrds) {
    Object.assign(patch, { applyCrds: input.applyCrds, applyCrdsBy: actor, applyCrdsAt: now });
    changes.push({ what: "apply CRDs (cluster-scoped customresourcedefinitions)", on: input.applyCrds });
  }
  if (input.migrateStorage !== undefined && input.migrateStorage !== !!row?.migrateStorage) {
    Object.assign(patch, { migrateStorage: input.migrateStorage, migrateStorageBy: actor, migrateStorageAt: now });
    changes.push({ what: MIGRATE_STORAGE_OPT_IN, on: input.migrateStorage });
  }
  if (changes.length) {
    await db
      .insert(clusterDirectSettings)
      .values({ clusterId: c.id, ...patch })
      .onConflictDoUpdate({ target: clusterDirectSettings.clusterId, set: patch });
    for (const ch of changes) {
      await audit(db, { orgId, clusterId: c.id, actor, action: ch.on ? "opt_in" : "opt_out", message: `${ch.on ? "Turned on" : "Turned off"} ${ch.what} for ${c.name}` });
    }
    // Turning direct apply off stops what's still queued: nothing new reaches the cluster.
    if (input.directApply === false) await cancelQueued(db, { clusterId: c.id }, actor, "direct apply was turned off");
    if (input.applyCrds === false) await cancelQueued(db, { clusterId: c.id, kind: "apply-crds" }, actor, "apply CRDs was turned off");
    // Migrations not leased yet stop too (and what waits on them); a run already with the agent finishes.
    if (input.migrateStorage === false) await cancelQueued(db, { clusterId: c.id, kind: "migrate-storage" }, actor, "storage-version migrations were turned off");
  }
  return settingsView(c.id, c.driver, await settingsRow(db, c.id), signing);
}

/**
 * Turn the direct-delivery opt-ins off and cancel what's still queued, without the driver check of setOptIn:
 * a cluster leaving the helm/managed drivers, or being deregistered. Coming back to a direct driver then needs a
 * fresh, explicit opt-in. The storage-version migration opt-in works with every driver, so a driver change keeps
 * it; `all` (deregistering) turns it off too. Each change is audited.
 */
export async function clearOptIns(db: Db, orgId: OrgId, cluster: { id: string; name: string }, actor: string, reason: string, opts: { all?: boolean } = {}) {
  const row = await settingsRow(db, cluster.id);
  const migrations = !!(opts.all && row?.migrateStorage);
  if (row?.directApply || row?.applyCrds || migrations) {
    const now = new Date();
    await db
      .update(clusterDirectSettings)
      .set({ directApply: false, directApplyBy: actor, directApplyAt: now, applyCrds: false, applyCrdsBy: actor, applyCrdsAt: now, ...(migrations ? { migrateStorage: false, migrateStorageBy: actor, migrateStorageAt: now } : {}) })
      .where(eq(clusterDirectSettings.clusterId, cluster.id));
    if (row!.directApply) await audit(db, { orgId, clusterId: cluster.id, actor, action: "opt_out", message: `Turned off direct apply for ${cluster.name}: ${reason}` });
    if (row!.applyCrds) await audit(db, { orgId, clusterId: cluster.id, actor, action: "opt_out", message: `Turned off apply CRDs (cluster-scoped customresourcedefinitions) for ${cluster.name}: ${reason}` });
    if (migrations) await audit(db, { orgId, clusterId: cluster.id, actor, action: "opt_out", message: `Turned off ${MIGRATE_STORAGE_OPT_IN} for ${cluster.name}: ${reason}` });
  }
  await cancelQueued(db, { clusterId: cluster.id }, actor, reason);
}

/** The agent's capability report. `clusterId` comes from its token. */
export async function ingestCapabilities(db: Db, clusterId: string, caps: AgentRights) {
  const now = new Date();
  await db
    .insert(clusterDirectSettings)
    .values({ clusterId, agentRights: caps, rightsReportedAt: now })
    .onConflictDoUpdate({ target: clusterDirectSettings.clusterId, set: { agentRights: caps, rightsReportedAt: now } });
}

/** Why a direct cluster can't take a command now (precise, for the target's note), or null. */
/**
 * Can the hub sign commands right now? The API registers its key source (apps/api command-signing.ts); without
 * a registration (tests, scripts) signing is assumed available, and leasing still refuses without a signer.
 */
let signingAvailable: () => boolean = () => true;
export function setSigningAvailability(check: () => boolean) {
  signingAvailable = check;
}

/** The hold reason while the hub has no signing key: direct deliveries wait instead of queueing commands nothing can sign. */
export const SIGNING_KEY_HOLD = "Held: command signing key not configured. The hub has no command signing key (COMMAND_SIGNING_KEY_FILE), so it can't sign commands for the agent. Mount the charthouse-command-signing secret (see docs/configuration.md), then re-deliver this wave.";

function blocker(name: string, row: SettingsRow | null, needs: { crds: number }): string | null {
  if (!signingAvailable()) return SIGNING_KEY_HOLD;
  if (!row?.directApply) return `Direct apply is off for ${name}. An owner or admin can turn it on from the cluster page (Direct delivery), then re-deliver this wave.`;
  const a = row.agentRights;
  if (!a) return `${name}'s agent hasn't reported what it can do: it needs COMMAND_PUBLIC_KEY from the cluster page's install snippet. Re-deliver once it reports.`;
  if (!a.commandsEnabled) return `${name}'s agent has no command verification key (COMMAND_PUBLIC_KEY), so it won't run commands. Add it from the cluster page, then re-deliver.`;
  if (!a.helm.available) return `${name}'s agent can't run Helm actions. Upgrade the agent to the current image, then re-deliver.`;
  if (needs.crds) {
    if (!row.applyCrds) return `This version ships ${needs.crds} ${needs.crds === 1 ? "CRD" : "CRDs"} and "Apply CRDs" is off for ${name}. Turn it on from the cluster page (it grants cluster-scoped rights on customresourcedefinitions), then re-deliver.`;
    if (a.applyCrds === false) return `"Apply CRDs" is on for ${name}, but its agent lacks RBAC to patch customresourcedefinitions. Bind deploy/agent/direct/rbac-crds.yaml, then re-deliver.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Queue

type CommandRow = typeof agentCommands.$inferSelect;
type QueueInput = {
  orgId: OrgId;
  clusterId: string;
  rolloutId: string | null;
  targetId: string | null;
  purpose: "deliver" | "revert";
  kind: CommandKind;
  payload: Record<string, unknown>;
  dependsOn?: string | null;
  summary: string;
  actor: string;
};

async function queue(db: Db, q: QueueInput): Promise<string> {
  const [row] = await db
    .insert(agentCommands)
    .values({
      organizationId: q.orgId,
      clusterId: q.clusterId,
      rolloutId: q.rolloutId,
      targetId: q.targetId,
      purpose: q.purpose,
      kind: q.kind,
      payload: q.payload,
      dependsOn: q.dependsOn ?? null,
      summary: q.summary,
      createdBy: q.actor,
    })
    .returning({ id: agentCommands.id });
  await audit(db, { orgId: q.orgId, clusterId: q.clusterId, commandId: row!.id, rolloutId: q.rolloutId, actor: q.actor, action: "queued", message: `Queued ${q.kind}: ${q.summary}` });
  return row!.id;
}

/**
 * An admission policy for the agent to apply (signatures.ts deliverAdmission): no rollout, its own opt-in
 * (cluster_direct_settings.admission_policies) and agent capability, both checked by the caller. A newer one
 * replaces what's still queued.
 */
export async function queueAdmissionCommand(db: Db, q: { orgId: OrgId; clusterId: string; actor: string; payload: { engine: string; name: string; manifest: string | null }; summary: string }): Promise<string> {
  await cancelQueued(db, { clusterId: q.clusterId, kind: "apply-admission-policy" }, q.actor, "a newer admission policy was delivered");
  return queue(db, { orgId: q.orgId, clusterId: q.clusterId, rolloutId: null, targetId: null, purpose: "deliver", kind: "apply-admission-policy", payload: q.payload, summary: q.summary, actor: q.actor });
}

async function clusterEnvironment(db: Db, clusterId: string): Promise<string | null> {
  const [c] = await db.select({ environment: clusters.environment }).from(clusters).where(eq(clusters.id, clusterId));
  return c?.environment ?? null;
}

/** Cancel queued (never leased) commands in a scope. Leased ones are already with the agent. */
export async function cancelQueued(db: Db, scope: { clusterId?: string; rolloutId?: string; targetId?: string; kind?: CommandKind; dependsOn?: string }, actor: string, reason: string) {
  const conds = [eq(agentCommands.status, "queued")];
  if (scope.clusterId) conds.push(eq(agentCommands.clusterId, scope.clusterId));
  if (scope.rolloutId) conds.push(eq(agentCommands.rolloutId, scope.rolloutId));
  if (scope.targetId) conds.push(eq(agentCommands.targetId, scope.targetId));
  if (scope.kind) conds.push(eq(agentCommands.kind, scope.kind));
  if (scope.dependsOn) conds.push(eq(agentCommands.dependsOn, scope.dependsOn));
  const rows = await db.update(agentCommands).set({ status: "cancelled", finishedAt: new Date() }).where(and(...conds)).returning();
  for (const r of rows) {
    await audit(db, { orgId: r.organizationId, clusterId: r.clusterId, commandId: r.id, rolloutId: r.rolloutId, actor, action: "cancelled", message: `Cancelled ${r.kind} (${r.summary}): ${reason}` });
    // Anything waiting on it can't run either.
    await cancelQueued(db, { dependsOn: r.id }, actor, `${r.kind} it depends on was cancelled`);
  }
  return rows.length;
}

/** Where the agent gets the chart: an OCI publication, else the hub's archive endpoint (path added at lease). */
async function chartRef(db: Db, chartName: string, chartVersionId: string, version: string) {
  const published = await publishedSource(db, chartVersionId);
  if (published?.url.startsWith("oci://")) return { ociRef: `${published.url.replace(/\/+$/, "")}/${chartName}`, version };
  return { chartVersionId };
}

const TARGET_SET = (db: Db, id: string, v: Partial<typeof rolloutTargets.$inferInsert>) => db.update(rolloutTargets).set(v).where(eq(rolloutTargets.id, id));

export { SECRETS_HOLD_REF };

/** Why this cluster's agent can't take the secrets part (from its capability report), or null. */
function secretsBlocker(name: string, row: SettingsRow | null, part: CommandSecrets, namespace: string): string | null {
  const s = row?.agentRights?.secrets;
  if (!s) return `${name}'s agent doesn't report chart-secrets support (it predates it): upgrade the agent, then re-deliver. Its chart secrets (${part.externalSecrets.length ? "ExternalSecret" : ""}${part.externalSecrets.length && part.sopsSecrets.length ? ", " : ""}${part.sopsSecrets.length ? `${part.sopsSecrets.length} SOPS Secret(s)` : ""}) travel in the signed command.`;
  if (part.sopsSecrets.length && !s.sopsKey) {
    return `${name}'s agent has no age key (SOPS_AGE_KEY_FILE), so it can't decrypt ${part.sopsSecrets.length === 1 ? "the SOPS Secret" : `${part.sopsSecrets.length} SOPS Secrets`}. Create the charthouse-sops-age Secret in the agent's namespace and mount it (deploy/agent/deployment.yaml), then re-deliver.`;
  }
  if (part.externalSecrets.length && (s.externalSecrets.namespaces[namespace] ?? s.externalSecrets.allNamespaces) === false) {
    return `${name}'s agent lacks RBAC to apply ExternalSecrets in ${namespace}. Bind the charthouse-agent-secrets RoleBinding from deploy/agent/direct/rbac-direct.yaml there, then re-deliver.`;
  }
  return null;
}

/**
 * A direct target's chart secrets: the signed secrets part (references and
 * ciphertext only), the values with secret-mode Secret names merged in, and
 * why delivery must wait (the same holds as GitOps targets, plus what this
 * cluster's agent reported it can't do).
 */
async function directSecrets(db: Db, orgId: OrgId, input: { chartId: string; clusterId: string; release: { name: string; namespace: string }; mergedYaml: string; name: string; row: SettingsRow | null }) {
  const plan = await secretPlanFor(db, orgId, { chartId: input.chartId, clusterId: input.clusterId, release: input.release });
  const secrets = commandSecrets(plan.agent, input.release);
  let hold: string | null = plan.holds.length ? `Chart secrets: ${plan.holds.join("; ")}` : null;
  if (!hold && secrets) {
    const problem = secretsProblem(secrets, input.release.namespace);
    hold = problem ? `Chart secrets can't be sent to ${input.name}'s agent: ${problem}` : secretsBlocker(input.name, input.row, secrets, input.release.namespace);
  }
  const valuesYaml = Object.keys(plan.secretNames).length ? stringify(mergeValues((parse(input.mergedYaml) as Values | null) ?? {}, plan.secretNames), { lineWidth: 0 }) : input.mergedYaml;
  return { secrets, valuesYaml, hold };
}

/** "; first applies the ExternalSecret and 2 SOPS Secrets (decrypted in-cluster)" for target notes. */
function secretsNote(s: CommandSecrets | undefined): string {
  if (!s) return "";
  const what = [s.externalSecrets.length && "the ExternalSecret", s.sopsSecrets.length && `${s.sopsSecrets.length} SOPS ${s.sopsSecrets.length === 1 ? "Secret" : "Secrets"} (decrypted in-cluster)`].filter(Boolean).join(" and ");
  return `; the agent first applies ${what} in the release namespace`;
}

/**
 * Deliver one direct-driver target of a running rollout: queue apply-crds
 * (when the version ships CRDs and the CRD opt-in is on) and then
 * helm-upgrade with the cluster's merged values, or hold the target with the
 * precise reason. Returns what happened, for the wave summary.
 */
export async function deliverDirect(
  db: Db,
  r: typeof rollouts.$inferSelect,
  t: typeof rolloutTargets.$inferSelect,
  name: string,
  actor: { name: string },
): Promise<"queued" | "held" | "secrets" | "busy"> {
  const [inFlight] = await db
    .select({ id: agentCommands.id })
    .from(agentCommands)
    .where(and(eq(agentCommands.targetId, t.id), eq(agentCommands.status, "leased")))
    .limit(1);
  if (inFlight) {
    await TARGET_SET(db, t.id, { note: `A command is still running on ${name}'s agent (${inFlight.id}); re-deliver after it reports back.` });
    return "busy";
  }
  // A re-delivery replaces whatever this target still had queued.
  await cancelQueued(db, { targetId: t.id }, actor.name, "re-delivered");

  const [{ chartName, toVersion }] = (await db
    .select({ chartName: charts.name, toVersion: chartVersions.version })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(eq(chartVersions.id, r.toVersionId))) as [{ chartName: string; toVersion: string }];
  const versionCrds = await db
    .select({ name: crds.name, manifest: crdRevisions.manifest })
    .from(crdRevisions)
    .innerJoin(crds, eq(crds.id, crdRevisions.crdId))
    .where(and(eq(crdRevisions.chartVersionId, r.toVersionId), eq(crdRevisions.templated, false)))
    .orderBy(asc(crds.name));
  const eff = await effectiveValues(db, r.organizationId, { chartId: r.chartId, clusterId: t.clusterId, chartVersionId: r.toVersionId, release: { name: t.releaseName, namespace: t.releaseNamespace } });
  const row = await settingsRow(db, t.clusterId);
  const why = blocker(name, row, { crds: versionCrds.length });
  if (why) {
    await TARGET_SET(db, t.id, { status: "held", files: eff.delivery, deliveryRef: null, prUrl: null, note: why });
    return "held";
  }
  if (eff.schemaErrors.length) {
    await TARGET_SET(db, t.id, { status: "held", files: eff.delivery, deliveryRef: null, prUrl: null, note: `The merged values don't pass ${chartName} ${toVersion}'s values.schema.json: ${eff.schemaErrors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join("; ")}. Fix the values layers, then re-deliver.` });
    return "held";
  }
  const sec = await directSecrets(db, r.organizationId, { chartId: r.chartId, clusterId: t.clusterId, release: { name: t.releaseName, namespace: t.releaseNamespace }, mergedYaml: eff.mergedYaml, name, row });
  if (sec.hold) {
    await TARGET_SET(db, t.id, { status: "held", files: eff.delivery, deliveryRef: SECRETS_HOLD_REF, prUrl: null, note: sec.hold });
    return "secrets";
  }
  // Storage-version migrations come first (core/storage-migration targetSteps): their own opt-in, and the agent must be able to run them.
  const migrations = await pendingMigrations(db, r, t);
  const migrationHold = migrations.length ? migrationBlocker(name, t.clusterId, row) : null;
  if (migrationHold) {
    await TARGET_SET(db, t.id, { status: "held", files: eff.delivery, deliveryRef: MIGRATION_HOLD_REF, prUrl: null, note: migrationHold });
    return "held";
  }

  const base = { orgId: r.organizationId, clusterId: t.clusterId, rolloutId: r.id, targetId: t.id, purpose: "deliver" as const, actor: actor.name };
  // New installs use the same command: the agent always runs helm upgrade --install (never --create-namespace).
  const install = t.fromVersion === null;
  const helm = install ? "helm upgrade --install" : "helm upgrade";
  const lastMigration = await queueMigrations(db, r, t, migrations, actor.name);
  let crdCommand: string | null = null;
  if (versionCrds.length) {
    crdCommand = await queue(db, { ...base, kind: "apply-crds", dependsOn: lastMigration, payload: { crds: versionCrds }, summary: `apply ${versionCrds.length} ${versionCrds.length === 1 ? "CRD" : "CRDs"} of ${chartName} ${toVersion}` });
  }
  // For the Go agent: what each digest should verify as here, so it can re-verify before applying. Only for agents
  // that say they do (older agents refuse payload fields they don't know). The hub's gate stays authoritative.
  const expect = row?.agentRights?.signatures?.verify ? await commandExpectations(db, r.organizationId, (r.plan as { signatures?: PlanSignaturesSection | null }).signatures, await clusterEnvironment(db, t.clusterId)) : { signatures: [], signatureTrust: null };
  const upgradeId = await queue(db, {
    ...base,
    kind: "helm-upgrade",
    dependsOn: crdCommand ?? lastMigration,
    payload: {
      release: t.releaseName,
      namespace: t.releaseNamespace,
      chart: await chartRef(db, chartName, r.toVersionId, toVersion),
      version: toVersion,
      valuesYaml: sec.valuesYaml,
      atomic: true,
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      ...(sec.secrets ? { secrets: sec.secrets } : {}),
      ...(expect.signatures.length ? { signatures: expect.signatures, ...(expect.signatureTrust ? { signatureTrust: expect.signatureTrust } : {}) } : {}),
    },
    summary: `helm upgrade${install ? " --install" : ""} ${t.releaseNamespace}/${t.releaseName} to ${chartName} ${toVersion}${install ? " (new install)" : ""}${sec.secrets ? " with chart secrets" : ""}`,
  });
  await TARGET_SET(db, t.id, {
    status: "pending",
    files: eff.delivery,
    deliveryRef: `command:${upgradeId}`,
    prUrl: null,
    note: `${migrationsNote(migrations)}${crdCommand ? `Queued for ${name}'s agent: apply ${versionCrds.length} CRDs, then ${helm} (--skip-crds --atomic)` : `Queued for ${name}'s agent: ${helm} (--atomic)`}${secretsNote(sec.secrets)}${install ? `. New install: namespace ${t.releaseNamespace} must already exist` : ""}`,
  });
  const first = migrations.length ? `migrate-storage (${migrations.map((m) => m.crd).join(", ")}), then ` : "";
  await rolloutLog(db, r.id, actor.name, `${name}: queued ${first}${crdCommand ? "apply-crds, then " : ""}helm-upgrade ${chartName} ${toVersion}${install ? ` (new install as ${t.releaseNamespace}/${t.releaseName})` : ""} for the agent`, "info", "delivered");
  return "queued";
}

// ---------------------------------------------------------------------------
// Storage-version migrations (any driver)
//
// A target whose cluster still stores a CRD version the new chart version
// stops serving gets migrate-storage commands first (one per CRD, chained):
// direct drivers then apply CRDs and upgrade the release (dependsOn), GitOps
// drivers get the change proposed once every migration is done
// (deliverAfterMigration in rollouts.ts). They need the cluster's own opt-in;
// approvals are the rollout's. A run that hits its time budget succeeds
// incomplete and the hub queues a continuation from its cursor; whatever
// waited on it waits on the continuation instead.

export { MIGRATION_HOLD_REF };

/** The migrations planned for a target (stored with the rollout's plan). */
export function plannedMigrations(r: { plan: Record<string, unknown> }, clusterId: string): StorageMigration[] {
  const targets = (r.plan as { targets?: { clusterId: string; migrations?: StorageMigration[] }[] }).targets ?? [];
  return targets.find((t) => t.clusterId === clusterId)?.migrations ?? [];
}

/** Why a target's migrations can't be sent now, with where to fix it, or null. */
function migrationBlocker(name: string, clusterId: string, row: SettingsRow | null): string | null {
  if (!row?.migrateStorage) return `This upgrade needs a storage-version migration on ${name} first, and "Storage-version migrations" is off there. An owner or admin can turn it on in the cluster's Settings tab (/fleet/${clusterId}?tab=settings), then re-deliver this wave.`;
  const why = migrationAgentProblem(row, null);
  return why ? `This upgrade needs a storage-version migration on ${name} first, but ${why} Then re-deliver this wave.` : null;
}

type MigrationRow = { id: string; targetId: string | null; status: CommandRow["status"]; payload: Record<string, unknown>; progress: CommandProgress | null; result: CommandResult | null };
const migrationCrd = (c: { payload: Record<string, unknown> }) => (c.payload as { crd?: string }).crd ?? "";
const lastProgress = (c: { progress: CommandProgress | null; result: CommandResult | null }) => c.result?.migration ?? c.progress ?? null;

async function migrationRows(db: Db, where: { targetId?: string; rolloutId?: string }): Promise<MigrationRow[]> {
  return db
    .select({ id: agentCommands.id, targetId: agentCommands.targetId, status: agentCommands.status, payload: agentCommands.payload, progress: agentCommands.progress, result: agentCommands.result })
    .from(agentCommands)
    .where(and(eq(agentCommands.kind, "migrate-storage"), where.targetId ? eq(agentCommands.targetId, where.targetId) : eq(agentCommands.rolloutId, where.rolloutId!)))
    .orderBy(asc(agentCommands.createdAt));
}

/** Done: a run trimmed storedVersions, or the agent now reports none of the dropped versions stored. */
const migrationDone = (m: StorageMigration, mine: MigrationRow[], liveStored: string[] | undefined) =>
  mine.some((c) => c.status === "succeeded" && lastProgress(c)?.trimmed) || (!!liveStored && !liveStored.some((v) => dropped(m).includes(v)));

type PendingMigration = StorageMigration & { resumeAfter: string | null };

/** A target's planned migrations that aren't done, each with where a new run resumes (the last cursor any run reached). */
async function pendingMigrations(db: Db, r: { plan: Record<string, unknown> }, t: { id: string; clusterId: string }): Promise<PendingMigration[]> {
  const planned = plannedMigrations(r, t.clusterId);
  if (!planned.length) return [];
  const rows = await migrationRows(db, { targetId: t.id });
  const live = await db.select({ name: observedCrds.name, stored: observedCrds.storedVersions }).from(observedCrds).where(and(eq(observedCrds.clusterId, t.clusterId), inArray(observedCrds.name, planned.map((m) => m.crd))));
  const out: PendingMigration[] = [];
  for (const m of planned) {
    const mine = rows.filter((c) => migrationCrd(c) === m.crd);
    if (migrationDone(m, mine, live.find((l) => l.name === m.crd)?.stored)) continue;
    const resumeAfter = [...mine].reverse().map((c) => lastProgress(c)?.cursor).find((x): x is string => !!x) ?? null;
    out.push({ ...m, resumeAfter });
  }
  return out.sort((a, b) => a.crd.localeCompare(b.crd));
}

const migrationSummary = (m: StorageMigration, resumeAfter: string | null) => `migrate storage of ${m.crd} to ${m.to} (drop ${dropped(m).join(", ")} from storedVersions)${resumeAfter ? `, resuming after ${resumeAfter}` : ""}`;

/** Queue one migrate-storage command per pending migration, chained in order. Returns the last one's id (null: none). */
async function queueMigrations(db: Db, r: typeof rollouts.$inferSelect, t: typeof rolloutTargets.$inferSelect, pending: PendingMigration[], actor: string): Promise<string | null> {
  let prev: string | null = null;
  for (const m of pending) {
    prev = await queue(db, {
      orgId: r.organizationId,
      clusterId: t.clusterId,
      rolloutId: r.id,
      targetId: t.id,
      purpose: "deliver",
      kind: "migrate-storage",
      payload: migrationPayload(m, { resumeAfter: m.resumeAfter }) as unknown as Record<string, unknown>,
      dependsOn: prev,
      summary: migrationSummary(m, m.resumeAfter),
      actor,
    });
  }
  return prev;
}

/** "First a storage-version migration (widgets.example.com: rewrite …; can't be undone). " for target notes. */
function migrationsNote(pending: StorageMigration[]): string {
  if (!pending.length) return "";
  return `First ${pending.length === 1 ? "a storage-version migration" : `${pending.length} storage-version migrations`} (${pending.map((m) => migrationStepText(m)).join("; ")}; can't be undone safely, helm rollback won't revert it). `;
}

/**
 * A GitOps target's migrations, before its change is proposed: "proceed" when there are none left, else hold it
 * (opt-in or agent not ready), wait for a run already with the agent, or queue them. The proposal follows when the
 * last one is done (deliverAfterMigration).
 */
export async function migrateBeforeProposing(db: Db, r: typeof rollouts.$inferSelect, t: typeof rolloutTargets.$inferSelect, name: string, actor: { name: string }, files: { path: string; content: string }[]): Promise<"proceed" | "held" | "queued" | "busy"> {
  const pending = await pendingMigrations(db, r, t);
  if (!pending.length) return "proceed";
  const [inFlight] = await db
    .select({ id: agentCommands.id })
    .from(agentCommands)
    .where(and(eq(agentCommands.targetId, t.id), eq(agentCommands.status, "leased")))
    .limit(1);
  if (inFlight) {
    await TARGET_SET(db, t.id, { note: `A storage-version migration is still running on ${name}'s agent (${inFlight.id}); the change is proposed once it's done.` });
    return "busy";
  }
  await cancelQueued(db, { targetId: t.id }, actor.name, "re-delivered");
  const why = migrationBlocker(name, t.clusterId, await settingsRow(db, t.clusterId));
  if (why) {
    await TARGET_SET(db, t.id, { status: "held", files, deliveryRef: MIGRATION_HOLD_REF, prUrl: null, note: why });
    return "held";
  }
  const last = await queueMigrations(db, r, t, pending, actor.name);
  await TARGET_SET(db, t.id, { status: "pending", files, deliveryRef: `command:${last}`, prUrl: null, note: `${migrationsNote(pending)}Queued for ${name}'s agent; the change is proposed in Git once the migration is done.` });
  await rolloutLog(db, r.id, actor.name, `${name}: queued migrate-storage (${pending.map((m) => m.crd).join(", ")}) for the agent; the pull request follows`, "info", "delivered");
  return "queued";
}

/** A rollout's migration steps per target, with live progress (the rollout page). */
export async function migrationStates(db: Db, r: { id: string; plan: Record<string, unknown> }, targets: { id: string; clusterId: string; status: string; deliveryRef: string | null }[]) {
  const rows = await migrationRows(db, { rolloutId: r.id });
  const out = new Map<string, (StorageMigration & { status: "pending" | "held" | "running" | "done" | "failed"; progress: CommandProgress | null; runs: number })[]>();
  for (const t of targets) {
    const planned = plannedMigrations(r, t.clusterId);
    if (!planned.length) continue;
    const live = await db.select({ name: observedCrds.name, stored: observedCrds.storedVersions }).from(observedCrds).where(and(eq(observedCrds.clusterId, t.clusterId), inArray(observedCrds.name, planned.map((m) => m.crd))));
    out.set(
      t.id,
      planned.map((m) => {
        const mine = rows.filter((c) => c.targetId === t.id && migrationCrd(c) === m.crd);
        const last = mine.at(-1);
        const progress = [...mine].reverse().map(lastProgress).find((p) => !!p) ?? null;
        const status = migrationDone(m, mine, live.find((l) => l.name === m.crd)?.stored)
          ? "done"
          : last && (last.status === "queued" || last.status === "leased" || (last.status === "succeeded" && !lastProgress(last)?.complete))
            ? "running"
            : last && (last.status === "failed" || last.status === "expired")
              ? "failed"
              : t.status === "held" && t.deliveryRef === MIGRATION_HOLD_REF
                ? "held"
                : "pending";
        return { ...m, status, progress, runs: mine.length };
      }),
    );
  }
  return out;
}

/** After a migrate-storage run succeeded: continue an incomplete one, or record it done. Returns the GitOps target to propose now, if any. */
async function afterMigration(db: Db, c: CommandRow, name: string): Promise<{ rolloutId: string; targetId: string } | null> {
  if (!c.targetId || !c.rolloutId) return null;
  const p = c.result?.migration ?? c.progress;
  const payload = c.payload as unknown as ReturnType<typeof migrationPayload>;
  if (payload.dryRun) {
    await rolloutLog(db, c.rolloutId, "agent", `${name}: dry run of the storage-version migration of ${payload.crd}: ${p ? progressText(p) : "nothing counted"}`, "info", "delivered");
    return null;
  }
  if (!p?.complete || !p.trimmed) {
    const runs = (await migrationRows(db, { targetId: c.targetId })).filter((x) => migrationCrd(x) === payload.crd).length;
    if (runs >= MAX_MIGRATION_RUNS) {
      await cancelQueued(db, { dependsOn: c.id }, "charthouse", "the storage-version migration it waits on didn't finish");
      await TARGET_SET(db, c.targetId, { status: "failed", note: `Storage-version migration of ${payload.crd} isn't done after ${runs} runs (${p ? progressText(p) : "no progress reported"}). status.storedVersions is untouched; check the CRD's objects, then re-deliver to resume.` });
      await rolloutLog(db, c.rolloutId, "charthouse", `${name}: storage-version migration of ${payload.crd} not done after ${runs} runs; target failed`, "breaking", "failed");
      await enforceFailureBudget(db, c.rolloutId);
      return null;
    }
    const resumeAfter = p?.cursor ?? payload.resumeAfter;
    const m: StorageMigration = { crd: payload.crd, group: payload.group, resource: payload.resource, scope: payload.scope, to: payload.storageVersion, from: [payload.storageVersion, ...payload.dropVersions], objects: null };
    const next = await queue(db, {
      orgId: c.organizationId,
      clusterId: c.clusterId,
      rolloutId: c.rolloutId,
      targetId: c.targetId,
      purpose: "deliver",
      kind: "migrate-storage",
      payload: { ...payload, resumeAfter } as unknown as Record<string, unknown>,
      summary: migrationSummary(m, resumeAfter),
      actor: "charthouse",
    });
    // Whatever waited on this run (the next migration, the CRD apply, the release) waits on the continuation.
    await db.update(agentCommands).set({ dependsOn: next }).where(and(eq(agentCommands.dependsOn, c.id), eq(agentCommands.status, "queued")));
    await TARGET_SET(db, c.targetId, { note: `Storage-version migration of ${payload.crd}: ${p ? progressText(p) : "no progress reported"} so far; run ${runs + 1} continues${resumeAfter ? ` after ${resumeAfter}` : ""}.` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: storage-version migration of ${payload.crd}: ${p ? progressText(p) : "no progress reported"} within its time budget; continuing`, "info", "delivered");
    return null;
  }
  await rolloutLog(db, c.rolloutId, "agent", `${name}: storage-version migration of ${payload.crd} done (${progressText(p)}); storedVersions is now [${payload.storageVersion}]`, "safe", "delivered");
  const [t] = await db.select().from(rolloutTargets).where(eq(rolloutTargets.id, c.targetId));
  const [r] = await db.select().from(rollouts).where(eq(rollouts.id, c.rolloutId));
  const [cl] = await db.select({ driver: clusters.driver }).from(clusters).where(eq(clusters.id, c.clusterId));
  if (!t || !r || !cl) return null;
  const left = await pendingMigrations(db, r, t);
  if (isDirectDriver(cl.driver)) {
    await TARGET_SET(db, t.id, { note: `Storage migrated on ${name} (${payload.crd} stores only ${payload.storageVersion})${left.length ? `; ${left.length} more to go` : "; CRD apply and helm upgrade next"}` });
    return null;
  }
  if (left.length) {
    await TARGET_SET(db, t.id, { note: `Storage migrated on ${name} (${payload.crd}); ${left.length} more to go before the change is proposed` });
    return null;
  }
  await TARGET_SET(db, t.id, { note: `Storage migrated on ${name}; proposing the change in Git` });
  return { rolloutId: r.id, targetId: t.id };
}

/**
 * Deliver one direct-driver target of a running remove rollout: queue a
 * signed helm-uninstall of the release the agent reported (--wait, hooks run),
 * or hold the target with the precise reason. Same opt-in, capability and
 * single-command-in-flight rules as upgrades; no CRD opt-in needed, since
 * nothing is applied and Helm leaves CRDs alone.
 */
export async function deliverRemovalDirect(
  db: Db,
  r: typeof rollouts.$inferSelect,
  t: typeof rolloutTargets.$inferSelect,
  name: string,
  actor: { name: string },
): Promise<"queued" | "held" | "busy"> {
  const [inFlight] = await db
    .select({ id: agentCommands.id })
    .from(agentCommands)
    .where(and(eq(agentCommands.targetId, t.id), eq(agentCommands.status, "leased")))
    .limit(1);
  if (inFlight) {
    await TARGET_SET(db, t.id, { note: `A command is still running on ${name}'s agent (${inFlight.id}); re-deliver after it reports back.` });
    return "busy";
  }
  await cancelQueued(db, { targetId: t.id }, actor.name, "re-delivered");
  const [chart] = await db.select({ name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const why = blocker(name, await settingsRow(db, t.clusterId), { crds: 0 });
  if (why) {
    await TARGET_SET(db, t.id, { status: "held", files: [], deliveryRef: null, prUrl: null, note: why });
    return "held";
  }
  const release = `${t.releaseNamespace}/${t.releaseName}`;
  const id = await queue(db, {
    orgId: r.organizationId,
    clusterId: t.clusterId,
    rolloutId: r.id,
    targetId: t.id,
    purpose: "deliver",
    kind: "helm-uninstall",
    payload: { release: t.releaseName, namespace: t.releaseNamespace, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS },
    summary: `helm uninstall ${release} (${chart?.name ?? "chart"}${t.fromVersion ? ` ${t.fromVersion}` : ""}); CRDs and StatefulSet PVCs stay`,
    actor: actor.name,
  });
  await TARGET_SET(db, t.id, {
    status: "pending",
    files: [],
    deliveryRef: `command:${id}`,
    prUrl: null,
    note: `Queued for ${name}'s agent: helm uninstall ${release} --wait (hooks run). Deletes the release's objects; its CRDs (and their custom resources) and PVCs from StatefulSet volumeClaimTemplates stay.`,
  });
  await rolloutLog(db, r.id, actor.name, `${name}: queued helm-uninstall of ${release} for the agent`, "info", "delivered");
  return "queued";
}

/**
 * Revert one direct-driver target: helm upgrade back to its last known good
 * version (today's values layers, --skip-crds), or, with none recorded,
 * helm rollback to the previous revision. CRDs are never downgraded.
 */
export async function revertDirect(db: Db, r: typeof rollouts.$inferSelect, t: typeof rolloutTargets.$inferSelect, name: string, actor: { name: string }): Promise<{ queued: boolean; message: string }> {
  const row = await settingsRow(db, t.clusterId);
  const why = blocker(name, row, { crds: 0 });
  if (why) {
    await TARGET_SET(db, t.id, { note: `Revert not queued: ${why}` });
    return { queued: false, message: `${name} (${why.split(".")[0]})` };
  }
  await cancelQueued(db, { targetId: t.id }, actor.name, "wave reverted");
  if (t.status === "pending" || t.status === "held") {
    // Nothing reached the cluster unless a command is running right now; then revert after it.
    const [inFlight] = await db.select({ id: agentCommands.id }).from(agentCommands).where(and(eq(agentCommands.targetId, t.id), eq(agentCommands.status, "leased"))).limit(1);
    if (!inFlight) {
      await TARGET_SET(db, t.id, { note: "Revert: nothing was delivered to this cluster (queued commands cancelled)" });
      return { queued: false, message: `${name} (nothing delivered; queued commands cancelled)` };
    }
  }
  // A new install: helm rollback has no earlier revision to go to, and a revert never removes a release (a remove rollout does).
  if (t.fromVersion === null) {
    await TARGET_SET(db, t.id, { note: INSTALL_NOT_REVERTABLE });
    return { queued: false, message: `${name} (new install; not revertable)` };
  }
  const [chart] = await db.select({ id: charts.id, name: charts.name }).from(charts).where(eq(charts.id, r.chartId));
  const [to] = await db.select({ version: chartVersions.version }).from(chartVersions).where(eq(chartVersions.id, r.toVersionId));
  const release = { namespace: t.releaseNamespace, name: t.releaseName };
  const lkg = await rollbackTarget(db, t.clusterId, release, { excludeVersion: to!.version });
  const version = lkg?.version ?? (t.fromVersion && t.fromVersion !== to!.version ? t.fromVersion : null);
  const [row2] = version
    ? await db
        .select({ id: chartVersions.id })
        .from(chartVersions)
        .where(and(eq(chartVersions.chartId, chart!.id), eq(chartVersions.version, version), ne(chartVersions.status, "draft")))
    : [];
  const base = { orgId: r.organizationId, clusterId: t.clusterId, rolloutId: r.id, targetId: t.id, purpose: "revert" as const, actor: actor.name };
  let id: string;
  let message: string;
  if (version && row2) {
    const eff = await effectiveValues(db, r.organizationId, { chartId: chart!.id, clusterId: t.clusterId, chartVersionId: row2.id, release });
    // A revert is a safety action: it isn't held for secrets. Secrets already applied stay in the cluster; today's are re-applied when they're ready.
    const sec = await directSecrets(db, r.organizationId, { chartId: chart!.id, clusterId: t.clusterId, release, mergedYaml: eff.mergedYaml, name, row });
    const secrets = sec.hold ? undefined : sec.secrets;
    id = await queue(db, {
      ...base,
      kind: "helm-upgrade",
      payload: { release: t.releaseName, namespace: t.releaseNamespace, chart: await chartRef(db, chart!.name, row2.id, version), version, valuesYaml: sec.valuesYaml, atomic: true, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS, ...(secrets ? { secrets } : {}) },
      summary: `revert: helm upgrade ${t.releaseNamespace}/${t.releaseName} back to ${chart!.name} ${version}`,
    });
    message = `${name} → ${version} (helm upgrade, CRDs stay at ${to!.version}${sec.hold ? "; chart secrets not re-applied, the Secrets already in the cluster are used" : ""})`;
  } else {
    id = await queue(db, {
      ...base,
      kind: "helm-rollback",
      payload: { release: t.releaseName, namespace: t.releaseNamespace, revision: 0, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS },
      summary: `revert: helm rollback ${t.releaseNamespace}/${t.releaseName} to its previous revision`,
    });
    message = `${name} → previous revision (helm rollback; no last known good recorded)`;
  }
  await TARGET_SET(db, t.id, { note: `Revert queued for the agent (${id}): ${message}. CRDs are never downgraded.` });
  return { queued: true, message };
}

/**
 * Deliver one direct-driver target of a rollback rollout (rollback-release.ts): a signed helm rollback to
 * `revision` (the Helm revision that ran the older version healthy, which restores its values as they
 * were), or, with no revision on record, helm upgrade to the older version with today's values layers.
 * Neither touches CRDs (the agent always runs --skip-crds; helm rollback never reverts CRDs). Same opt-in,
 * capability and one-command-in-flight rules as any delivery; no CRD opt-in needed.
 */
export async function rollbackDirect(
  db: Db,
  r: typeof rollouts.$inferSelect,
  t: typeof rolloutTargets.$inferSelect,
  name: string,
  actor: { name: string },
  input: { revision: number | null },
): Promise<"queued" | "held" | "busy"> {
  const [inFlight] = await db.select({ id: agentCommands.id }).from(agentCommands).where(and(eq(agentCommands.targetId, t.id), eq(agentCommands.status, "leased"))).limit(1);
  if (inFlight) {
    await TARGET_SET(db, t.id, { note: `A command is still running on ${name}'s agent (${inFlight.id}); re-deliver after it reports back.` });
    return "busy";
  }
  await cancelQueued(db, { targetId: t.id }, actor.name, "re-delivered");
  const row = await settingsRow(db, t.clusterId);
  const why = blocker(name, row, { crds: 0 });
  const [{ chartName, toVersion }] = (await db
    .select({ chartName: charts.name, toVersion: chartVersions.version })
    .from(chartVersions)
    .innerJoin(charts, eq(charts.id, chartVersions.chartId))
    .where(eq(chartVersions.id, r.toVersionId))) as [{ chartName: string; toVersion: string }];
  const release = { name: t.releaseName, namespace: t.releaseNamespace };
  const eff = await effectiveValues(db, r.organizationId, { chartId: r.chartId, clusterId: t.clusterId, chartVersionId: r.toVersionId, release });
  if (why) {
    await TARGET_SET(db, t.id, { status: "held", files: eff.delivery, deliveryRef: null, prUrl: null, note: why });
    return "held";
  }
  const base = { orgId: r.organizationId, clusterId: t.clusterId, rolloutId: r.id, targetId: t.id, purpose: "deliver" as const, actor: actor.name };
  let id: string;
  let what: string;
  if (input.revision) {
    id = await queue(db, {
      ...base,
      kind: "helm-rollback",
      payload: { release: t.releaseName, namespace: t.releaseNamespace, revision: input.revision, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS },
      summary: `rollback: helm rollback ${t.releaseNamespace}/${t.releaseName} to revision ${input.revision} (${chartName} ${toVersion})`,
    });
    what = `helm rollback to revision ${input.revision}, the revision that ran ${toVersion} (its values as they were)`;
  } else {
    if (eff.schemaErrors.length) {
      await TARGET_SET(db, t.id, { status: "held", files: eff.delivery, deliveryRef: null, prUrl: null, note: `The merged values don't pass ${chartName} ${toVersion}'s values.schema.json: ${eff.schemaErrors.slice(0, 3).map((e) => `${e.path} ${e.message}`).join("; ")}. Fix the values layers, then re-deliver.` });
      return "held";
    }
    // A rollback is a safety action: it isn't held for secrets. Secrets already applied stay in the cluster.
    const sec = await directSecrets(db, r.organizationId, { chartId: r.chartId, clusterId: t.clusterId, release, mergedYaml: eff.mergedYaml, name, row });
    const secrets = sec.hold ? undefined : sec.secrets;
    id = await queue(db, {
      ...base,
      kind: "helm-upgrade",
      payload: { release: t.releaseName, namespace: t.releaseNamespace, chart: await chartRef(db, chartName, r.toVersionId, toVersion), version: toVersion, valuesYaml: sec.valuesYaml, atomic: true, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS, ...(secrets ? { secrets } : {}) },
      summary: `rollback: helm upgrade ${t.releaseNamespace}/${t.releaseName} back to ${chartName} ${toVersion} (--skip-crds)`,
    });
    what = `helm upgrade back to ${toVersion} with today's values layers (no Helm revision on record for ${toVersion})`;
  }
  await TARGET_SET(db, t.id, { status: "pending", files: eff.delivery, deliveryRef: `command:${id}`, prUrl: null, note: `Queued for ${name}'s agent: ${what}. CRDs stay as they are (helm rollback doesn't revert CRDs).` });
  await rolloutLog(db, r.id, actor.name, `${name}: queued ${input.revision ? `helm-rollback to revision ${input.revision}` : `helm-upgrade back to ${toVersion}`} for the agent`, "info", "delivered");
  return "queued";
}

// ---------------------------------------------------------------------------
// Agent side: lease, archive, result

export type AgentIdentity = { clusterId: string; organizationId: OrgId };

/**
 * Expire what can't run anymore: queued past QUEUE_TTL, and leased with no
 * result by the lease deadline (the outcome is unknown, so the target fails
 * and the failure budget applies). Dependents are cancelled.
 */
export async function expireCommands(db: Db, scope: { clusterId?: string; rolloutId?: string }, now = new Date()) {
  const where = (status: "queued" | "leased", cutoff: ReturnType<typeof lt>) =>
    and(eq(agentCommands.status, status), cutoff, ...(scope.clusterId ? [eq(agentCommands.clusterId, scope.clusterId)] : []), ...(scope.rolloutId ? [eq(agentCommands.rolloutId, scope.rolloutId)] : []));
  const stale = await db
    .update(agentCommands)
    .set({ status: "expired", finishedAt: now })
    .where(where("queued", lt(agentCommands.createdAt, new Date(now.getTime() - QUEUE_TTL_MS))))
    .returning();
  const lost = await db.update(agentCommands).set({ status: "expired", finishedAt: now }).where(where("leased", lt(agentCommands.leaseExpiresAt, now))).returning();
  for (const c of [...stale, ...lost]) {
    const leased = c.leasedAt !== null;
    await audit(db, { orgId: c.organizationId, clusterId: c.clusterId, commandId: c.id, rolloutId: c.rolloutId, actor: "charthouse", action: "expired", message: leased ? `${c.kind} (${c.summary}): no result from the agent by ${c.leaseExpiresAt?.toISOString()}; outcome unknown` : `${c.kind} (${c.summary}): never leased within 24 h` });
    await cancelQueued(db, { dependsOn: c.id }, "charthouse", `${c.kind} it depends on expired`);
    if (c.targetId && c.rolloutId && c.purpose === "deliver") {
      const note = leased ? `The agent took ${c.kind} but never reported a result; check the release on the cluster, then re-deliver.` : `The agent never picked up ${c.kind} (is it running with COMMAND_PUBLIC_KEY?). Re-deliver to queue it again.`;
      await TARGET_SET(db, c.targetId, { status: leased ? "failed" : "held", note });
      await rolloutLog(db, c.rolloutId, "charthouse", `${c.summary}: ${leased ? "no result from the agent" : "never picked up"}; expired`, "breaking", leased ? "failed" : "delivery_failed");
      if (leased) await enforceFailureBudget(db, c.rolloutId);
    }
  }
  return stale.length + lost.length;
}

/**
 * Lease up to `limit` runnable commands to the agent, signing each: queued,
 * its dependency (if any) succeeded, and for deliveries its rollout running.
 * A command is leased once; it is never handed out again.
 */
export async function leaseCommands(db: Db, agent: AgentIdentity, signer: CommandSigner, blobs: BlobStore, opts: { limit?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 20);
  await expireCommands(db, { clusterId: agent.clusterId }, now);
  const leased: SignedCommand[] = [];
  const rejected: CommandRow[] = [];
  await db.transaction(async (tx) => {
    const queued = await tx
      .select()
      .from(agentCommands)
      .where(and(eq(agentCommands.clusterId, agent.clusterId), eq(agentCommands.organizationId, agent.organizationId), eq(agentCommands.status, "queued")))
      .orderBy(asc(agentCommands.createdAt))
      .for("update", { skipLocked: true });
    if (!queued.length) return;
    const depIds = queued.map((c) => c.dependsOn).filter((x): x is string => !!x);
    const deps = new Map(depIds.length ? (await tx.select({ id: agentCommands.id, status: agentCommands.status }).from(agentCommands).where(inArray(agentCommands.id, depIds))).map((d) => [d.id, d.status]) : []);
    const rolloutIds = [...new Set(queued.map((c) => c.rolloutId).filter((x): x is string => !!x))];
    const running = new Set(rolloutIds.length ? (await tx.select({ id: rollouts.id }).from(rollouts).where(and(inArray(rollouts.id, rolloutIds), eq(rollouts.status, "running")))).map((x) => x.id) : []);
    for (const c of queued) {
      if (leased.length >= limit) break;
      if (c.dependsOn && deps.get(c.dependsOn) !== "succeeded") continue;
      if (c.purpose === "deliver" && c.kind !== "apply-admission-policy" && (!c.rolloutId || !running.has(c.rolloutId))) continue;
      // Admission policies need their opt-in at lease time too (turning it off stops what's queued).
      if (c.kind === "apply-admission-policy" && !(await tx.select({ on: clusterDirectSettings.admissionPolicies }).from(clusterDirectSettings).where(eq(clusterDirectSettings.clusterId, c.clusterId)))[0]?.on) continue;
      const payload = { ...c.payload };
      if (c.kind === "helm-upgrade") {
        const chart = payload.chart as { chartVersionId?: string };
        if (chart.chartVersionId) payload.chart = { archivePath: archivePathFor(c.id), sha256: await archiveDigest(tx as unknown as Db, blobs, chart.chartVersionId) };
      }
      const problem = payloadProblem(c.kind, payload);
      if (problem) {
        await tx.update(agentCommands).set({ status: "failed", finishedAt: now, result: { outcome: "rejected", exitCode: null, message: `Refused by the hub: ${problem}`, stdoutTail: "", stderrTail: "", startedAt: null, finishedAt: null, durationMs: null } }).where(eq(agentCommands.id, c.id));
        rejected.push(c);
        continue;
      }
      const envelope = buildEnvelope({
        id: c.id,
        clusterId: c.clusterId,
        organizationId: c.organizationId,
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + MAX_COMMAND_TTL_MS).toISOString(),
        nonce: randomBytes(16).toString("hex"),
        kind: c.kind,
        payload: payload as CommandEnvelope["payload"],
      });
      const signed = signer.sign(envelope);
      // helm commands: their timeout; migrate-storage: its time budget.
      const timeout = typeof payload.timeoutSeconds === "number" ? payload.timeoutSeconds * 1000 : typeof payload.budgetSeconds === "number" ? payload.budgetSeconds * 1000 : 0;
      await tx
        .update(agentCommands)
        .set({ status: "leased", attempts: sql`${agentCommands.attempts} + 1`, signed: signed as unknown as Record<string, unknown>, payloadSha256: envelope.payloadSha256, leasedAt: now, leaseExpiresAt: new Date(now.getTime() + MAX_COMMAND_TTL_MS + timeout + RESULT_GRACE_MS) })
        .where(eq(agentCommands.id, c.id));
      await tx.insert(commandAudit).values({ organizationId: c.organizationId, clusterId: c.clusterId, commandId: c.id, rolloutId: c.rolloutId, actor: "agent", action: "leased", message: `Signed (key ${signed.keyId}, payload sha256 ${envelope.payloadSha256.slice(0, 12)}…) and leased to the agent; expires ${envelope.expiresAt}` });
      leased.push(signed);
    }
  });
  for (const c of rejected) await afterFailure(db, c, `Refused by the hub before signing`);
  const [{ n }] = (await db
    .select({ n: sql<number>`count(*)::int` })
    .from(agentCommands)
    .where(and(eq(agentCommands.clusterId, agent.clusterId), eq(agentCommands.status, "queued")))) as [{ n: number }];
  return { clusterId: agent.clusterId, organizationId: agent.organizationId, pending: n, commands: leased };
}

/** sha256 of the archive the endpoint will serve: the original upload's digest when its blob is there; null for rebuilt archives. */
async function archiveDigest(db: Db, blobs: BlobStore, chartVersionId: string): Promise<string | null> {
  const [v] = await db.select({ digest: chartVersions.digest }).from(chartVersions).where(eq(chartVersions.id, chartVersionId));
  if (!v?.digest) return null;
  return (await blobs.get(v.digest)) ? v.digest : null;
}

/** The chart archive for a leased helm-upgrade of this agent's cluster, while its lease lasts. */
export async function commandArchive(db: Db, agent: AgentIdentity, blobs: BlobStore, commandId: string, now = new Date()) {
  const [c] = await db
    .select()
    .from(agentCommands)
    .where(and(eq(agentCommands.id, commandId), eq(agentCommands.clusterId, agent.clusterId), eq(agentCommands.organizationId, agent.organizationId)));
  const chart = c?.payload.chart as { chartVersionId?: string } | undefined;
  if (!c || c.kind !== "helm-upgrade" || !chart?.chartVersionId) throw new DomainError("NOT_FOUND", "No archive for this command");
  if (c.status !== "leased" || !c.leaseExpiresAt || c.leaseExpiresAt <= now) throw new DomainError("CONFLICT", `Command is ${c.status === "leased" ? "past its lease" : c.status}`);
  return exportChartVersion(db, agent.organizationId, blobs, chart.chartVersionId);
}

/** The agent's result for a command it leased. Updates the rollout target and the audit trail. */
export async function recordResult(db: Db, agent: AgentIdentity, commandId: string, result: CommandResult) {
  const [c] = await db
    .select()
    .from(agentCommands)
    .where(and(eq(agentCommands.id, commandId), eq(agentCommands.clusterId, agent.clusterId), eq(agentCommands.organizationId, agent.organizationId)));
  if (!c) throw new DomainError("NOT_FOUND", "Command not found");
  if (c.status !== "leased") {
    // The same result twice (a retried POST) is fine; anything else isn't.
    if ((c.status === "succeeded" || c.status === "failed") && c.result?.outcome === result.outcome) return { status: c.status, duplicate: true };
    throw new DomainError("CONFLICT", `Command is ${c.status}`);
  }
  const status = result.outcome === "succeeded" ? "succeeded" : "failed";
  const now = new Date();
  // migrate-storage: the final count is the progress from now on (only for that kind, and only for its own CRD).
  const progress = c.kind === "migrate-storage" && result.migration && result.migration.crd === migrationCrd(c) ? result.migration : c.progress;
  if (c.kind !== "migrate-storage" && result.migration) delete result.migration;
  await db.update(agentCommands).set({ status, result, progress, finishedAt: now }).where(eq(agentCommands.id, c.id));
  const done = { ...c, status, result, progress } as CommandRow;
  const detail = result.message ?? (result.exitCode !== null ? `exit ${result.exitCode}` : "");
  await audit(db, {
    orgId: c.organizationId,
    clusterId: c.clusterId,
    commandId: c.id,
    rolloutId: c.rolloutId,
    actor: "agent",
    action: result.outcome,
    message: `${c.kind} (${c.summary}) ${result.outcome}${detail ? `: ${detail}` : ""}${result.durationMs !== null ? ` in ${Math.round(result.durationMs / 1000)} s` : ""}`,
  });
  if (c.kind === "apply-admission-policy") {
    await db
      .update(clusterAdmission)
      .set({ deliveryStatus: status === "succeeded" ? "applied" : "failed", deliveryNote: status === "succeeded" ? "Applied by the agent" : `The agent couldn't apply it: ${detail || "failed"}`.slice(0, 1000), deliveredAt: now })
      .where(and(eq(clusterAdmission.clusterId, c.clusterId), eq(clusterAdmission.commandId, c.id)));
  }
  let followUp: { rolloutId: string; targetId: string } | null = null;
  if (status === "succeeded") followUp = await afterSuccess(db, done);
  else await afterFailure(db, done, result.outcome === "rejected" ? `the agent refused it: ${result.message ?? "rejected"}` : `${detail || "failed"}${result.stderrTail ? ` · ${lastLine(result.stderrTail)}` : ""}`);
  // followUp: a GitOps target whose migrations are all done; the caller proposes its change (rollouts.deliverAfterMigration).
  return { status, duplicate: false, followUp };
}

/**
 * A running migrate-storage command's progress (POST /api/agent/commands/:id/progress): kept on the command and
 * signalled to live rollout pages. Only for this agent's leased migrations, and only for the CRD it was sent.
 */
export async function recordProgress(db: Db, agent: AgentIdentity, commandId: string, progress: CommandProgress) {
  const [c] = await db
    .select()
    .from(agentCommands)
    .where(and(eq(agentCommands.id, commandId), eq(agentCommands.clusterId, agent.clusterId), eq(agentCommands.organizationId, agent.organizationId)));
  if (!c || c.kind !== "migrate-storage") throw new DomainError("NOT_FOUND", "Migration not found");
  if (c.status !== "leased") throw new DomainError("CONFLICT", `Command is ${c.status}`);
  if (progress.crd !== migrationCrd(c)) throw new DomainError("CONFLICT", `This command migrates ${migrationCrd(c)}, not ${progress.crd}`);
  await db.update(agentCommands).set({ progress }).where(eq(agentCommands.id, c.id));
  if (c.rolloutId) await publishRollout(db, c.rolloutId);
  return { ok: true };
}

const lastLine = (s: string) => s.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 300) ?? "";

async function clusterName(db: Db, id: string) {
  const [c] = await db.select({ name: clusters.name }).from(clusters).where(eq(clusters.id, id));
  return c?.name ?? "cluster";
}

async function afterSuccess(db: Db, c: CommandRow): Promise<{ rolloutId: string; targetId: string } | null> {
  if (!c.targetId || !c.rolloutId) return null;
  const name = await clusterName(db, c.clusterId);
  if (c.purpose === "revert") {
    await TARGET_SET(db, c.targetId, { note: `Reverted by the agent: ${c.summary.replace(/^revert: /, "")}. CRDs were left as they are.` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} succeeded`, "safe", "revert_proposed");
    return null;
  }
  if (c.kind === "migrate-storage") return afterMigration(db, c, name);
  if (c.kind === "apply-crds") {
    await TARGET_SET(db, c.targetId, { note: `CRDs applied on ${name} (server-side apply, field manager charthouse); helm upgrade next` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} applied`, "info", "delivered");
    return null;
  }
  if (c.kind === "helm-upgrade") {
    await TARGET_SET(db, c.targetId, { status: "delivered", deliveryRef: `command:${c.id}`, note: `helm upgrade succeeded on ${name}; health comes from the agent's next report` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} succeeded`, "safe", "delivered");
  }
  if (c.kind === "helm-rollback") {
    // A rollback rollout's delivery (rollback-release.ts): helm rollback to the revision that ran the older version.
    await TARGET_SET(db, c.targetId, { status: "delivered", deliveryRef: `command:${c.id}`, note: `helm rollback succeeded on ${name} (CRDs left as they are); health comes from the agent's next report` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} succeeded`, "safe", "delivered");
  }
  if (c.kind === "helm-uninstall") {
    const p = c.payload as { release?: string; namespace?: string };
    await TARGET_SET(db, c.targetId, { status: "delivered", deliveryRef: `command:${c.id}`, note: `helm uninstall succeeded on ${name}; removed once the agent no longer reports ${p.namespace}/${p.release}` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} succeeded`, "safe", "delivered");
  }
  return null;
}

async function afterFailure(db: Db, c: CommandRow, why: string) {
  await cancelQueued(db, { dependsOn: c.id }, "charthouse", `${c.kind} it depends on failed`);
  if (!c.targetId || !c.rolloutId) return;
  const name = await clusterName(db, c.clusterId);
  if (c.purpose === "revert") {
    await TARGET_SET(db, c.targetId, { note: `Revert failed on ${name}: ${why}` });
    await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} failed: ${why}`, "breaking", "delivery_failed");
    return;
  }
  const after =
    c.kind === "apply-crds"
      ? " The release wasn't upgraded."
      : c.kind === "helm-upgrade"
        ? " --atomic rolled the release back."
        : c.kind === "helm-uninstall"
          ? " The release may be partly removed: check it on the cluster, then re-deliver."
          : c.kind === "migrate-storage"
            ? ` status.storedVersions is untouched and the release wasn't upgraded. Re-deliver to resume${c.progress?.cursor ? ` after ${c.progress.cursor}` : ""}.`
          : c.kind === "helm-rollback"
            ? " The release stays on the revision it ran; check it on the cluster, then re-deliver."
            : "";
  await TARGET_SET(db, c.targetId, { status: "failed", note: `${c.kind} failed on ${name}: ${why}.${after}` });
  await rolloutLog(db, c.rolloutId, "agent", `${name}: ${c.summary} failed: ${why}`, "breaking", "failed");
  await enforceFailureBudget(db, c.rolloutId);
}

// ---------------------------------------------------------------------------
// Reads

function summaryOf(c: CommandRow, cluster: string, rollout: string | null) {
  return {
    id: c.id,
    clusterId: c.clusterId,
    cluster,
    rollout,
    purpose: c.purpose,
    kind: c.kind,
    summary: c.summary,
    status: c.status,
    attempts: c.attempts,
    createdBy: c.createdBy,
    createdAt: c.createdAt.toISOString(),
    leasedAt: c.leasedAt?.toISOString() ?? null,
    finishedAt: c.finishedAt?.toISOString() ?? null,
    payloadSha256: c.payloadSha256,
    progress: c.kind === "migrate-storage" ? (c.result?.migration ?? c.progress ?? null) : null,
    result: c.result ? { outcome: c.result.outcome, exitCode: c.result.exitCode, message: c.result.message, stdoutTail: c.result.stdoutTail, stderrTail: c.result.stderrTail, durationMs: c.result.durationMs } : null,
  };
}
export type CommandSummary = ReturnType<typeof summaryOf>;

export async function listCommands(db: Db, orgId: OrgId, filter: { clusterId?: string; rolloutRef?: string; limit?: number }, visible?: Visible) {
  const conds = [eq(agentCommands.organizationId, orgId)];
  if (filter.clusterId) conds.push(eq(agentCommands.clusterId, (await clusterInOrg(db, orgId, filter.clusterId, visible)).id));
  if (filter.rolloutRef) {
    const r = await rolloutByRef(db, orgId, filter.rolloutRef);
    // A rollout none of whose targets the caller sees doesn't exist for it.
    if (visible) {
      const [seen] = await db
        .select({ id: rolloutTargets.id })
        .from(rolloutTargets)
        .where(and(eq(rolloutTargets.rolloutId, r.id), visibleIn(rolloutTargets.clusterId, visible)))
        .limit(1);
      if (!seen) throw new DomainError("NOT_FOUND", `Rollout ${filter.rolloutRef} not found`);
    }
    conds.push(eq(agentCommands.rolloutId, r.id));
  }
  const seenCond = visibleIn(agentCommands.clusterId, visible);
  if (seenCond) conds.push(seenCond);
  await expireCommands(db, { clusterId: filter.clusterId });
  const rows = await db
    .select({ c: agentCommands, cluster: clusters.name, rollout: rollouts.ref })
    .from(agentCommands)
    .innerJoin(clusters, eq(clusters.id, agentCommands.clusterId))
    .leftJoin(rollouts, eq(rollouts.id, agentCommands.rolloutId))
    .where(and(...conds))
    .orderBy(desc(agentCommands.createdAt))
    .limit(filter.limit ?? 50);
  return rows.map((r) => summaryOf(r.c, r.cluster, r.rollout));
}

/** Commands per rollout target, newest first (for the rollout page). */
export async function commandsForTargets(db: Db, rolloutId: string): Promise<Map<string, CommandSummary[]>> {
  const rows = await db
    .select({ c: agentCommands, cluster: clusters.name, rollout: rollouts.ref })
    .from(agentCommands)
    .innerJoin(clusters, eq(clusters.id, agentCommands.clusterId))
    .leftJoin(rollouts, eq(rollouts.id, agentCommands.rolloutId))
    .where(eq(agentCommands.rolloutId, rolloutId))
    .orderBy(desc(agentCommands.createdAt));
  const out = new Map<string, CommandSummary[]>();
  for (const r of rows) if (r.c.targetId) out.set(r.c.targetId, [...(out.get(r.c.targetId) ?? []), summaryOf(r.c, r.cluster, r.rollout)]);
  return out;
}

export async function listAudit(db: Db, orgId: OrgId, clusterId: string, limit = 100, visible?: Visible) {
  const c = await clusterInOrg(db, orgId, clusterId, visible);
  const rows = await db
    .select({ a: commandAudit, rollout: rollouts.ref })
    .from(commandAudit)
    .leftJoin(rollouts, eq(rollouts.id, commandAudit.rolloutId))
    .where(and(eq(commandAudit.clusterId, c.id), eq(commandAudit.organizationId, orgId)))
    .orderBy(desc(commandAudit.createdAt))
    .limit(limit);
  return rows.map(({ a, rollout }) => ({ id: a.id, commandId: a.commandId, rollout, actor: a.actor, action: a.action, message: a.message, at: a.createdAt.toISOString() }));
}
