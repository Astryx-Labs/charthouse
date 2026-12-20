/**
 * Git backup mirror: per organization, a snapshot of what lives only in
 * Charthouse, written as one commit on the `charthouse/backup` branch of one
 * of its GitOps repos (never the base branch, never merged; backup-writer.ts).
 *
 * Layout under the target's path prefix (README.md in the snapshot says the same):
 *   charts/<chart>/<version>/…        authored charts, unpacked source (published versions)
 *   charts/<chart>/draft/…            open drafts
 *   values/<chart>/<scope>.yaml       values layers, as written
 *   secrets/<chart>/keys.yaml         secret keys and editors' age public keys
 *   secrets/<chart>/<scope>.external.yaml   External Secrets KEYs and templates (no values)
 *   secrets/<chart>/<scope>.sops.yaml       SOPS ciphertext, byte for byte (no keys)
 *   rollouts/<ref>.json               plan summary, approvals, targets, events
 *   policy/{environments,freezes,charts}.yaml
 *   config/{clusters,gitops-repos,registries,secrets}.yaml   no credentials: secret names only
 *
 * Deterministic: sorted, no "taken at" timestamps, so unchanged data makes no
 * commit. Imported charts' archives aren't copied (their source has them;
 * archives stay in the BlobStore). Restore is manual: read the files back
 * (see the README written into the snapshot).
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { stringify } from "yaml";

import { record } from "./automation";
import { pushMirror, type MirrorResult } from "./backup-writer";
import { DomainError } from "./errors";
import { getRepo, type FileChange, type GitOpsDeps } from "./gitops";
import { organizationsFor } from "./org-jobs";
import { inOrgFleet, repoInOrg, type OrgId } from "./scope";
import { chartSecretsForBackup } from "./secrets";

const {
  backupTargets,
  charts,
  chartVersions,
  chartFiles,
  valuesLayers,
  clusters,
  gitopsRepos,
  ociRegistries,
  rollouts,
  rolloutTargets,
  rolloutApprovals,
  rolloutEvents,
  environments,
  freezes,
  chartPolicies,
  ageKeys,
  secretStores,
  clusterSecretSettings,
} = schema;

export const BACKUP_BRANCH = "charthouse/backup";
export const BACKUP_JOB = "backup";

// ---------------------------------------------------------------------------
// Deterministic serialization

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object" && !(v instanceof Date)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v instanceof Date ? v.toISOString() : v;
}
const yamlOf = (v: unknown) => stringify(sortKeys(v), { lineWidth: 0 });
const jsonOf = (v: unknown) => `${JSON.stringify(sortKeys(v), null, 2)}\n`;
const seg = (s: string) => s.replace(/[^A-Za-z0-9_@+=.-]+/g, "_").replace(/^\.+/, "_") || "_";

/** The snapshot's files (paths relative to the target's prefix), sorted by path. */
export async function buildSnapshot(db: Db, orgId: OrgId): Promise<FileChange[]> {
  const files: FileChange[] = [];
  const add = (path: string, content: string) => files.push({ path, content });

  const clusterRows = await db.select().from(clusters).where(inOrgFleet(orgId)).orderBy(asc(clusters.name));
  const clusterName = new Map(clusterRows.map((c) => [c.id, c.name]));
  const chartRows = await db.select().from(charts).where(eq(charts.organizationId, orgId)).orderBy(asc(charts.name));
  const chartIds = chartRows.map((c) => c.id);

  // Authored charts: unpacked source per version, and the open draft.
  const authored = chartRows.filter((c) => !c.sourceId);
  if (authored.length) {
    const versions = await db.select().from(chartVersions).where(inArray(chartVersions.chartId, authored.map((c) => c.id)));
    const fileRows = versions.length ? await db.select().from(chartFiles).where(inArray(chartFiles.chartVersionId, versions.map((v) => v.id))) : [];
    for (const v of versions) {
      const chart = authored.find((c) => c.id === v.chartId)!;
      const dir = `charts/${seg(chart.name)}/${v.status === "draft" ? "draft" : seg(v.version)}`;
      const own = fileRows.filter((f) => f.chartVersionId === v.id);
      if (!own.some((f) => f.path === "Chart.yaml")) add(`${dir}/Chart.yaml`, stringify(v.metadata, { lineWidth: 0 }));
      add(`${dir}/values.yaml`, v.valuesYaml);
      for (const f of own) add(`${dir}/${f.path.split("/").map(seg).join("/")}`, f.content);
      if (v.status === "deprecated") add(`${dir}/.charthouse-deprecated`, "deprecated\n");
    }
  }

  // Values layers, as written.
  if (chartIds.length) {
    const layers = await db.select().from(valuesLayers).where(inArray(valuesLayers.chartId, chartIds));
    for (const l of layers) {
      const chart = chartRows.find((c) => c.id === l.chartId)!;
      const scope = l.scopeKind === "cluster" ? `cluster-${clusterName.get(l.scopeValue) ?? l.scopeValue}` : `${l.scopeKind}-${l.scopeValue}`;
      add(`values/${seg(chart.name)}/${seg(scope)}.yaml`, l.valuesYaml);
    }
  }

  // Chart secrets: keys, External Secrets KEYs, SOPS ciphertext.
  for (const chart of chartRows) {
    const s = await chartSecretsForBackup(db, orgId, chart.id);
    if (!s.settings.keys.length && !s.settings.editors.length && !s.scopes.length) continue;
    const dir = `secrets/${seg(chart.name)}`;
    add(`${dir}/keys.yaml`, yamlOf({ keys: s.settings.keys, editors: s.settings.editors }));
    for (const sc of s.scopes) {
      const name = sc.scope.kind === "cluster" ? `cluster-${seg(clusterName.get(sc.scope.value) ?? sc.scope.value)}` : sc.slug;
      if (sc.external) add(`${dir}/${name}.external.yaml`, yamlOf({ scope: sc.scope, ...sc.external }));
      if (sc.sops) {
        add(`${dir}/${name}.sops.yaml`, sc.sops.document);
        if (sc.sops.valuesDocument) add(`${dir}/${name}.values.sops.yaml`, sc.sops.valuesDocument);
      }
    }
  }

  // Rollout history.
  const rolloutRows = await db.select().from(rollouts).where(eq(rollouts.organizationId, orgId));
  if (rolloutRows.length) {
    const ids = rolloutRows.map((r) => r.id);
    const [targets, approvals, events, versions] = await Promise.all([
      db.select().from(rolloutTargets).where(inArray(rolloutTargets.rolloutId, ids)),
      db.select().from(rolloutApprovals).where(inArray(rolloutApprovals.rolloutId, ids)),
      db.select().from(rolloutEvents).where(inArray(rolloutEvents.rolloutId, ids)),
      db.select({ id: chartVersions.id, version: chartVersions.version }).from(chartVersions).where(inArray(chartVersions.id, rolloutRows.map((r) => r.toVersionId))),
    ]);
    for (const r of rolloutRows) {
      const summary = Object.fromEntries(
        Object.entries(r.plan).map(([k, v]) => [k, Array.isArray(v) ? `${v.length} items` : v && typeof v === "object" ? `${Object.keys(v).length} entries` : v]),
      );
      add(
        `rollouts/${seg(r.ref)}.json`,
        jsonOf({
          ref: r.ref,
          chart: chartRows.find((c) => c.id === r.chartId)?.name ?? null,
          toVersion: versions.find((v) => v.id === r.toVersionId)?.version ?? null,
          status: r.status,
          severity: r.severity,
          slice: r.slice,
          currentWave: r.currentWave,
          approvalsRequired: r.approvalsRequired,
          acknowledged: r.acknowledgedBy ? { by: r.acknowledgedBy, at: r.acknowledgedAt } : null,
          createdBy: r.createdByName,
          createdAt: r.createdAt,
          plan: summary,
          approvals: approvals.filter((a) => a.rolloutId === r.id).map((a) => ({ user: a.userName, at: a.createdAt })).sort((a, b) => a.at.getTime() - b.at.getTime() || a.user.localeCompare(b.user)),
          targets: targets
            .filter((t) => t.rolloutId === r.id)
            .map((t) => ({ cluster: clusterName.get(t.clusterId) ?? t.clusterId, wave: t.wave, fromVersion: t.fromVersion, release: `${t.releaseNamespace}/${t.releaseName}`, status: t.status, deliveryRef: t.deliveryRef, prUrl: t.prUrl, note: t.note }))
            .sort((a, b) => a.wave - b.wave || a.cluster.localeCompare(b.cluster)),
          events: events
            .filter((e) => e.rolloutId === r.id)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
            .map((e) => ({ at: e.createdAt, actor: e.actor, kind: e.kind, tone: e.tone, message: e.message })),
        }),
      );
    }
  }

  // Policies.
  const [envs, frz, pols] = await Promise.all([
    db.select().from(environments).where(eq(environments.organizationId, orgId)).orderBy(asc(environments.rank), asc(environments.name)),
    db.select().from(freezes).where(eq(freezes.organizationId, orgId)).orderBy(asc(freezes.startsAt), asc(freezes.id)),
    chartIds.length ? db.select().from(chartPolicies).where(inArray(chartPolicies.chartId, chartIds)) : Promise.resolve([]),
  ]);
  add(
    "policy/environments.yaml",
    yamlOf(envs.map(({ id: _i, organizationId: _o, createdAt: _c, updatedAt: _u, updatedBy: _b, ...e }) => e)),
  );
  add("policy/freezes.yaml", yamlOf(frz.map(({ id: _i, organizationId: _o, createdBy: _c, createdAt: _a, ...f }) => f)));
  add(
    "policy/charts.yaml",
    yamlOf(
      pols
        .map(({ id: _i, chartId, createdAt: _c, updatedAt: _u, updatedBy: _b, ...p }) => ({ chart: chartRows.find((c) => c.id === chartId)?.name ?? chartId, ...p }))
        .sort((a, b) => a.chart.localeCompare(b.chart)),
    ),
  );

  // Config, without credentials (secret names only).
  const [repos, registries, keys, stores, optIns] = await Promise.all([
    db.select().from(gitopsRepos).where(eq(gitopsRepos.organizationId, orgId)).orderBy(asc(gitopsRepos.name)),
    db.select().from(ociRegistries).where(eq(ociRegistries.organizationId, orgId)).orderBy(asc(ociRegistries.name)),
    db.select().from(ageKeys).where(eq(ageKeys.organizationId, orgId)),
    db.select().from(secretStores).where(eq(secretStores.organizationId, orgId)),
    clusterRows.length ? db.select().from(clusterSecretSettings).where(inArray(clusterSecretSettings.clusterId, clusterRows.map((c) => c.id))) : Promise.resolve([]),
  ]);
  const scopeName = (kind: string, value: string) => (kind === "cluster" ? `cluster ${clusterName.get(value) ?? value}` : `environment ${value}`);
  add(
    "config/clusters.yaml",
    yamlOf(
      clusterRows.map((c) => ({
        name: c.name,
        environment: c.environment,
        region: c.region,
        driver: c.driver,
        labels: c.labels,
        apiServer: c.apiServer,
        gitopsRepo: repos.find((r) => r.id === c.gitopsRepoId)?.name ?? null,
      })),
    ),
  );
  add(
    "config/gitops-repos.yaml",
    yamlOf(repos.map((r) => ({ name: r.name, provider: r.provider, url: r.url, apiUrl: r.apiUrl, baseBranch: r.baseBranch, pathPrefix: r.pathPrefix, auth: r.auth, credentialsRef: r.credentialsRef }))),
  );
  add(
    "config/registries.yaml",
    yamlOf(registries.map((r) => ({ name: r.name, url: r.url, provider: r.provider, options: r.options, credentialsRef: r.credentialsRef, pullSecretName: r.pullSecretName }))),
  );
  add(
    "config/secrets.yaml",
    yamlOf({
      ageKeys: keys.map((k) => ({ scope: scopeName(k.scopeKind, k.scopeValue), name: k.name, recipient: k.recipient })).sort((a, b) => a.scope.localeCompare(b.scope) || a.recipient.localeCompare(b.recipient)),
      stores: stores.map((s) => ({ scope: scopeName(s.scopeKind, s.scopeValue), kind: s.kind, nameTemplate: s.nameTemplate, provider: s.provider })).sort((a, b) => a.scope.localeCompare(b.scope)),
      clusters: optIns
        .map((o) => ({ cluster: clusterName.get(o.clusterId) ?? o.clusterId, decryptInCluster: o.decryptInCluster, readSecretsInCluster: o.readSecretsInCluster, argocdSopsPlugin: o.argocdSopsPlugin }))
        .sort((a, b) => a.cluster.localeCompare(b.cluster)),
    }),
  );

  add("README.md", README);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const README = `# Charthouse backup

Written by Charthouse to the \`${BACKUP_BRANCH}\` branch: a mirror, replaced on
every run, never merged. Unchanged data makes no new commit, so the branch
history is the history of changes.

- \`charts/<chart>/<version>/\`: authored charts, unpacked (\`draft/\` is the open draft).
  Package one with \`helm package charts/<chart>/<version>\`.
- \`values/<chart>/<scope>.yaml\`: values layers (environment, label, cluster).
- \`secrets/<chart>/\`: secret keys, External Secrets KEYs and naming templates,
  and SOPS ciphertext. No secret values and no private keys: decrypt a
  \`.sops.yaml\` with \`sops -d\` and an age identity that is one of its recipients.
- \`rollouts/<ref>.json\`: each rollout's plan summary, approvals, targets and events.
- \`policy/\`: environments (pipeline, approvals, promotion), freezes, fleet version policies.
- \`config/\`: clusters, GitOps repos, registries, age public keys, secret store references.
  Credentials are names of Kubernetes secrets only.

Restoring is manual: recreate the configuration in Charthouse, import chart
versions (\`helm package\` then import the archive) and paste values layers back.
Imported charts' archives are not here: re-import them from their source.
`;

// ---------------------------------------------------------------------------
// Settings and runs

export async function getBackup(db: Db, orgId: OrgId) {
  const [row] = await db.select().from(backupTargets).where(eq(backupTargets.organizationId, orgId));
  if (!row) return null;
  const [repo] = await db.select({ name: gitopsRepos.name, url: gitopsRepos.url }).from(gitopsRepos).where(and(eq(gitopsRepos.id, row.repoId), eq(gitopsRepos.organizationId, orgId)));
  return {
    repoId: row.repoId,
    repoName: repo?.name ?? "(removed)",
    repoUrl: repo?.url ?? null,
    branch: BACKUP_BRANCH,
    pathPrefix: row.pathPrefix,
    intervalMinutes: row.intervalMinutes,
    enabled: row.enabled,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    lastStatus: row.lastStatus,
    lastChanged: row.lastChanged,
    lastCommit: row.lastCommit,
    lastFiles: row.lastFiles,
    lastMessage: row.lastMessage,
    updatedBy: row.updatedBy,
  };
}

export async function saveBackup(db: Db, orgId: OrgId, input: { repoId: string; pathPrefix: string; intervalMinutes: number; enabled: boolean }, by: string) {
  await repoInOrg(db, orgId, input.repoId);
  const pathPrefix = input.pathPrefix.trim().replace(/^\/+|\/+$/g, "");
  if (pathPrefix && !pathPrefix.split("/").every((p) => /^[A-Za-z0-9_@+=-][A-Za-z0-9._@+=-]*$/.test(p))) throw new DomainError("INVALID_CHART", "Path prefix: plain folder names", { problems: [{ field: "pathPrefix", message: "invalid path" }] });
  if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 15 || input.intervalMinutes > 7 * 24 * 60) throw new DomainError("INVALID_CHART", "Interval: 15 minutes to 7 days", { problems: [{ field: "intervalMinutes", message: "out of range" }] });
  const values = { repoId: input.repoId, pathPrefix, intervalMinutes: input.intervalMinutes, enabled: input.enabled, updatedBy: by };
  await db.insert(backupTargets).values({ organizationId: orgId, ...values }).onConflictDoUpdate({ target: backupTargets.organizationId, set: values });
}

