import type { NotificationChannel, NotifyEventType, SmtpStatus } from "@charthouse/contracts";

/** Sample notification settings for MOCK_API=1 (labels as packages/domain/src/notify.ts has them). */
export const notifyEvents: { type: NotifyEventType; label: string }[] = [
  { type: "rollout.planned", label: "Rollout planned, awaiting approval" },
  { type: "rollout.approved", label: "Rollout approved, ready to start" },
  { type: "rollout.wave_delivered", label: "Wave delivered" },
  { type: "rollout.target_failed", label: "Cluster failed" },
  { type: "rollout.auto_paused", label: "Rollout paused automatically" },
  { type: "rollout.done", label: "Rollout done" },
  { type: "rollout.aborted", label: "Rollout aborted" },
  { type: "chart.version_published", label: "Chart version published or imported" },
  { type: "policy.violation", label: "Fleet policy violation" },
  { type: "image.version_built", label: "Image watch built a version" },
  { type: "automation.stopped", label: "Automation stopped or failed" },
  { type: "security.kev_found", label: "Known exploited CVE (KEV) newly running in the fleet" },
  { type: "security.critical_fixable", label: "New critical CVE with a fix, in production" },
  { type: "agent.offline", label: "Agent went silent, or came back" },
  { type: "crd.drift", label: "New CRD drift detected" },
  { type: "release.drift", label: "A release drifted from what Charthouse delivered" },
];

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

export const notifyChannels: NotificationChannel[] = [
  {
    id: "6b1d3c1e-0000-4000-8000-000000000001",
    name: "platform-alerts",
    kind: "slack",
    secretRef: "notify-platform-slack",
    recipients: [],
    events: notifyEvents.map((e) => e.type),
    enabled: true,
    createdBy: "Morgan Reyes",
    pending: 0,
    sent: 42,
    failed: 0,
    last: { status: "sent", error: null, at: ago(18) },
  },
  {
    id: "6b1d3c1e-0000-4000-8000-000000000002",
    name: "security-oncall",
    kind: "email",
    secretRef: null,
    recipients: ["secops@example.com", "oncall@example.com"],
    events: ["security.kev_found", "security.critical_fixable", "agent.offline", "crd.drift"],
    enabled: true,
    createdBy: "Morgan Reyes",
    pending: 1,
    sent: 7,
    failed: 0,
    last: { status: "sent", error: null, at: ago(65) },
  },
];

export const smtpStatus: SmtpStatus = { configured: true, from: "Charthouse <charthouse@example.com>", host: "smtp.example.com" };

export const notifyDeliveries = [
  { id: "7c2e0000-0000-4000-8000-000000000001", channel: "security-oncall", event: "security.kev_found", title: "CVE-2026-31337 (known exploited) is running in the fleet", status: "pending" as const, attempts: 1, lastError: "smtp.example.com: 421 4.7.0 try again later", createdAt: ago(4), sentAt: null },
  { id: "7c2e0000-0000-4000-8000-000000000002", channel: "platform-alerts", event: "rollout.done", title: "R-0042 done: traefik → 39.0.0", status: "sent" as const, attempts: 1, lastError: null, createdAt: ago(18), sentAt: ago(18) },
  { id: "7c2e0000-0000-4000-8000-000000000003", channel: "security-oncall", event: "agent.offline", title: "Agent on prod-eu-2 is back online", status: "sent" as const, attempts: 1, lastError: null, createdAt: ago(65), sentAt: ago(65) },
];
