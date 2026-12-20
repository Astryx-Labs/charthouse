/**
 * Release drift (packages/domain/src/release-drift.ts, rules in packages/core/src/release-drift.ts): releases that
 * moved away from what Charthouse last delivered to them, on every driver, plus the existing CRD drift. The agent
 * additions (values fingerprints, Flux status, object comparison) are in AgentReport (./index.ts); the hub's answer
 * to a report carries the cluster's drift settings back (AgentReportResponse).
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { FacetCounts, ListFilter, ListGroups } from "./lists";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
});

const Driver = z.enum(["flux", "argocd", "helm", "managed"]);

/** What drifted: the release kinds (same list on every driver; `git` only exists for flux and argocd), and CRDs. `outside`: the Helm revision moved on with no Charthouse rollout behind it and no fingerprint to say whether values changed. */
export const DriftKind = z.enum(["version", "values", "outside", "git", "objects", "paused", "crd"]);
export type DriftKind = z.infer<typeof DriftKind>;
export const DriftSeverity = z.enum(["breaking", "warning", "notice"]);
export type DriftSeverity = z.infer<typeof DriftSeverity>;
export const DriftResponse = z.enum(["notify", "notify_and_plan", "track"]);
export type DriftResponse = z.infer<typeof DriftResponse>;

/** Limits on what the agent reports per release (core/release-drift OBJECT_DRIFT_LIMITS mirrors them). */
export const AGENT_DRIFT_OBJECTS = 50;
export const AGENT_DRIFT_PATHS = 20;

/** One live object that differs from the release manifest: field paths only, never values. */
export const DriftObject = z.object({
  kind: z.string().min(1).max(253),
  namespace: z.string().max(253).nullable(),
  name: z.string().min(1).max(253),
  fieldPaths: z.array(z.string().min(1).max(512)).max(AGENT_DRIFT_PATHS),
  /** More paths differed than were sent. */
  pathsTruncated: z.boolean().optional(),
});
export type DriftObject = z.infer<typeof DriftObject>;

/** The agent's object comparison for one release. Sent by the Go agent; absent from older agents, or when comparing is off. */
export const AgentObjectDrift = z.object({
  /** The Helm revision whose manifest was compared. */
  revision: z.number().int().nullable(),
  objects: z.array(DriftObject).max(AGENT_DRIFT_OBJECTS),
  /** More objects differed than were sent, or the release had more objects than the agent compares. */
  truncated: z.boolean().optional(),
  /** Objects in the manifest the agent compared. */
  compared: z.number().int().min(0).max(100_000),
  /** Objects in the manifest it skipped (kinds it doesn't read, Secrets). */
  skipped: z.number().int().min(0).max(100_000).optional(),
});
export type AgentObjectDrift = z.infer<typeof AgentObjectDrift>;

/** Flux HelmRelease status for drift: suspended, Ready, and Flux's own drift detection mode. Sent by the Go agent; absent from older agents. */
export const AgentFluxStatus = z.object({
  suspended: z.boolean(),
  /** Ready condition: true, false, or null when absent/Unknown. */
  ready: z.boolean().nullable(),
  reason: z.string().max(128).nullable(),
  /** spec.driftDetection.mode: enabled (Flux corrects drift), warn, disabled; null when unset. */
  driftDetection: z.enum(["enabled", "warn", "disabled"]).nullable(),
});
export type AgentFluxStatus = z.infer<typeof AgentFluxStatus>;

/** An Argo CD resource the Application reports OutOfSync (status.resources). Names only. */
export const AgentArgoResource = z.object({ kind: z.string().max(253), namespace: z.string().max(253).nullable(), name: z.string().max(253) });

/**
 * An ignore rule: a field path (core/release-drift path syntax: `spec.replicas`, `metadata.annotations["x/y"]`,
 * `spec.template.spec.containers[name=istio-proxy]`, `*` one segment, `**` any), optionally only for a kind, a
 * namespace (glob) or objects with a label (`key=value`).
 */