export async function deleteBackup(db: Db, orgId: OrgId) {
  await db.delete(backupTargets).where(eq(backupTargets.organizationId, orgId));
}

/** Write the snapshot now. Records the outcome on the target and in the automation log; throws on failure. */
export async function runBackup(db: Db, orgId: OrgId, deps: GitOpsDeps, by = "automation"): Promise<MirrorResult> {
  const [target] = await db.select().from(backupTargets).where(eq(backupTargets.organizationId, orgId));
  if (!target) throw new DomainError("NOT_FOUND", "No backup configured");
  const now = new Date();
  try {
    const repo = await getRepo(db, orgId, target.repoId);
    const snapshot = await buildSnapshot(db, orgId);
    const prefix = target.pathPrefix;
    const files = snapshot.map((f) => ({ path: prefix ? `${prefix}/${f.path}` : f.path, content: f.content }));
    const out = await pushMirror(repo, deps, { branch: BACKUP_BRANCH, files, message: `Charthouse backup (${files.length} files)\n\nRun by ${by}.` });
    await db
      .update(backupTargets)
      .set({ lastRunAt: now, lastStatus: "ok", lastChanged: out.changed, lastCommit: out.commit, lastFiles: out.files, lastMessage: out.changed ? `Committed ${out.commit?.slice(0, 12)}` : "No changes since the last backup" })
      .where(eq(backupTargets.organizationId, orgId));
    if (out.changed) await record(db, orgId, BACKUP_JOB, repo.name, `Backed up ${out.files} files to ${BACKUP_BRANCH} (${out.commit?.slice(0, 12)})`);
    return out;
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    await db.update(backupTargets).set({ lastRunAt: now, lastStatus: "failed", lastMessage: message.slice(0, 1000) }).where(eq(backupTargets.organizationId, orgId));
    await record(db, orgId, BACKUP_JOB, "backup", message, "failed");
    throw err;
  }
}

/** The job: every organization (not paused) whose backup is enabled and due. */
export async function backupTick(db: Db, deps: GitOpsDeps, now = new Date()) {
  const out = { due: 0, changed: 0, unchanged: 0, failed: 0 };
  for (const orgId of await organizationsFor(db, BACKUP_JOB)) {
    const [t] = await db.select().from(backupTargets).where(and(eq(backupTargets.organizationId, orgId), eq(backupTargets.enabled, true)));
    if (!t) continue;
    if (t.lastRunAt && t.lastRunAt.getTime() + t.intervalMinutes * 60_000 > now.getTime()) continue;
    out.due++;
    try {
      const r = await runBackup(db, orgId, deps);
      if (r.changed) out.changed++;
      else out.unchanged++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

