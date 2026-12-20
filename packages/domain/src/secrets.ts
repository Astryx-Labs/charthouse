/**
 * Chart secrets (packages/core/src/secrets.ts has the model and the per-driver
 * rules): age public keys per environment / cluster, External Secrets stores,
 * per-cluster opt-ins, and per chart its secret keys and, per scope, ESO
 * references and/or one SOPS-encrypted Secret manifest.
 *
 * The hub never sees a secret: references aren't secrets, SOPS documents are
 * encrypted in the browser, and anything that isn't valid SOPS ciphertext is
 * refused. It never holds a private key either (pasting one is refused).
 */
import { applicableLayers, type ClusterFacts, type LayerScope } from "@charthouse/core/values";
import {
  checkExternalScope,
  checkStoreTemplate,
  DEFAULT_STORE_TEMPLATE,
  checkKeySpecs,
  planSecrets,
  recipientDrift,
  requiredRecipients,
  scopeSlug,
  secretNameFor,
  SECRET_PATH,
  SECRET_PROVIDERS,
  type ClusterSecretFacts,
  type ExternalScope,
  type ScopeSecrets,
  type SecretKeySpec,
  type SecretPlan,
  type SecretProvider,
} from "@charthouse/core/secrets";
import { checkSecretDocument, checkSopsDocument, isAgeIdentity, isAgeRecipient } from "@charthouse/core/sops";
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import { parse } from "yaml";

import { DomainError } from "./errors";
import { chartInOrg, clusterInOrg, inOrgFleet, onlyVisible, type OrgId, type Visible } from "./scope";
import { releaseKey } from "./release-key";

const { ageKeys, secretStores, clusterSecretSettings, chartSecretSettings, chartSecrets, clusters, charts, observedReleases } = schema;

type Actor = string;
const invalid = (field: string, message: string) => new DomainError("INVALID_CHART", message, { problems: [{ field, message }] });
const ENV = /^[a-z0-9][-a-z0-9]{0,62}$/;
const NAME = /^[A-Za-z0-9][-A-Za-z0-9 ._@]{0,62}$/;

function checkRecipient(recipient: string) {
  if (isAgeIdentity(recipient) || recipient.trim().startsWith("AGE-SECRET-KEY")) throw invalid("recipient", "That's an age PRIVATE key: never paste it into Charthouse. Use the public key (age1…), from age-keygen -y");
  if (!isAgeRecipient(recipient)) throw invalid("recipient", "Not an age public key (age1… X25519)");
}

async function checkKeyScope(db: Db, orgId: OrgId, kind: "environment" | "cluster", value: string) {
  if (kind === "environment" && !ENV.test(value)) throw invalid("scope", "Environment: lowercase letters, digits and dashes");
  if (kind === "cluster") await clusterInOrg(db, orgId, value);
}

// ---------------------------------------------------------------------------
// age keys

export async function listAgeKeys(db: Db, orgId: OrgId) {
  const names = await clusterNames(db, orgId);
  const rows = await db.select().from(ageKeys).where(eq(ageKeys.organizationId, orgId)).orderBy(asc(ageKeys.scopeKind), asc(ageKeys.scopeValue), asc(ageKeys.name));
  return rows.map((r) => ({
    id: r.id,
    scope: { kind: r.scopeKind, value: r.scopeValue },
    scopeLabel: r.scopeKind === "cluster" ? `cluster ${names.get(r.scopeValue) ?? "(removed)"}` : `environment ${r.scopeValue}`,
    name: r.name,
    recipient: r.recipient,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
  }));
}

export async function addAgeKey(db: Db, orgId: OrgId, input: { scope: { kind: "environment" | "cluster"; value: string }; name: string; recipient: string }, by: Actor) {
  const recipient = input.recipient.trim();
  checkRecipient(recipient);
  if (!NAME.test(input.name)) throw invalid("name", "Name: up to 63 letters, digits, spaces, dots, dashes");
  await checkKeyScope(db, orgId, input.scope.kind, input.scope.value);
  const [row] = await db
    .insert(ageKeys)
    .values({ organizationId: orgId, scopeKind: input.scope.kind, scopeValue: input.scope.value, name: input.name, recipient, createdBy: by })
    .onConflictDoNothing()
    .returning({ id: ageKeys.id });
  if (!row) throw new DomainError("CONFLICT", "That key is already registered for this scope");
  return { id: row.id };
}

