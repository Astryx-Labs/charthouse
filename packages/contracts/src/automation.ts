/**
 * Contract for the automation engine: API tokens, notification channels,
 * jobs, and the per-rollout / per-chart / per-source opt-ins. Merged into the
 * main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { AccessScope, NewTokenLevel, TokenLevel } from "./access";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  SOURCE_UNREACHABLE: { status: 502, message: "Could not reach the chart source" },
  CONFLICT: { status: 409, message: "Already exists" },
});

const ok = z.object({ ok: z.literal(true) });
const ref = z.string().max(16);

export const NotifyEventType = z.enum([
  "rollout.planned",
  "rollout.approved",
  "rollout.wave_delivered",
  "rollout.target_failed",
  "rollout.auto_paused",
  "rollout.done",
  "rollout.aborted",
  "chart.version_published",
  "policy.violation",
  "image.version_built",
  "automation.stopped",
  "security.kev_found",
  "security.critical_fixable",
  "agent.offline",
  "crd.drift",
  "release.drift",
]);
export type NotifyEventType = z.infer<typeof NotifyEventType>;

export const ApiToken = z.object({
  id: z.uuid(),
  name: z.string(),
  /** chk_ab12cd… — enough to recognise, not to use. */
  prefix: z.string(),
  /** Access level (Read, Plan, Plan and deliver, Publish charts); "legacy": made before levels, acts as its creator (minus what no token may do). */
  level: TokenLevel,
  scope: AccessScope,
  scopeText: z.string(),
  legacy: z.boolean(),
  expiresAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  state: z.enum(["active", "expired", "revoked"]),
});
export type ApiToken = z.infer<typeof ApiToken>;

export const NotificationChannel = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.enum(["slack", "webhook", "email"]),
  /** The mounted secret holding `url` (and `secret` for webhook signatures); null for email. */
  secretRef: z.string().nullable(),
  /** Email channels: recipient addresses (SMTP itself is configured on the API, never here). */
  recipients: z.array(z.string()),
  events: z.array(NotifyEventType),
  enabled: z.boolean(),
  createdBy: z.string(),
  pending: z.number().int(),
  sent: z.number().int(),
  failed: z.number().int(),
  last: z.object({ status: z.enum(["pending", "sent", "failed"]), error: z.string().nullable(), at: z.iso.datetime() }).nullable(),
});
export type NotificationChannel = z.infer<typeof NotificationChannel>;

/** Whether the API can send email, and from where. Never credentials. */
export const SmtpStatus = z.object({ configured: z.boolean(), from: z.string().nullable(), host: z.string().nullable() });
export type SmtpStatus = z.infer<typeof SmtpStatus>;

export const NotificationDelivery = z.object({
  id: z.uuid(),
  channel: z.string(),
  event: z.string(),
  title: z.string(),
  status: z.enum(["pending", "sent", "failed"]),
  attempts: z.number().int(),
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
});

export const Job = z.object({
  name: z.string(),
  description: z.string(),
  intervalSeconds: z.number().int(),
  enabled: z.boolean(),
  nextRunAt: z.iso.datetime(),
  lastStartedAt: z.iso.datetime().nullable(),
  lastFinishedAt: z.iso.datetime().nullable(),
  lastStatus: z.enum(["ok", "failed"]).nullable(),
  lastMessage: z.string().nullable(),
  updatedBy: z.string().nullable(),
});
export type Job = z.infer<typeof Job>;

export const SourceSync = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.enum(["helm_repo", "oci", "git"]),
  url: z.string(),
  /** The source secret's name (Helm repo or Git token), never its content. */
  credentialsRef: z.string().nullable(),
  /** Git sources: the ref and chart path followed, how it authenticates, the last commit imported or checked, and why the last new commit was refused. */
  git: z.object({ ref: z.string(), path: z.string(), auth: z.string(), lastCommit: z.string().nullable(), refusal: z.string().nullable() }).nullable(),
  charts: z.array(z.string()),
  enabled: z.boolean(),
  intervalMinutes: z.number().int(),
  versionRange: z.string().nullable(),
  lastRunAt: z.iso.datetime().nullable(),
  lastResult: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type SourceSync = z.infer<typeof SourceSync>;

