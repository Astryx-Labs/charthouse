/**
 * Direct delivery through the spoke agent (helm and managed drivers): the
 * per-cluster opt-ins, what the agent reports it can do, the signed command
 * queue and its audit trail, and the agent's side of the wire
 * (/api/agent/commands, /api/agent/capabilities). Merged into the main
 * contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Already exists" },
});

export const CommandKind = z.enum(["apply-crds", "helm-upgrade", "helm-rollback", "helm-uninstall", "migrate-storage", "apply-admission-policy"]);

/** Where a storage-version migration got to (migrate-storage): the agent's progress reports and its result. */
export const MigrationProgress = z.object({
  crd: z.string().max(253),
  dryRun: z.boolean(),
  total: z.number().int().min(0),
  migrated: z.number().int().min(0),
  gone: z.number().int().min(0),
  failed: z.number().int().min(0),
  cursor: z.string().max(400).nullable(),
  complete: z.boolean(),
  trimmed: z.boolean(),
});
export type MigrationProgress = z.infer<typeof MigrationProgress>;
export const CommandStatus = z.enum(["queued", "leased", "succeeded", "failed", "expired", "cancelled"]);

const OptIn = z.object({ on: z.boolean(), by: z.string().nullable(), at: z.string().nullable() });

/** What the agent reports it can do (POST /api/agent/capabilities). */
export const AgentCapabilities = z.object({
  commandsEnabled: z.boolean(),
  helm: z.object({ available: z.boolean(), version: z.string().max(64).nullable() }),
  applyCrds: z.boolean().nullable(),
  releases: z.object({ allNamespaces: z.boolean().nullable(), namespaces: z.record(z.string().max(63), z.boolean()) }),
  /**
   * Chart secrets on direct drivers (absent from older agents): whether an age key is mounted (SOPS_AGE_KEY_FILE; never
   * the key itself), and RBAC to create and patch ExternalSecrets, in all namespaces and per release namespace it checked
   * (null: couldn't ask). Applying Secrets is covered by `releases` (Helm needs it too).
   */
  secrets: z
    .object({ sopsKey: z.boolean(), externalSecrets: z.object({ allNamespaces: z.boolean().nullable(), namespaces: z.record(z.string().max(63), z.boolean()) }) })
    .optional(),
  /**
   * Storage-version migrations (absent from older agents): may it patch customresourcedefinitions/status (to trim
   * storedVersions)? Rights on the custom resources themselves are checked per command, for the CRD's group.
   */
  migrateStorage: z.object({ crdStatus: z.boolean().nullable() }).optional(),
  /**
   * For the Go agent: it re-verifies image and chart signatures before applying a helm-upgrade (the command's
   * `signatures` field is only sent when this is true; the hub-side gate is authoritative). Absent from older agents.
   */
  signatures: z.object({ verify: z.boolean() }).optional(),
  /** For the Go agent: it applies admission policies (apply-admission-policy, with the cluster's opt-in). Absent from older agents. */
  admissionPolicies: z.object({ apply: z.boolean() }).optional(),
});
export type AgentCapabilities = z.infer<typeof AgentCapabilities>;

export const DirectDelivery = z.object({
  clusterId: z.uuid(),
  /** helm / managed clusters only: GitOps clusters deliver through Git. */
  eligible: z.boolean(),
  directApply: OptIn,
  applyCrds: OptIn,
  /**
   * Storage-version migrations: the agent may rewrite a CRD's objects in its storage version and trim
   * status.storedVersions, for approved rollouts. Every driver (an in-cluster data operation, not a manifest change).
   */
  migrateStorage: OptIn,
  /** Last capability report; null when the agent never sent one (older agent, or no COMMAND_PUBLIC_KEY). */
  agent: AgentCapabilities.extend({ reportedAt: z.string() }).nullable(),
  /** "opted in, but the agent lacks RBAC" and the like. */
  warnings: z.array(z.string()),
  /** The hub's command signing key; the agent needs the public half (COMMAND_PUBLIC_KEY). */
  signing: z.object({ enabled: z.boolean(), publicKey: z.string().nullable(), keyId: z.string().nullable() }),
});
export type DirectDelivery = z.infer<typeof DirectDelivery>;