export async function deleteAgeKey(db: Db, orgId: OrgId, id: string) {
  const rows = await db.delete(ageKeys).where(and(eq(ageKeys.id, id), eq(ageKeys.organizationId, orgId))).returning({ id: ageKeys.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Key not found");
}

// ---------------------------------------------------------------------------
// Secret stores (External Secrets Operator)

export async function listStores(db: Db, orgId: OrgId) {
  const names = await clusterNames(db, orgId);
  const rows = await db.select().from(secretStores).where(eq(secretStores.organizationId, orgId)).orderBy(asc(secretStores.scopeKind), asc(secretStores.scopeValue));
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    nameTemplate: r.nameTemplate,
    provider: r.provider as SecretProvider,
    scope: { kind: r.scopeKind, value: r.scopeValue },
    scopeLabel: r.scopeKind === "cluster" ? `cluster ${names.get(r.scopeValue) ?? "(removed)"}` : `environment ${r.scopeValue}`,
    createdBy: r.createdBy,
  }));
}

/** Set the store reference for an environment or cluster (one per scope; replaces). Charthouse never creates the store. */
export async function setStore(db: Db, orgId: OrgId, input: { kind: "SecretStore" | "ClusterSecretStore"; nameTemplate: string; provider: SecretProvider; scope: { kind: "environment" | "cluster"; value: string } }, by: Actor) {
  const nameTemplate = input.nameTemplate.trim() || DEFAULT_STORE_TEMPLATE;
  const problems = checkStoreTemplate(nameTemplate);
  if (problems.length) throw invalid("nameTemplate", problems.join("; "));
  if (!SECRET_PROVIDERS.includes(input.provider)) throw invalid("provider", "Unknown provider");
  await checkKeyScope(db, orgId, input.scope.kind, input.scope.value);
  const values = { kind: input.kind, nameTemplate, provider: input.provider, createdBy: by };
  const [row] = await db
    .insert(secretStores)
    .values({ organizationId: orgId, scopeKind: input.scope.kind, scopeValue: input.scope.value, ...values })
    .onConflictDoUpdate({ target: [secretStores.organizationId, secretStores.scopeKind, secretStores.scopeValue], set: values })
    .returning({ id: secretStores.id });
  return { id: row!.id };
}

