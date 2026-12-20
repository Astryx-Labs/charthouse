/**
 * Chart secrets. Each chart owns its secret keys (KEY names such as
 * `MAPBOX_TOKEN`, or dotted paths such as `auth.password`; each is also the
 * Secret data key) and, per scope (environment → label → cluster, the same
 * precedence as values layers), where each key's value comes from. Two
 * backends behind one model, chosen per key per scope:
 *
 * - `external`: the External Secrets Operator fetches the KEY from a secret
 *   manager. The scope stores KEY names and naming templates; the cluster's
 *   store reference (kind + name template, default `SecretStore`
 *   `{namespace}-secret-store`, and provider) is registered per cluster or
 *   environment. Charthouse never creates stores and stores no values.
 * - `sops`: the browser encrypts the scope's values into a SOPS Secret manifest
 *   (age recipients: the clusters' keys plus the chart's editors). The hub
 *   stores ciphertext only and never holds a private key.
 *
 * Each key is consumed one of two ways:
 * - `secret`: the chart reads a Kubernetes Secret; Charthouse sets the key's
 *   `valuePath` (a non-secret value, e.g. `auth.existingSecret`) to its name.
 * - `values`: the value is merged into the Helm values at `valuePath` (default: the key).
 *
 * Per driver (planSecrets decides; holds explain what's missing):
 *
 * | driver            | external                                   | sops                                                        |
 * | ----------------- | ------------------------------------------ | ----------------------------------------------------------- |
 * | flux              | ExternalSecret in Git; values via valuesFrom | encrypted Secret in Git, Kustomization `decryption`; valuesFrom |
 * | argocd            | ExternalSecret in Git; secret mode only    | KSOPS/helm-secrets with the plugin flag; held without it     |
 * | helm, managed     | agent applies the ExternalSecret; values read in-cluster | agent decrypts in-cluster                       |
 *
 * Pure: no I/O.
 */
import { stringify } from "yaml";

import { applicableLayers, type ClusterFacts, type LayerScope, type Values } from "./values";

export type SecretMode = "values" | "secret";
export type SecretKeySpec = { key: string; mode: SecretMode; valuePath?: string | null };
export type Driver = "flux" | "argocd" | "helm" | "managed";

export const SECRET_PROVIDERS = ["aws-secrets-manager", "azure-keyvault", "vault", "gcp-secret-manager"] as const;
export type SecretProvider = (typeof SECRET_PROVIDERS)[number];

/**
 * A scope's external keys: KEY names (also the Secret data keys) resolved in
 * the secret manager per target with templates over {chart}, {environment},
 * {namespace}, {release}, {key}:
 * - AWS Secrets Manager: `<prefix>KEY`, prefix default `{chart}/{environment}/`
 *   (e.g. storefront/prod/MAPBOX_TOKEN), fetched with one dataFrom find-by-regexp.
 * - Azure Key Vault: names can't hold `/` or `_`: `{chart}-{environment}-{key}`
 *   lowercased with `_` → `-`, one data entry per key.
 * - Vault / GCP: `<prefix>KEY`, one data entry per key.
 * `overrides` pin a key's remote name, property or version (always a data entry).
 */
export type ExternalScope = {
  keys: string[];
  prefixTemplate?: string | null;
  nameTemplate?: string | null;
  overrides?: Record<string, { remoteKey?: string | null; property?: string | null; version?: string | null }>;
};
export const DEFAULT_PREFIX_TEMPLATE = "{chart}/{environment}/";
export const DEFAULT_AZURE_NAME_TEMPLATE = "{chart}-{environment}-{key}";
export const DEFAULT_STORE_TEMPLATE = "{namespace}-secret-store";

/** The store a cluster's ExternalSecrets use, registered per cluster or environment. Charthouse never creates stores. */
export type SecretStoreInfo = { kind: "SecretStore" | "ClusterSecretStore"; nameTemplate: string; provider: SecretProvider };

