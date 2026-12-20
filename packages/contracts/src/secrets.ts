/**
 * Contract for chart secrets (External Secrets references and browser-encrypted
 * SOPS documents; see @charthouse/core/secrets) and the Git backup mirror.
 * Merged into the main contract in ./index.ts. Nothing here ever carries a
 * plaintext secret or a private key.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  INVALID_CHART: { status: 422, message: "Invalid input" },
  SOURCE_UNREACHABLE: { status: 502, message: "Could not reach the repository" },
  CONFLICT: { status: 409, message: "Conflict" },
});

const ok = z.object({ ok: z.literal(true) });
const Scope = z.object({ kind: z.enum(["environment", "label", "cluster"]), value: z.string().min(1).max(128) });
const KeyScope = z.object({ kind: z.enum(["environment", "cluster"]), value: z.string().min(1).max(128) });
export const SecretProvider = z.enum(["aws-secrets-manager", "azure-keyvault", "vault", "gcp-secret-manager"]);
const ageRecipient = z.string().min(1).max(200);

export const SecretKeySpec = z.object({
  /** KEY name or dotted value path; also the Secret data key. */
  key: z.string().min(1).max(253),
  /** secret: the chart reads the Secret (valuePath receives its name). values: merged into Helm values at valuePath (default: key). */
  mode: z.enum(["values", "secret"]),
  valuePath: z.string().max(253).nullable(),
});

export const ExternalScope = z.object({
  keys: z.array(z.string().min(1).max(253)).max(200),
  /** AWS / Vault / GCP: remote name = prefix + KEY; default {chart}/{environment}/ */
  prefixTemplate: z.string().max(200).nullable().optional(),
  /** Azure Key Vault: default {chart}-{environment}-{key}, lowercased, _ → - */
  nameTemplate: z.string().max(200).nullable().optional(),
  overrides: z.record(z.string(), z.object({ remoteKey: z.string().max(512).nullable().optional(), property: z.string().max(253).nullable().optional(), version: z.string().max(128).nullable().optional() })).optional(),
});

export const ChartSecretScope = z.object({
  id: z.uuid(),
  scope: Scope,
  label: z.string(),
  external: ExternalScope.nullable(),
  sops: z.object({ name: z.string(), namespace: z.string(), keys: z.array(z.string()), recipients: z.array(z.string()), document: z.string(), hasValuesDocument: z.boolean() }).nullable(),
  /** The recipients changed since it was encrypted: re-enter (or decrypt with your editor key) and encrypt again. */
  needsReencryption: z.boolean(),
  missingRecipients: z.array(z.string()),
  staleRecipients: z.array(z.string()),
  updatedBy: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});

export const ChartSecrets = z.object({
  keys: z.array(SecretKeySpec),
  editors: z.array(z.object({ name: z.string(), recipient: z.string() })),
  scopes: z.array(ChartSecretScope),
});
export type ChartSecrets = z.infer<typeof ChartSecrets>;

export const SecretScopeTarget = z.object({
  /** metadata.name the encrypted Secret must use. */
  secretName: z.string(),
  namespace: z.string(),
  /** Encrypt to all of these (age public keys). */
  recipients: z.array(z.object({ recipient: z.string(), name: z.string() })),
  clusters: z.array(z.object({ name: z.string(), hasKey: z.boolean() })),
});

/**
 * What a signed agent command carries for one target's chart secrets (helm /
 * managed; argocd without a SOPS plugin: sopsSecrets only). The agent
 * decrypts sopsDocument with its in-cluster age key (core/sops decryptSops),
 * applies the Secret, applies externalSecret, then for `values` reads
 * Secret[secret][key] into a temp values file passed to helm and deleted after.
 */
export const AgentSecretsPayload = z.object({
  sopsSecrets: z.array(z.object({ scope: z.string(), sopsDocument: z.string(), targetSecret: z.object({ name: z.string(), namespace: z.string() }) })),
  externalSecret: z.string().nullable(),
  values: z.array(z.object({ secret: z.string(), key: z.string(), targetPath: z.string() })),
});
export type AgentSecretsPayload = z.infer<typeof AgentSecretsPayload>;