export async function deleteStore(db: Db, orgId: OrgId, id: string) {
  const rows = await db.delete(secretStores).where(and(eq(secretStores.id, id), eq(secretStores.organizationId, orgId))).returning({ id: secretStores.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Store not found");
}

// ---------------------------------------------------------------------------
// Per-cluster opt-ins and facts

async function clusterNames(db: Db, orgId: OrgId) {
  return new Map((await db.select({ id: clusters.id, name: clusters.name }).from(clusters).where(eq(clusters.organizationId, orgId))).map((c) => [c.id, c.name]));
}

/** Every cluster of the organization with its keys, stores and opt-ins, as planSecrets needs them. */
export async function clusterSecretFacts(db: Db, orgId: OrgId): Promise<ClusterSecretFacts[]> {
  const [cs, keys, stores] = await Promise.all([
    db.select({ c: clusters, s: clusterSecretSettings }).from(clusters).leftJoin(clusterSecretSettings, eq(clusterSecretSettings.clusterId, clusters.id)).where(inOrgFleet(orgId)).orderBy(asc(clusters.name)),
    db.select().from(ageKeys).where(eq(ageKeys.organizationId, orgId)),
    db.select().from(secretStores).where(eq(secretStores.organizationId, orgId)),
  ]);
  const covers = (kind: string, value: string, c: typeof clusters.$inferSelect) => (kind === "cluster" ? value === c.id : value === c.environment);
  return cs.map(({ c, s }) => ({
    id: c.id,
    name: c.name,
    environment: c.environment,
    labels: c.labels,
    driver: c.driver,
    ageRecipients: [...new Set(keys.filter((k) => covers(k.scopeKind, k.scopeValue, c)).map((k) => k.recipient))].sort(),
    store: (() => {
      const st = stores.find((s) => s.scopeKind === "cluster" && s.scopeValue === c.id) ?? stores.find((s) => s.scopeKind === "environment" && s.scopeValue === c.environment);
      return st ? { kind: st.kind, nameTemplate: st.nameTemplate, provider: st.provider as SecretProvider } : null;
    })(),
    decryptInCluster: s?.decryptInCluster ?? false,
    readSecretsInCluster: s?.readSecretsInCluster ?? false,
    argocdSopsPlugin: s?.argocdSopsPlugin ?? false,
  }));
}

export async function listClusterSettings(db: Db, orgId: OrgId, visible?: Visible) {
  return onlyVisible(await clusterSecretFacts(db, orgId), visible, (c) => c.id).map((c) => ({
    id: c.id,
    name: c.name,
    environment: c.environment,
    driver: c.driver,
    ageKeys: c.ageRecipients.length,
    store: c.store ? `${c.store.kind} ${c.store.nameTemplate} (${c.store.provider})` : null,
    decryptInCluster: c.decryptInCluster,
    readSecretsInCluster: c.readSecretsInCluster,
    argocdSopsPlugin: c.argocdSopsPlugin,
  }));
}

export async function setClusterSettings(db: Db, orgId: OrgId, clusterId: string, input: { decryptInCluster: boolean; readSecretsInCluster: boolean; argocdSopsPlugin: boolean }, by: Actor) {
  const c = await clusterInOrg(db, orgId, clusterId);
  if (input.argocdSopsPlugin && c.driver !== "argocd") throw new DomainError("CONFLICT", "The SOPS plugin flag is for Argo CD clusters");
  const values = { decryptInCluster: input.decryptInCluster, readSecretsInCluster: input.readSecretsInCluster, argocdSopsPlugin: input.argocdSopsPlugin, updatedBy: by };
  await db.insert(clusterSecretSettings).values({ clusterId, ...values }).onConflictDoUpdate({ target: clusterSecretSettings.clusterId, set: values });
}

// ---------------------------------------------------------------------------
// Chart secrets

function checkScope(scope: LayerScope) {
  if (scope.kind === "environment" && !ENV.test(scope.value)) throw invalid("scope", "Environment: lowercase letters, digits and dashes");
  if (scope.kind === "label" && !/^[A-Za-z0-9._/-]{1,63}=[A-Za-z0-9._-]{0,63}$/.test(scope.value)) throw invalid("scope", "Label: key=value");
}

const fingerprint = (recipients: string[]) => createHash("sha256").update([...recipients].sort().join("\n")).digest("hex");

async function settingsOf(db: Db, chartId: string) {
  const [row] = await db.select().from(chartSecretSettings).where(eq(chartSecretSettings.chartId, chartId));
  return { keys: (row?.keys ?? []) as SecretKeySpec[], editors: row?.editors ?? [], updatedBy: row?.updatedBy ?? null };
}

export async function setChartSecretSettings(db: Db, orgId: OrgId, chartId: string, input: { keys: SecretKeySpec[]; editors: { name: string; recipient: string }[] }, by: Actor) {
  await chartInOrg(db, orgId, chartId);
  const keys = input.keys.map((k) => ({ key: k.key.trim(), mode: k.mode, valuePath: k.valuePath?.trim() || null }));
  const problems = checkKeySpecs(keys);
  if (problems.length) throw new DomainError("INVALID_CHART", problems.join("; "), { problems: problems.map((m) => ({ field: "keys", message: m })) });
  const editors = input.editors.map((e) => ({ name: e.name.trim(), recipient: e.recipient.trim() }));
  for (const e of editors) {
    checkRecipient(e.recipient);
    if (!NAME.test(e.name)) throw invalid("editors", "Editor name: up to 63 letters, digits, spaces, dots, dashes");
  }
  await db.insert(chartSecretSettings).values({ chartId, keys, editors, updatedBy: by }).onConflictDoUpdate({ target: chartSecretSettings.chartId, set: { keys, editors, updatedBy: by } });
}

/** Release identity for a scope: the chart name, and the namespace its covered clusters run it in (when they agree). */
async function scopeRelease(db: Db, chartName: string, coveredIds: string[]) {
  if (!coveredIds.length) return { name: chartName, namespace: chartName };
  const seen = await db
    .select({ name: releaseKey.name, namespace: releaseKey.namespace })
    .from(observedReleases)
    .where(and(inArray(observedReleases.clusterId, coveredIds), eq(observedReleases.chart, chartName)));
  const namespaces = [...new Set(seen.map((s) => s.namespace))];
  const names = [...new Set(seen.map((s) => s.name))];
  return { name: names.length === 1 ? names[0]! : chartName, namespace: namespaces.length === 1 ? namespaces[0]! : chartName };
}

/** What the browser needs to encrypt a scope's secrets: the recipients, and the Secret's name and namespace. */
export async function scopeTarget(db: Db, orgId: OrgId, chartId: string, scope: LayerScope, visible?: Visible) {
  const chart = await chartInOrg(db, orgId, chartId);
  checkScope(scope);
  if (scope.kind === "cluster") await clusterInOrg(db, orgId, scope.value, visible);
  const facts = await clusterSecretFacts(db, orgId);
  const settings = await settingsOf(db, chartId);
  const covered = facts.filter((c) => applicableLayers([{ scope }], c).length > 0);
  const release = await scopeRelease(db, chart.name, covered.map((c) => c.id));
  const recipients = requiredRecipients(scope, facts, settings.editors.map((e) => e.recipient));
  const keyNames = new Map<string, string>();
  for (const k of await db.select().from(ageKeys).where(eq(ageKeys.organizationId, orgId))) keyNames.set(k.recipient, k.name);
  for (const e of settings.editors) keyNames.set(e.recipient, `editor ${e.name}`);
  const clusterName = scope.kind === "cluster" ? covered[0]?.name : undefined;
  return {
    secretName: secretNameFor(release.name, scope, clusterName),
    namespace: release.namespace,
    recipients: recipients.map((r) => ({ recipient: r, name: keyNames.get(r) ?? "" })),
    clusters: onlyVisible(covered, visible, (c) => c.id).map((c) => ({ name: c.name, hasKey: c.ageRecipients.length > 0 })),
  };
}

export type SaveChartSecretInput = {
  chartId: string;
  scope: LayerScope;
  /** External Secrets KEYs for this scope, or null for none. */
  external: ExternalScope | null;
  /** undefined: keep the stored SOPS document; null: remove it; otherwise the new one (browser-encrypted). */
  sops?: { document: string; valuesDocument?: string | null } | null;
};

export async function saveChartSecret(db: Db, orgId: OrgId, input: SaveChartSecretInput, by: Actor) {
  await chartInOrg(db, orgId, input.chartId);
  checkScope(input.scope);
  if (input.scope.kind === "cluster") await clusterInOrg(db, orgId, input.scope.value);
  const settings = await settingsOf(db, input.chartId);
  const specs = new Map(settings.keys.map((k) => [k.key, k]));
  const problems: string[] = [];

  // External KEYs: declared keys, valid templates (stores are checked per target at plan time).
  const external: ExternalScope | null = input.external?.keys.length
    ? {
        keys: input.external.keys.map((k) => k.trim()),
        prefixTemplate: input.external.prefixTemplate?.trim() || null,
        nameTemplate: input.external.nameTemplate?.trim() || null,
        ...(input.external.overrides && Object.keys(input.external.overrides).length ? { overrides: input.external.overrides } : {}),
      }
    : null;
  if (external) {
    problems.push(...checkExternalScope(external));
    for (const key of external.keys) if (!specs.has(key)) problems.push(`${key}: not one of the chart's secret keys`);
  }

  const [existing] = await db
    .select()
    .from(chartSecrets)
    .where(and(eq(chartSecrets.chartId, input.chartId), eq(chartSecrets.scopeKind, input.scope.kind), eq(chartSecrets.scopeValue, input.scope.value)));

  let sops: { document: string | null; valuesDocument: string | null; name: string | null; namespace: string | null; keys: string[]; recipients: string[] } = existing
    ? { document: existing.sopsDocument, valuesDocument: existing.sopsValuesDocument, name: existing.sopsName, namespace: existing.sopsNamespace, keys: existing.sopsKeys, recipients: existing.recipients }
    : { document: null, valuesDocument: null, name: null, namespace: null, keys: [], recipients: [] };

  if (input.sops === null) sops = { document: null, valuesDocument: null, name: null, namespace: null, keys: [], recipients: [] };
  else if (input.sops) {
    if (Buffer.byteLength(input.sops.document) > 256 * 1024) throw invalid("sops", "A SOPS document is limited to 256 KiB");
    const check = checkSecretDocument(input.sops.document);
    if (!check.ok) throw new DomainError("INVALID_CHART", `Not an accepted SOPS document (plaintext is never accepted): ${check.problems.join("; ")}`, { problems: check.problems.map((m) => ({ field: "sops", message: m })) });
    const target = await scopeTarget(db, orgId, input.chartId, input.scope);
    const slug = scopeSlug(input.scope, input.scope.kind === "cluster" ? (await clusterInOrg(db, orgId, input.scope.value)).name : undefined);
    if (!check.name!.endsWith(`-secrets-${slug}`)) problems.push(`metadata.name must end with -secrets-${slug} (suggested: ${target.secretName})`);
    for (const k of check.keys) if (!specs.has(k)) problems.push(`${k}: not one of the chart's secret keys`);
    const missing = target.recipients.map((r) => r.recipient).filter((r) => !check.recipients.includes(r));
    if (missing.length) problems.push(`Not encrypted to every required recipient (missing ${missing.map((m) => `${m.slice(0, 12)}…`).join(", ")}): encrypt again with the current recipients`);
    let valuesDocument: string | null = null;
    if (input.sops.valuesDocument) {
      const v = checkSopsDocument(input.sops.valuesDocument);
      if (!v.ok) problems.push(...v.problems.map((p) => `values document: ${p}`));
      const tree = parse(input.sops.valuesDocument) as Record<string, unknown>;
      const leaves: string[] = [];
      const walk = (n: unknown, path: string[]) => {
        if (n && typeof n === "object" && !Array.isArray(n)) for (const [k, c] of Object.entries(n)) walk(c, [...path, k]);
        else leaves.push(path.join("."));
      };
      const { sops: _meta, ...body } = tree;
      walk(body, []);
      const targets = new Map(settings.keys.filter((k) => k.mode === "values").map((k) => [k.valuePath || k.key, k.key]));
      for (const l of leaves) if (!targets.has(l) || !check.keys.includes(targets.get(l)!)) problems.push(`values document: ${l} isn't the value path of a values-mode key of this scope`);
      if ([...v.recipients].sort().join() !== [...check.recipients].sort().join()) problems.push("values document: encrypted to different recipients than the Secret");
      valuesDocument = input.sops.valuesDocument;
    }
    sops = { document: input.sops.document, valuesDocument, name: check.name, namespace: check.namespace, keys: check.keys, recipients: check.recipients };
  }

  const overlap = sops.keys.filter((k) => external?.keys.includes(k));
  if (overlap.length) problems.push(`${overlap.join(", ")}: set both as an external KEY and in the SOPS document; pick one backend per key`);
  if (!external && !sops.document) problems.push("Nothing to save: add external KEYs or SOPS values (or delete the scope)");
  if (problems.length) throw new DomainError("INVALID_CHART", problems.join("; "), { problems: problems.map((m) => ({ field: "secrets", message: m })) });

  const values = {
    external,
    sopsDocument: sops.document,
    sopsValuesDocument: sops.valuesDocument,
    sopsName: sops.name,
    sopsNamespace: sops.namespace,
    sopsKeys: sops.keys,
    recipients: sops.recipients,
    recipientsFingerprint: sops.document ? fingerprint(sops.recipients) : null,
    updatedBy: by,
  };
  if (existing) {
    await db.update(chartSecrets).set(values).where(eq(chartSecrets.id, existing.id));
    return { id: existing.id };
  }
  const [row] = await db.insert(chartSecrets).values({ chartId: input.chartId, scopeKind: input.scope.kind, scopeValue: input.scope.value, ...values }).returning({ id: chartSecrets.id });
  return { id: row!.id };
}

export async function deleteChartSecret(db: Db, orgId: OrgId, id: string) {
  const rows = await db
    .delete(chartSecrets)
    .where(and(eq(chartSecrets.id, id), inArray(chartSecrets.chartId, db.select({ id: charts.id }).from(charts).where(eq(charts.organizationId, orgId)))))
    .returning({ id: chartSecrets.id });
  if (!rows.length) throw new DomainError("NOT_FOUND", "Secrets not found");
}

async function scopeRows(db: Db, orgId: OrgId, chartId: string) {
  const names = await clusterNames(db, orgId);
  const rows = await db.select().from(chartSecrets).where(eq(chartSecrets.chartId, chartId)).orderBy(asc(chartSecrets.scopeKind), asc(chartSecrets.scopeValue));
  return rows.map((r) => ({ row: r, label: r.scopeKind === "cluster" ? `cluster ${names.get(r.scopeValue) ?? "(removed)"}` : `${r.scopeKind} ${r.scopeValue}` }));
}

const toScope = (r: typeof chartSecrets.$inferSelect, label: string): ScopeSecrets => ({
  scope: { kind: r.scopeKind, value: r.scopeValue } as LayerScope,
  label,
  external: (r.external as ExternalScope | null) ?? null,
  sops:
    r.sopsDocument && r.sopsName && r.sopsNamespace
      ? { name: r.sopsName, namespace: r.sopsNamespace, keys: r.sopsKeys, recipients: r.recipients, document: r.sopsDocument, valuesDocument: r.sopsValuesDocument }
      : null,
});

/** The chart's Secrets tab: keys, editors, and each scope with what needs re-encrypting. */
export async function getChartSecrets(db: Db, orgId: OrgId, chartId: string) {
  await chartInOrg(db, orgId, chartId);
  const [settings, rows, facts] = await Promise.all([settingsOf(db, chartId), scopeRows(db, orgId, chartId), clusterSecretFacts(db, orgId)]);
  const editors = settings.editors.map((e) => e.recipient);
  const order = { environment: 0, label: 1, cluster: 2 } as const;
  return {
    keys: settings.keys.map((k) => ({ key: k.key, mode: k.mode, valuePath: k.valuePath ?? null })),
    editors: settings.editors,
    scopes: rows
      .map(({ row: r, label }) => {
        const need = r.sopsDocument ? requiredRecipients({ kind: r.scopeKind, value: r.scopeValue } as LayerScope, facts, editors) : [];
        const drift = r.sopsDocument ? recipientDrift(r.recipients, need) : { missing: [], extra: [], needsReencryption: false };
        return {
          id: r.id,
          scope: { kind: r.scopeKind, value: r.scopeValue } as LayerScope,
          label,
          external: (r.external as ExternalScope | null) ?? null,
          sops: r.sopsDocument
            ? { name: r.sopsName!, namespace: r.sopsNamespace!, keys: r.sopsKeys, recipients: r.recipients, document: r.sopsDocument, hasValuesDocument: !!r.sopsValuesDocument }
            : null,
          needsReencryption: drift.needsReencryption,
          missingRecipients: drift.missing,
          staleRecipients: drift.extra,
          updatedBy: r.updatedBy,
          updatedAt: r.updatedAt.toISOString(),
        };
      })
      .sort((a, b) => order[a.scope.kind] - order[b.scope.kind] || a.label.localeCompare(b.label)),
  };
}

/** The secrets plan for one target: what to deliver, who decrypts, and why it's held. For the values preview, rollout plans and delivery. */
export async function secretPlanFor(db: Db, orgId: OrgId, input: { chartId: string; clusterId: string; release: { name: string; namespace: string } }): Promise<SecretPlan> {
  const chart = await chartInOrg(db, orgId, input.chartId);
  const [settings, rows, facts] = await Promise.all([settingsOf(db, input.chartId), scopeRows(db, orgId, input.chartId), clusterSecretFacts(db, orgId)]);
  const cluster = facts.find((c) => c.id === input.clusterId);
  if (!cluster) throw new DomainError("NOT_FOUND", "Cluster not found");
  return planSecrets({ chart: chart.name, specs: settings.keys, scopes: rows.map(({ row, label }) => toScope(row, label)), cluster, release: input.release });
}

/** secretPlanFor for many targets of one chart (rollout plans), keyed by cluster id. Clusters outside the org are left out. */
export async function secretPlansFor(db: Db, orgId: OrgId, chartId: string, targets: { clusterId: string; release: { name: string; namespace: string } }[]): Promise<Map<string, SecretPlan>> {
  const out = new Map<string, SecretPlan>();
  if (!targets.length) return out;
  const chart = await chartInOrg(db, orgId, chartId);
  const [settings, rows, facts] = await Promise.all([settingsOf(db, chartId), scopeRows(db, orgId, chartId), clusterSecretFacts(db, orgId)]);
  const scopes = rows.map(({ row, label }) => toScope(row, label));
  const byId = new Map(facts.map((c) => [c.id, c]));
  for (const t of targets) {
    const cluster = byId.get(t.clusterId);
    if (cluster) out.set(t.clusterId, planSecrets({ chart: chart.name, specs: settings.keys, scopes, cluster, release: t.release }));
  }
  return out;
}

/** All of a chart's stored secrets, for the backup mirror: references and ciphertext only. */
export async function chartSecretsForBackup(db: Db, orgId: OrgId, chartId: string) {
  const [settings, rows] = await Promise.all([settingsOf(db, chartId), scopeRows(db, orgId, chartId)]);
  return { settings, scopes: rows.map(({ row, label }) => ({ ...toScope(row, label), slug: scopeSlug({ kind: row.scopeKind, value: row.scopeValue } as LayerScope) })) };
}

export type { ClusterFacts, SecretPlan };
export { SECRET_PATH };