/** Dotted value paths: identifier segments only, so the path is also a valid Secret data key. */
export const SECRET_PATH = /^[A-Za-z_][A-Za-z0-9_-]{0,62}(\.[A-Za-z_][A-Za-z0-9_-]{0,62}){0,15}$/;

export function checkKeySpecs(specs: SecretKeySpec[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const s of specs) {
    if (!SECRET_PATH.test(s.key)) problems.push(`${s.key}: a dotted value path (auth.password)`);
    if (seen.has(s.key)) problems.push(`${s.key}: listed twice`);
    seen.add(s.key);
    if (s.mode === "secret" && !s.valuePath) problems.push(`${s.key}: secret mode needs the value path that receives the Secret name (e.g. auth.existingSecret)`);
    if (s.valuePath && !SECRET_PATH.test(s.valuePath)) problems.push(`${s.key}: ${s.valuePath} isn't a dotted value path`);
    else if (s.valuePath && s.mode === "secret" && specs.some((o) => o.key === s.valuePath)) problems.push(`${s.key}: ${s.valuePath} is itself a secret key`);
  }
  for (const a of specs) for (const b of specs) if (a !== b && b.key.startsWith(`${a.key}.`)) problems.push(`${b.key} is inside ${a.key}`);
  return [...new Set(problems)];
}

const TEMPLATE = /^[A-Za-z0-9{}_.\/-]{0,200}$/;
const TEMPLATE_VARS = new Set(["chart", "environment", "namespace", "release", "key"]);

function checkTemplate(what: string, t: string | null | undefined, problems: string[]) {
  if (t == null || t === "") return;
  if (!TEMPLATE.test(t)) problems.push(`${what}: letters, digits, / . _ - and {variables} only`);
  for (const m of t.matchAll(/\{([^}]*)\}/g)) if (!TEMPLATE_VARS.has(m[1]!)) problems.push(`${what}: unknown variable {${m[1]}} (use ${[...TEMPLATE_VARS].map((v) => `{${v}}`).join(", ")})`);
}

export function checkExternalScope(ext: ExternalScope): string[] {
  const p: string[] = [];
  if (!Array.isArray(ext.keys) || !ext.keys.length) p.push("external: at least one KEY");
  for (const k of ext.keys ?? []) if (!SECRET_PATH.test(k)) p.push(`${k}: KEY names are letters, digits, _ and - (dots for nested value paths)`);
  if (new Set(ext.keys).size !== ext.keys.length) p.push("external: a KEY is listed twice");
  checkTemplate("prefix template", ext.prefixTemplate, p);
  checkTemplate("name template", ext.nameTemplate, p);
  for (const [k, o] of Object.entries(ext.overrides ?? {})) {
    if (!ext.keys.includes(k)) p.push(`${k}: override for a KEY that isn't listed`);
    if (o.remoteKey && (o.remoteKey.length > 512 || /\s/.test(o.remoteKey))) p.push(`${k}: remote key without spaces`);
    if (o.property && o.property.length > 253) p.push(`${k}: property too long`);
    if (o.version && o.version.length > 128) p.push(`${k}: version too long`);
  }
  return p;
}

export function checkStoreTemplate(t: string): string[] {
  const p: string[] = [];
  checkTemplate("store name", t, p);
  if (!t) p.push("store name: required (e.g. {namespace}-secret-store)");
  return p;
}