export const DriftIgnoreRule = z.object({
  id: z.string().min(1).max(64),
  kind: z.string().max(253).nullable().default(null),
  path: z.string().min(1).max(512),
  namespace: z.string().max(253).nullable().default(null),
  label: z.string().max(317).nullable().default(null),
  note: z.string().max(200).nullable().default(null),
});
export type DriftIgnoreRule = z.infer<typeof DriftIgnoreRule>;

/** What the hub answers a report with: the cluster's drift settings, for the (Go) agent's next comparison. Older agents ignore it; the hub applies ignore rules to reported paths itself either way. */
export const AgentReportResponse = z.object({
  ok: z.literal(true),
  clusterId: z.string(),
  drift: z
    .object({
      enabled: z.boolean(),
      compareObjects: z.boolean(),
      /** Custom rules only; the agent applies the built-in ones itself. */
      ignoreRules: z.array(DriftIgnoreRule).max(200),
    })
    .optional(),
});
export type AgentReportResponse = z.infer<typeof AgentReportResponse>;

const Gate = z.object({ allowed: z.boolean(), reason: z.string().nullable() });

export const DriftFinding = z.object({ kind: DriftKind, severity: DriftSeverity, title: z.string(), detail: z.string() });
export type DriftFinding = z.infer<typeof DriftFinding>;

/** One row of the Drift page: a release (or a CRD) on a cluster. */
export const DriftRow = z.object({
  /** `<clusterId>|<namespace>|<name>` for releases, `<clusterId>|crd|<name>` for CRDs. */
  key: z.string(),
  subject: z.enum(["release", "crd"]),
  clusterId: z.uuid(),
  cluster: z.string(),
  environment: z.string().nullable(),
  driver: Driver,
  /** Release: its Helm release; CRD: name only (namespace null). */
  namespace: z.string().nullable(),
  name: z.string(),
  chart: z.string().nullable(),
  kinds: z.array(DriftKind),
  severity: DriftSeverity,
  findings: z.array(DriftFinding),
  delivered: z.object({ version: z.string().nullable(), valuesFingerprint: z.string().nullable(), revision: z.number().int().nullable(), rolloutRef: z.string().nullable(), at: z.iso.datetime().nullable(), accepted: z.boolean() }).nullable(),
  live: z.object({ version: z.string().nullable(), valuesFingerprint: z.string().nullable(), revision: z.number().int().nullable(), status: z.string().nullable() }).nullable(),
  since: z.iso.datetime(),
  snoozed: z.object({ until: z.iso.datetime(), reason: z.string(), by: z.string() }).nullable(),
  /** Track only: no Issues entry, no notification. */
  tracked: z.boolean(),
  /** A restore rollout planned from this drift (by a person, or by "Notify and plan a restore"). */
  restoreRef: z.string().nullable(),
  /** Checks this release can't run until its cluster's agent sends more (the Go agent): shown as "needs a newer agent", never as in sync. */
  needsNewerAgent: z.array(z.enum(["values", "objects", "flux"])),
  actions: z.object({ restore: Gate, accept: Gate, snooze: Gate }),
});
export type DriftRow = z.infer<typeof DriftRow>;

export const DriftTiles = z.object({ version: z.number().int(), values: z.number().int(), outside: z.number().int(), git: z.number().int(), objects: z.number().int(), paused: z.number().int(), crd: z.number().int(), snoozed: z.number().int() });

export const DriftList = z.object({
  items: z.array(DriftRow),
  matching: z.number().int(),
  total: z.number().int(),
  tiles: DriftTiles,
  facets: FacetCounts.default({}),
  groups: ListGroups.default(null),
});
export type DriftList = z.infer<typeof DriftList>;

export const DriftEvent = z.object({ at: z.iso.datetime(), source: z.enum(["delivery", "helm", "agent", "git", "action"]), message: z.string(), tone: z.enum(["info", "warning", "breaking", "safe"]) });