export const CommandSummary = z.object({
  id: z.uuid(),
  clusterId: z.uuid(),
  cluster: z.string(),
  rollout: z.string().nullable(),
  purpose: z.enum(["deliver", "revert"]),
  kind: CommandKind,
  summary: z.string(),
  status: CommandStatus,
  attempts: z.number().int(),
  createdBy: z.string(),
  createdAt: z.string(),
  leasedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  payloadSha256: z.string().nullable(),
  /** migrate-storage: where it got to (live while it runs, final with the result). */
  progress: MigrationProgress.nullable().optional(),
  result: z
    .object({
      outcome: z.enum(["succeeded", "failed", "rejected"]),
      exitCode: z.number().int().nullable(),
      message: z.string().nullable(),
      stdoutTail: z.string(),
      stderrTail: z.string(),
      durationMs: z.number().int().nullable(),
    })
    .nullable(),
});
export type CommandSummary = z.infer<typeof CommandSummary>;

export const CommandAuditEntry = z.object({
  id: z.uuid(),
  commandId: z.uuid().nullable(),
  rollout: z.string().nullable(),
  actor: z.string(),
  action: z.enum(["opt_in", "opt_out", "queued", "leased", "succeeded", "failed", "rejected", "expired", "cancelled", "solo_approved"]),
  message: z.string(),
  at: z.string(),
});
export type CommandAuditEntry = z.infer<typeof CommandAuditEntry>;

/** What the agent posts after running (or refusing) a command. Output is tails only, already redacted by the agent. */
export const AgentCommandResult = z.object({
  outcome: z.enum(["succeeded", "failed", "rejected"]),
  exitCode: z.number().int().nullable(),
  message: z.string().max(2000).nullable(),
  stdoutTail: z.string().max(8192),
  stderrTail: z.string().max(8192),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  durationMs: z.number().int().min(0).nullable(),
  /** migrate-storage only: how far it got (a run that ran out of time succeeds with complete false). */
  migration: MigrationProgress.optional(),
});
export type AgentCommandResult = z.infer<typeof AgentCommandResult>;

/** POST /api/agent/commands/:id/progress: a running migrate-storage command's progress. */
export const AgentCommandProgress = MigrationProgress;
export type AgentCommandProgress = MigrationProgress;

/** GET /api/agent/commands: the token's identity, commands leased to it now (signed), and how many still wait. */
export const AgentCommandLease = z.object({
  clusterId: z.uuid(),
  organizationId: z.string(),
  pending: z.number().int(),
  commands: z.array(z.object({ envelope: z.record(z.string(), z.unknown()), signature: z.string(), keyId: z.string() })),
});
export type AgentCommandLease = z.infer<typeof AgentCommandLease>;

/**
 * Single-operator mode (packages/domain/src/single-operator.ts): a one-person organization's owner may approve
 * their own direct-driver plans, each time re-entering their password and typing the cluster names.
 */
export const SingleOperator = z.object({
  enabled: z.boolean(),
  /** Who last changed it ("charthouse" when it was turned off for a new member) and when. */
  by: z.string().nullable(),
  at: z.string().nullable(),
  /** Why Charthouse turned it off (an invitation, a second member); null when on or turned off by a person. */
  offReason: z.string().nullable(),
  members: z.number().int(),
  /** May this viewer turn it on now; otherwise why not. */
  canEnable: z.boolean(),
  problem: z.string().nullable(),
});
export type SingleOperator = z.infer<typeof SingleOperator>;

export const commandsContract = {
  commands: {
    /** The hub's command signing key (public half), for the agent install snippet. */
    signing: base.output(z.object({ enabled: z.boolean(), publicKey: z.string().nullable(), keyId: z.string().nullable() })),
    /** A cluster's direct-delivery opt-ins and what its agent can do. */
    settings: base.input(z.object({ clusterId: z.uuid() })).output(DirectDelivery),
    /** Turn direct apply or CRD apply (helm / managed clusters only), or storage-version migrations (any driver), on or off (owners/admins; audited). */
    setOptIn: base
      .input(z.object({ clusterId: z.uuid(), directApply: z.boolean().optional(), applyCrds: z.boolean().optional(), migrateStorage: z.boolean().optional() }))
      .output(DirectDelivery),
    /** Commands for a cluster or a rollout, newest first. */
    list: base.input(z.object({ clusterId: z.uuid().optional(), rolloutRef: z.string().max(16).optional(), limit: z.number().int().min(1).max(200).default(50) })).output(z.array(CommandSummary)),
    /** The cluster's direct-delivery audit trail: opt-in changes and every command's lifecycle. */
    audit: base.input(z.object({ clusterId: z.uuid(), limit: z.number().int().min(1).max(500).default(100) })).output(z.array(CommandAuditEntry)),
    /** The organization's single-operator mode. */
    singleOperator: base.output(SingleOperator),
    /** Turn single-operator mode on or off (the owner only, never with an API token; on needs exactly one member; audited). */
    setSingleOperator: base.input(z.object({ enabled: z.boolean() })).output(SingleOperator),
  },
};