const fill = (t: string, vars: Record<string, string | null>) => t.replace(/\{(\w+)\}/g, (_, v: string) => vars[v] ?? `{${v}}`);
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The scope as a name fragment: env-prod, label-tier-edge, cluster-prod-use1-a. */
export function scopeSlug(scope: LayerScope, clusterName?: string): string {
  const v = scope.kind === "cluster" ? (clusterName ?? scope.value) : scope.value;
  const kind = scope.kind === "environment" ? "env" : scope.kind;
  return `${kind}-${v}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

/** `<release>-secrets-<scope>`: the Secret a scope's SOPS document creates. */
export const secretNameFor = (release: string, scope: LayerScope, clusterName?: string) => `${release}-secrets-${scopeSlug(scope, clusterName)}`.slice(0, 253).replace(/-+$/, "");
/** `<release>-secrets`: the Secret the release's ExternalSecret creates (all external keys, merged by precedence). */
export const externalSecretName = (release: string) => `${release}-secrets`;

/** Set a dotted path in a values tree (copying), for Secret names and decrypted values. */
export function setPath(values: Values, path: string, value: unknown): Values {
  const [head, ...rest] = path.split(".");
  const out: Values = { ...values };
  if (!rest.length) out[head!] = value;
  else {
    const child = out[head!];
    out[head!] = setPath(child && typeof child === "object" && !Array.isArray(child) ? (child as Values) : {}, rest.join("."), value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ExternalSecret

export type ExternalKey = { key: string; ext: ExternalScope };
export type TemplateVars = { chart: string; environment: string | null; namespace: string; release: string };

/** A KEY's name in the secret manager for one target. */
export function remoteKeyFor(provider: SecretProvider, key: string, ext: ExternalScope, vars: TemplateVars): string {
  const pinned = ext.overrides?.[key]?.remoteKey;
  if (pinned) return pinned;
  if (provider === "azure-keyvault") return fill(ext.nameTemplate || DEFAULT_AZURE_NAME_TEMPLATE, { ...vars, key }).toLowerCase().replace(/_/g, "-");
  return fill(ext.prefixTemplate ?? DEFAULT_PREFIX_TEMPLATE, { ...vars, key }) + key;
}

/**
 * The release's ExternalSecret: target `<release>-secrets` (Owner, Retain),
 * every external KEY that wins for the target as a data key of the same name.
 * AWS keys without a pinned name/property/version come in through dataFrom
 * find-by-regexp per prefix, rewritten to the bare KEY; everything else is an
 * explicit data entry.
 */
export function externalSecretManifest(input: { release: { name: string; namespace: string }; store: SecretStoreInfo; keys: ExternalKey[]; vars: TemplateVars; targetName?: string }) {
  const { store, vars } = input;
  const keys = [...input.keys].sort((a, b) => a.key.localeCompare(b.key));
  const data: Record<string, unknown>[] = [];
  const byPrefix = new Map<string, string[]>();
  for (const { key, ext } of keys) {
    const o = ext.overrides?.[key];
    if (store.provider === "aws-secrets-manager" && !o?.remoteKey && !o?.property && !o?.version) {
      const prefix = fill(ext.prefixTemplate ?? DEFAULT_PREFIX_TEMPLATE, { ...vars, key });
      byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), key]);
      continue;
    }
    data.push({
      secretKey: key,
      remoteRef: { key: remoteKeyFor(store.provider, key, ext, vars), ...(o?.property ? { property: o.property } : {}), ...(o?.version ? { version: o.version } : {}) },
    });
  }
  const dataFrom = [...byPrefix].map(([prefix, ks]) => ({
    find: { conversionStrategy: "Default", decodingStrategy: "None", name: { regexp: `^${reEscape(prefix)}(${ks.map(reEscape).join("|")})$` } },
    rewrite: [{ regexp: { source: `${reEscape(prefix)}(.*)`, target: "$1" } }],
  }));
  const name = input.targetName ?? externalSecretName(input.release.name);
  return {
    apiVersion: "external-secrets.io/v1",
    kind: "ExternalSecret",
    metadata: { name, namespace: input.release.namespace, labels: { "app.kubernetes.io/managed-by": "charthouse" } },
    spec: {
      refreshInterval: "1h",
      secretStoreRef: { kind: store.kind, name: fill(store.nameTemplate, { ...vars, key: null }) },
      target: { name, creationPolicy: "Owner", deletionPolicy: "Retain" },
      ...(data.length ? { data } : {}),
      ...(dataFrom.length ? { dataFrom } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Per-target planning

/** One scope's secrets as the hub stores them: references and/or ciphertext, never plaintext. */
export type ScopeSecrets = {
  scope: LayerScope;
  label: string;
  /** KEYs whose value comes from a secret manager through ESO, or null. */
  external: ExternalScope | null;
  /** The scope's SOPS-encrypted Secret manifest, when it has sops keys. */
  sops: {
    /** metadata.name / namespace of the encrypted Secret (readable: only stringData is encrypted). */
    name: string;
    namespace: string;
    keys: string[];
    recipients: string[];
    /** Byte for byte as the browser produced it. */
    document: string;
    /** SOPS-encrypted values file (the scope's `values` keys as a tree), for helm-secrets on Argo CD. */
    valuesDocument: string | null;
  } | null;
};

export type ClusterSecretFacts = ClusterFacts & {
  driver: Driver;
  /** The cluster's age public keys: its environment's (default) and its own. */
  ageRecipients: string[];
  /** The ExternalSecrets store reference for the cluster (its own, else its environment's); null when none is registered. */
  store: SecretStoreInfo | null;
  /** Opt-in: the spoke agent decrypts SOPS in-cluster (its charthouse-sops-age Secret) and writes Secrets. */
  decryptInCluster: boolean;
  /** Opt-in: the spoke agent may read Secrets in release namespaces (values mode on helm / managed). */
  readSecretsInCluster: boolean;
  /** Argo CD has a SOPS plugin (KSOPS for Secrets, helm-secrets for values). */
  argocdSopsPlugin: boolean;
};

/** What the spoke agent receives in a signed command for one target (argocd without plugin: sops only; helm / managed: both). */
export type AgentSecretsPayload = {
  /** Decrypt each with the agent's age key (decryptSops) and apply the resulting Secret. */
  sopsSecrets: { scope: string; sopsDocument: string; targetSecret: { name: string; namespace: string } }[];
  /** Apply as-is; ESO creates `<release>-secrets`. Null when the cluster delivers it through Git (argocd) or has no external keys. */
  externalSecret: string | null;
  /** values mode: once the Secrets exist, read Secret[name][key] and pass it to Helm at targetPath (temp values file, deleted after). In precedence order. */
  values: { secret: string; key: string; targetPath: string }[];
};

export type SecretPlan = {
  /** Why the target can't take its secrets; any hold means don't deliver. */
  holds: string[];
  notes: string[];
  /** Who decrypts the SOPS documents, if there are any. */
  sopsDecryptor: "flux" | "argocd-plugin" | "agent" | null;
  /** Applicable scopes' SOPS documents, lowest precedence first. */
  sopsDocs: (NonNullable<ScopeSecrets["sops"]> & { label: string })[];
  /** The release's ExternalSecret (YAML), or null. */
  externalSecret: string | null;
  /** Where the ExternalSecret goes: Git (flux, argocd) or the agent (helm, managed). */
  externalVia: "git" | "agent" | null;
  /** HelmRelease valuesFrom (flux), in precedence order: later wins. */
  valuesFrom: { name: string; key: string; targetPath: string }[];
  /** Non-secret values to merge: each `secret` key's valuePath → the Secret holding it. */
  secretNames: Values;
  /** For the spoke agent; null when nothing goes through it. */
  agent: AgentSecretsPayload | null;
};

const EMPTY: SecretPlan = { holds: [], notes: [], sopsDecryptor: null, sopsDocs: [], externalSecret: null, externalVia: null, valuesFrom: [], secretNames: {}, agent: null };

/** The hold for declared secret keys no applicable scope sets for this cluster (the same for every driver). */
export function missingKeysHold(missing: string[], cluster: { name: string; environment: string | null }): string {
  return `Secret ${missing.length === 1 ? "key" : "keys"} ${missing.join(", ")} ${missing.length === 1 ? "has" : "have"} no value for cluster ${cluster.name}${cluster.environment ? ` (environment ${cluster.environment})` : ""}: set ${missing.length === 1 ? "it" : "them"} on the chart's Secrets tab (External Secrets or SOPS) for this environment or cluster, then re-deliver`;
}