export const DriftDetail = DriftRow.extend({
  objects: z.array(DriftObject),
  objectsTruncated: z.boolean(),
  /** Git: the files Charthouse wrote that no longer match (flux, argocd). */
  gitPaths: z.array(z.string()),
  gitCheckedAt: z.iso.datetime().nullable(),
  timeline: z.array(DriftEvent),
  /** Who can approve a restore here (for the panel's footer line). */
  approvers: z.string(),
  /** What Accept can and can't do for this release (values Charthouse never sees). */
  acceptNote: z.string(),
  restoreNote: z.string(),
});
export type DriftDetail = z.infer<typeof DriftDetail>;

export const DriftRuleView = DriftIgnoreRule.extend({ source: z.enum(["builtin", "environment", "cluster"]) });
export type DriftRuleView = z.infer<typeof DriftRuleView>;

export const DriftSettingsView = z.object({
  scope: z.discriminatedUnion("kind", [z.object({ kind: z.literal("cluster"), clusterId: z.uuid(), name: z.string(), environment: z.string().nullable() }), z.object({ kind: z.literal("environment"), environment: z.string() })]),
  /** In force (defaults, then the environment's, then the cluster's). */
  enabled: z.boolean(),
  compareObjects: z.boolean(),
  response: DriftResponse,
  /** Where each value comes from. */
  from: z.object({ enabled: z.enum(["default", "environment", "cluster"]), compareObjects: z.enum(["default", "environment", "cluster"]), response: z.enum(["default", "environment", "cluster"]) }),
  /** This scope's own overrides (null: inherited). */
  own: z.object({ enabled: z.boolean().nullable(), compareObjects: z.boolean().nullable(), response: DriftResponse.nullable() }),
  rules: z.array(DriftRuleView),
  canChange: Gate,
});
export type DriftSettingsView = z.infer<typeof DriftSettingsView>;

const Ref = z.object({ clusterId: z.uuid(), namespace: z.string().min(1).max(253), name: z.string().min(1).max(253) });
const Reason = z.string().trim().min(3).max(500);
const SettingsScope = z.discriminatedUnion("kind", [z.object({ kind: z.literal("cluster"), clusterId: z.uuid() }), z.object({ kind: z.literal("environment"), environment: z.string().min(1).max(63) })]);

export const driftContract = {
  drift: {
    /** Releases (and CRDs) that drifted from what Charthouse delivered, in the clusters the caller sees, with the shared filter. */
    list: base.input(z.object({ filter: ListFilter.optional() }).default({})).output(DriftList),
    /** One release's drift, for the Review panel. NOT_FOUND outside the caller's organization or visible clusters. */
    get: base.input(Ref).output(DriftDetail),
    /** For the nav badge: drifting releases and CRDs (not snoozed) in the clusters the caller sees. */
    counts: base.output(z.object({ total: z.number().int(), breaking: z.number().int() })),
    /** Plan a rollout back to the baseline (Operator: plan; the approval still needs an Approver). */
    restore: base.input(Ref.extend({ reason: Reason })).output(z.object({ ref: z.string() })),
    /** Record the live state as the new baseline; GitOps version drift also plans a rollout so Git matches the live version. */
    accept: base.input(Ref.extend({ reason: Reason })).output(z.object({ ok: z.literal(true), ref: z.string().nullable(), note: z.string() })),
    /** Hide from Drift and Issues until a date; comes back early if the drift changes. */
    snooze: base.input(Ref.extend({ reason: Reason, until: z.iso.datetime() })).output(z.object({ ok: z.literal(true) })),
    settings: base.input(SettingsScope).output(DriftSettingsView),
    /** Change a scope's settings (Admin: cluster changes). `null` goes back to inherited. */
    updateSettings: base
      .input(
        z.object({
          scope: SettingsScope,
          enabled: z.boolean().nullable().optional(),
          compareObjects: z.boolean().nullable().optional(),
          response: DriftResponse.nullable().optional(),
          addRule: DriftIgnoreRule.omit({ id: true }).optional(),
          removeRuleId: z.string().max(64).optional(),
        }),
      )
      .output(DriftSettingsView),
  },
};