export const BackupSettings = z.object({
  repoId: z.uuid(),
  repoName: z.string(),
  repoUrl: z.string().nullable(),
  branch: z.string(),
  pathPrefix: z.string(),
  intervalMinutes: z.number().int(),
  enabled: z.boolean(),
  lastRunAt: z.iso.datetime().nullable(),
  lastStatus: z.enum(["ok", "failed"]).nullable(),
  lastChanged: z.boolean().nullable(),
  lastCommit: z.string().nullable(),
  lastFiles: z.number().int().nullable(),
  lastMessage: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

export const secretsContract = {
  backup: {
    get: base.output(BackupSettings.nullable()),
    /** Configure the mirror (owners/admins): a GitOps repo, a folder, how often. Writes the charthouse/backup branch only. */
    save: base.input(z.object({ repoId: z.uuid(), pathPrefix: z.string().max(200), intervalMinutes: z.number().int().min(15).max(7 * 24 * 60), enabled: z.boolean() })).output(ok),
    delete: base.output(ok),
    /** Back up now (owners/admins). */
    run: base.output(z.object({ branch: z.string(), commit: z.string().nullable(), changed: z.boolean(), files: z.number().int() })),
  },
  secrets: {
    ageKeys: base.output(z.array(z.object({ id: z.uuid(), scope: KeyScope, scopeLabel: z.string(), name: z.string(), recipient: z.string(), createdBy: z.string(), createdAt: z.iso.datetime() }))),
    /** Register an age PUBLIC key (owners/admins). Private keys are refused. */
    addAgeKey: base.input(z.object({ scope: KeyScope, name: z.string().min(1).max(63), recipient: ageRecipient })).output(z.object({ id: z.uuid() })),
    deleteAgeKey: base.input(z.object({ id: z.uuid() })).output(ok),
    stores: base.output(z.array(z.object({ id: z.uuid(), kind: z.enum(["SecretStore", "ClusterSecretStore"]), nameTemplate: z.string(), provider: SecretProvider, scope: KeyScope, scopeLabel: z.string(), createdBy: z.string() }))),
    /** The External Secrets store a cluster / environment uses (owners/admins). Charthouse never creates stores. */
    setStore: base.input(z.object({ scope: KeyScope, kind: z.enum(["SecretStore", "ClusterSecretStore"]), nameTemplate: z.string().max(200), provider: SecretProvider })).output(z.object({ id: z.uuid() })),
    deleteStore: base.input(z.object({ id: z.uuid() })).output(ok),
    clusters: base.output(
      z.array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          environment: z.string().nullable(),
          driver: z.enum(["flux", "argocd", "helm", "managed"]),
          ageKeys: z.number().int(),
          store: z.string().nullable(),
          decryptInCluster: z.boolean(),
          readSecretsInCluster: z.boolean(),
          argocdSopsPlugin: z.boolean(),
        }),
      ),
    ),
    /** Per-cluster opt-ins (owners/admins). */
    setCluster: base.input(z.object({ clusterId: z.uuid(), decryptInCluster: z.boolean(), readSecretsInCluster: z.boolean(), argocdSopsPlugin: z.boolean() })).output(ok),
    chart: base.input(z.object({ chartId: z.uuid() })).output(ChartSecrets),
    /** A chart's secret keys and editors' age public keys (owners/admins). */
    setChart: base.input(z.object({ chartId: z.uuid(), keys: z.array(SecretKeySpec).max(200), editors: z.array(z.object({ name: z.string().max(63), recipient: ageRecipient })).max(50) })).output(ok),
    /** Who a scope's SOPS document must be encrypted to, and the Secret's name and namespace. */
    target: base.input(z.object({ chartId: z.uuid(), scope: Scope })).output(SecretScopeTarget),
    /** Save a scope (owners/admins): External Secrets KEYs and/or a browser-encrypted SOPS Secret (sops: omit to keep, null to remove). Plaintext is refused. */
    save: base
      .input(z.object({ chartId: z.uuid(), scope: Scope, external: ExternalScope.nullable(), sops: z.object({ document: z.string().max(256 * 1024), valuesDocument: z.string().max(256 * 1024).nullable().optional() }).nullable().optional() }))
      .output(z.object({ id: z.uuid() })),
    delete: base.input(z.object({ id: z.uuid() })).output(ok),
  },
};