/** Which scopes apply to a cluster, which backend each key comes from, who decrypts, and what holds the target. */
export function planSecrets(input: { chart: string; specs: SecretKeySpec[]; scopes: ScopeSecrets[]; cluster: ClusterSecretFacts; release: { name: string; namespace: string } }): SecretPlan {
  const { cluster, release } = input;
  const scopes = applicableLayers(input.scopes, cluster).filter((s) => s.external?.keys.length || s.sops);
  if (!scopes.length) return input.specs.length ? { ...EMPTY, holds: [missingKeysHold(input.specs.map((s) => s.key), cluster)] } : EMPTY;
  const specs = new Map(input.specs.map((s) => [s.key, s]));
  const holds: string[] = [];
  const notes: string[] = [];

  // Each key comes from the highest-precedence scope that sets it, whatever the backend.
  type Win = { scope: ScopeSecrets; backend: "external" | "sops" };
  const winner = new Map<string, Win>();
  for (const s of scopes) {
    for (const k of s.sops?.keys ?? []) winner.set(k, { scope: s, backend: "sops" });
    for (const k of s.external?.keys ?? []) winner.set(k, { scope: s, backend: "external" });
  }
  for (const k of winner.keys()) if (!specs.has(k)) notes.push(`${k} isn't declared as a secret key: delivered in the Secret only`);
  // Every declared key is required: a chart that reads a Secret key nobody set fails at runtime, whatever the driver.
  const missing = input.specs.map((s) => s.key).filter((k) => !winner.has(k));

  // SOPS documents still apply as a whole (a lower scope's Secret exists even if some of its keys are overridden).
  const sopsDocs = scopes.filter((s) => s.sops).map((s) => ({ ...s.sops!, label: s.label }));
  const sopsDecryptor = !sopsDocs.length ? null : cluster.driver === "flux" ? "flux" : cluster.driver === "argocd" && cluster.argocdSopsPlugin ? "argocd-plugin" : "agent";
  if (sopsDocs.length) {
    if (!cluster.ageRecipients.length) holds.push(`No SOPS age key for cluster ${cluster.name} or its environment: add one in Settings → Secrets`);
    for (const d of sopsDocs) {
      if (cluster.ageRecipients.length && !d.recipients.some((r) => cluster.ageRecipients.includes(r))) holds.push(`Secrets not encrypted for this cluster (${d.label}): re-encrypt them on the chart's Secrets tab`);
      if (d.namespace !== release.namespace) holds.push(`SOPS secrets for ${d.label} are in namespace ${d.namespace}, the release runs in ${release.namespace}: re-encrypt them for ${release.namespace}`);
    }
    if (sopsDecryptor === "agent" && cluster.driver === "argocd") {
      // Signed commands (the only way secrets reach the agent) exist for the direct drivers only.
      holds.push(`Argo CD cluster ${cluster.name} has no SOPS plugin, and Charthouse only hands SOPS secrets to the agent for helm / managed clusters: install KSOPS / helm-secrets and set the cluster's "Argo CD SOPS plugin" flag, or use External Secrets for these keys`);
    } else if (sopsDecryptor === "agent" && !cluster.decryptInCluster) {
      holds.push(`${cluster.driver} cluster ${cluster.name} needs the "decrypt secrets in-cluster" opt-in: the agent decrypts with its charthouse-sops-age key`);
    }
  }

  // External keys: one ExternalSecret for the release.
  const externalKeys: ExternalKey[] = [...winner].filter(([, w]) => w.backend === "external").map(([key, w]) => ({ key, ext: w.scope.external! }));
  let externalSecret: string | null = null;
  if (externalKeys.length) {
    const vars: TemplateVars = { chart: input.chart, environment: cluster.environment, namespace: release.namespace, release: release.name };
    const usesEnv = [cluster.store?.nameTemplate, ...externalKeys.map((k) => (k.ext.overrides?.[k.key]?.remoteKey ? "" : cluster.store?.provider === "azure-keyvault" ? (k.ext.nameTemplate || DEFAULT_AZURE_NAME_TEMPLATE) : (k.ext.prefixTemplate ?? DEFAULT_PREFIX_TEMPLATE)))].some((t) => t?.includes("{environment}"));
    if (!cluster.store) holds.push(`External secrets (${externalKeys.map((k) => k.key).join(", ")}): no ExternalSecrets store registered for cluster ${cluster.name} or its environment (Settings → Secrets)`);
    else if (usesEnv && !cluster.environment) holds.push(`External secrets: cluster ${cluster.name} has no environment, but the remote key or store template uses {environment}`);
    else externalSecret = stringify(externalSecretManifest({ release, store: cluster.store, keys: externalKeys, vars }), { lineWidth: 0 });
  }
  const externalVia = externalKeys.length ? (cluster.driver === "flux" || cluster.driver === "argocd" ? "git" : "agent") : null;

  const nameOf = (key: string) => {
    const w = winner.get(key)!;
    return w.backend === "external" ? externalSecretName(release.name) : w.scope.sops!.name;
  };

  // values mode: the drivers that can merge a Secret into Helm values.
  const valuesKeys = [...winner.keys()].filter((k) => specs.get(k)?.mode === "values").sort();
  if (valuesKeys.length && cluster.driver === "argocd") {
    const external = valuesKeys.filter((k) => winner.get(k)!.backend === "external");
    const sops = valuesKeys.filter((k) => winner.get(k)!.backend === "sops");
    if (external.length) holds.push(`Argo CD can't read Secrets into Helm values (${external.join(", ")}): use secret mode for external keys`);
    if (sops.length && !cluster.argocdSopsPlugin) holds.push(`Argo CD can't read Secrets into Helm values (${sops.join(", ")}): use secret mode, or a SOPS plugin (KSOPS/helm-secrets) and mark the cluster as having one`);
    if (sops.length && cluster.argocdSopsPlugin) {
      const missing = sopsDocs.filter((d) => d.keys.some((k) => specs.get(k)?.mode === "values") && !d.valuesDocument);
      if (missing.length) holds.push(`helm-secrets needs an encrypted values document for ${missing.map((d) => d.label).join(", ")}: save those secrets again`);
    }
  }
  if (valuesKeys.length && (cluster.driver === "helm" || cluster.driver === "managed")) {
    if (valuesKeys.some((k) => winner.get(k)!.backend === "external") && !cluster.readSecretsInCluster) {
      holds.push(`${cluster.driver} cluster ${cluster.name} needs the "read secrets in-cluster" opt-in to pass external values to Helm`);
    }
  }

  let secretNames: Values = {};
  const byValuePath = new Map<string, string>();
  for (const key of [...winner.keys()].sort()) {
    const spec = specs.get(key);
    if (spec?.mode !== "secret" || !spec.valuePath) continue;
    const name = nameOf(key);
    const prev = byValuePath.get(spec.valuePath);
    if (prev && prev !== name) holds.push(`${spec.valuePath} would need two Secrets (${prev}, ${name}): keep the keys it covers in one scope and backend`);
    byValuePath.set(spec.valuePath, name);
    secretNames = setPath(secretNames, spec.valuePath, name);
  }

  // Flux and the agent: each values key from the Secret that wins it.
  const valuesFrom = valuesKeys.map((key) => ({ name: nameOf(key), key, targetPath: specs.get(key)?.valuePath || key }));
  const direct = cluster.driver === "helm" || cluster.driver === "managed";
  const agentSops = direct && sopsDecryptor === "agent";
  const agentExternal = direct && externalVia === "agent";
  const agent: AgentSecretsPayload | null =
    agentSops || agentExternal
      ? {
          sopsSecrets: agentSops ? sopsDocs.map((d) => ({ scope: d.label, sopsDocument: d.document, targetSecret: { name: d.name, namespace: d.namespace } })) : [],
          externalSecret: agentExternal ? externalSecret : null,
          values: valuesFrom.map((v) => ({ secret: v.name, key: v.key, targetPath: v.targetPath })),
        }
      : null;

  if (missing.length) holds.push(missingKeysHold(missing, cluster));
  return { holds: [...new Set(holds)], notes: [...new Set(notes)], sopsDecryptor, sopsDocs, externalSecret, externalVia, valuesFrom: cluster.driver === "flux" ? valuesFrom : [], secretNames, agent };
}