export const AutomationLogEntry = z.object({ id: z.uuid(), rule: z.string(), subject: z.string(), message: z.string(), outcome: z.enum(["done", "skipped", "failed"]), at: z.iso.datetime() });

export const RolloutAutomation = z.object({
  autoAdvance: z.boolean(),
  autoStart: z.boolean(),
  /** Why auto-advance stopped (a refusal); null while it's running or off. */
  stoppedReason: z.string().nullable(),
  stoppedAt: z.iso.datetime().nullable(),
  updatedBy: z.string().nullable(),
});

export const AutomationOverview = z.object({
  /** Empty when the API runs with JOBS=off (or hasn't started its jobs yet). */
  jobs: z.array(Job),
  sources: z.array(SourceSync),
  rollouts: z.array(
    z.object({ ref: z.string(), status: z.string(), chart: z.string(), version: z.string(), autoStart: z.boolean(), stoppedReason: z.string().nullable(), updatedBy: z.string() }),
  ),
  log: z.array(AutomationLogEntry),
});

export const automationContract = {
  tokens: {
    /** The viewer's own API tokens in their organization. */
    list: base.output(z.array(ApiToken)),
    /**
     * Create a token; `token` is shown once and never again. Its level and scope can't exceed the creator's access
     * (checked now and at every use against the creator's current grants). Tokens never approve.
     */
    create: base
      .input(z.object({ name: z.string().min(1).max(100), expiresInDays: z.number().int().min(1).max(366).nullable(), level: NewTokenLevel.default("read"), scope: AccessScope.default({}) }))
      .output(z.object({ token: z.string(), apiToken: ApiToken })),
    revoke: base.input(z.object({ id: z.uuid() })).output(ok),
  },
  notifications: {
    events: base.output(z.array(z.object({ type: NotifyEventType, label: z.string() }))),
    channels: base.output(z.array(NotificationChannel)),
    /** SMTP status for Settings: configured or not, the From address and host. */
    smtp: base.output(SmtpStatus),
    /**
     * Create or update a channel (owners/admins). Slack/webhook: the URL goes into the named secret, never here.
     * Email: recipient addresses; the SMTP server and its credentials are the API's environment.
     */
    saveChannel: base
      .input(
        z.object({
          id: z.uuid().optional(),
          name: z.string().min(1).max(63),
          kind: z.enum(["slack", "webhook", "email"]),
          secretRef: z.string().max(253).nullable().optional(),
          recipients: z.array(z.string().max(254)).max(20).optional(),
          events: z.array(NotifyEventType).max(30),
          enabled: z.boolean(),
        }),
      )
      .output(z.object({ id: z.uuid() })),
    deleteChannel: base.input(z.object({ id: z.uuid() })).output(ok),
    /** Send a test message right away (owners/admins). */
    test: base.input(z.object({ id: z.uuid() })).output(z.object({ ok: z.boolean(), message: z.string() })),
    deliveries: base.output(z.array(NotificationDelivery)),
  },
  automation: {
    overview: base.output(AutomationOverview),
    /** Turn a job on or off for every replica (owners/admins). */
    setJob: base.input(z.object({ name: z.string().max(63), enabled: z.boolean() })).output(ok),
    /** Run a job on the next tick (owners/admins). */
    runJob: base.input(z.object({ name: z.string().max(63) })).output(ok),
    rollout: base.input(z.object({ ref })).output(RolloutAutomation),
    /** Auto-advance (and auto-start) for one rollout (owners/admins). Never approves; stops at the first refusal. */
    setRollout: base.input(z.object({ ref, autoAdvance: z.boolean(), autoStart: z.boolean().optional() })).output(ok),
    chart: base.input(z.object({ chartId: z.uuid() })).output(z.object({ autoPublishRegistryIds: z.array(z.uuid()), updatedBy: z.string().nullable() })),
    /** Push every version published from a draft to these registries (owners/admins; authored charts). */
    setChart: base.input(z.object({ chartId: z.uuid(), autoPublishRegistryIds: z.array(z.uuid()).max(10) })).output(ok),
    /** Sync settings for a Helm repo source (owners/admins). */
    setSource: base
      .input(z.object({ sourceId: z.uuid(), enabled: z.boolean(), intervalMinutes: z.number().int().min(15).max(7 * 24 * 60), versionRange: z.string().max(200).nullable() }))
      .output(ok),
  },
};