/**
 * A rollout target's deliveryRef while it's held for its chart secrets. Unlike the other direct-driver holds
 * (direct apply not opted into: the cluster isn't Charthouse's to deliver to), it blocks the wave gate, the same
 * for every driver.
 */
export const SECRETS_HOLD_REF = "hold:secrets";

/** How a target's chart secrets reach the cluster, in one line (values tab, rollout plan); null when the chart has none for it. */
export function secretDelivery(plan: SecretPlan, driver: Driver): { via: "git" | "agent"; summary: string } | null {
  const sops = plan.sopsDocs.length;
  const ext = plan.externalSecret ? 1 : 0;
  if (!sops && !ext && !Object.keys(plan.secretNames).length) return null;
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  if (driver === "helm" || driver === "managed") {
    const parts = [ext && "applies the ExternalSecret (ESO fetches the values)", sops && `decrypts ${n(sops, "SOPS Secret", "SOPS Secrets")} with its in-cluster age key and applies ${sops === 1 ? "it" : "them"}`].filter(Boolean);
    const values = plan.agent?.values.length ? `; ${n(plan.agent.values.length, "values-mode key goes", "values-mode keys go")} to helm on stdin, never to disk` : "";
    return { via: "agent", summary: `The agent ${parts.join(" and ") || "applies the chart's secrets"} in the release namespace before helm upgrade (signed with the command)${values}` };
  }
  const how = [ext && "ExternalSecret", sops && (plan.sopsDecryptor === "flux" ? `${n(sops, "SOPS Secret", "SOPS Secrets")} (Flux decrypts)` : plan.sopsDecryptor === "argocd-plugin" ? `${n(sops, "SOPS Secret", "SOPS Secrets")} (KSOPS / helm-secrets decrypt)` : `${n(sops, "SOPS Secret", "SOPS Secrets")}`)].filter(Boolean);
  return { via: "git", summary: how.length ? `In the Git change: ${how.join(" and ")}` : "Secret names only (the Secrets already exist)" };
}

/** Recipients a scope's SOPS document must be encrypted to: the age keys of every cluster the scope covers, plus the chart's editors. */
export function requiredRecipients(scope: LayerScope, clusters: (ClusterFacts & { ageRecipients: string[] })[], editors: string[]): string[] {
  const covered = clusters.filter((c) => applicableLayers([{ scope }], c).length > 0);
  return [...new Set([...covered.flatMap((c) => c.ageRecipients), ...editors])].sort();
}

/** Missing and stale recipients of a stored document: either means it needs re-encrypting (in a browser). */
export function recipientDrift(have: string[], need: string[]) {
  const missing = need.filter((r) => !have.includes(r));
  const extra = have.filter((r) => !need.includes(r));
  return { missing, extra, needsReencryption: missing.length > 0 || extra.length > 0 };
}
