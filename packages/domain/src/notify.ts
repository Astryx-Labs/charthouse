/**
 * Notifications: Slack incoming webhooks, generic webhooks and email,
 * subscribed to event types. `notify()` only queues (one notification_deliveries row per
 * subscribed channel), so callers never wait on, or fail because of, a slow
 * receiver; the notifications job sends the queue with retries and backoff.
 *
 * Channel URLs are credentials and live in mounted secrets: a channel names
 * one with `secretRef` and the API resolves `<NOTIFY_SECRETS_DIR>/<ref>/url`
 * (and `/secret`, the HMAC key generic webhooks are signed with).
 *
 * Sends go through safeFetch (safe-fetch.ts): a receiver on a private or
 * internal address needs CHARTHOUSE_FETCH_ALLOW_PRIVATE.
 *
 * Email channels store recipient addresses only; mail goes through the SMTP
 * server the operator configured in the API's environment (mail.ts). That host
 * isn't user-supplied, so it isn't behind the SSRF guard.
 *
 * Payloads carry titles, messages, links and facts Charthouse already shows in
 * its UI: never credentials, release values or file contents.
 */
import { createHmac } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, asc, count, desc, eq, inArray, lte, sql } from "drizzle-orm";

import { DomainError } from "./errors";
import { htmlLayout, MAX_RECIPIENTS, normalizeRecipients, subjectLine, type Mailer, type MailMessage } from "./mail";
import { safeFetch } from "./safe-fetch";
import type { OrgId } from "./scope";

const { notificationChannels, notificationDeliveries, rollouts, charts, chartVersions } = schema;

export const NOTIFY_EVENTS = [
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
] as const;

export type NotifyEventType = (typeof NOTIFY_EVENTS)[number]["type"];
export const isNotifyEventType = (t: string): t is NotifyEventType => NOTIFY_EVENTS.some((e) => e.type === t);

export type NotifyEvent = {
  type: NotifyEventType;
  /** One line: "R-0004 planned: traefik → 39.0.0". */
  title: string;
  text: string;
  /** A path in the web app ("/rollouts/R-0004"); made absolute with PUBLIC_URL. */
  link?: string;
  facts?: { label: string; value: string }[];
  /** The automation rule that caused it, when automation did. */
  rule?: string;
  /** For webhook receivers: ids they can look things up by. */
  data?: Record<string, string | number | boolean | null>;
};

export type NotifyDeps = {
  /** The channel's URL (and HMAC secret) from the secret named `ref`, or null. */
  resolveSecret: (ref: string) => Promise<{ url: string; secret: string | null } | null>;
  /** The web app's origin, for links. */
  publicUrl: string;
  fetch?: typeof fetch;
  /** SMTP, from the API's environment; null or absent when it isn't configured (email channels then fail with a reason). */
  mailer?: Mailer | null;
};

export const MAX_ATTEMPTS = 6;
const SEND_TIMEOUT_MS = 10_000;
const SECRET_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Wait before attempt n+1 after n failed attempts: 30 s, 1 min, 2, 4, 8 min, capped at 1 h. */
export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 3_600_000);
}

// ---------------------------------------------------------------------------
// Queueing

/**
 * Queue an event for every enabled channel of the organization subscribed to its type. Never throws:
 * notifications must not break the action that caused them.
 */
export async function notify(db: Db, orgId: OrgId, event: NotifyEvent): Promise<number> {
  try {
    const channels = await db
      .select({ id: notificationChannels.id, events: notificationChannels.events })
      .from(notificationChannels)
      .where(and(eq(notificationChannels.organizationId, orgId), eq(notificationChannels.enabled, true)));
    const to = channels.filter((c) => c.events.includes(event.type));
    if (!to.length) return 0;
    const payload = { ...event, at: new Date().toISOString() } as Record<string, unknown>;
    await db.insert(notificationDeliveries).values(to.map((c) => ({ channelId: c.id, event: event.type, payload })));
    return to.length;
  } catch (err) {
    console.error("[notify]", err);
    return 0;
  }
}

type RolloutKind = "planned" | "ready" | "delivered" | "failed" | "auto_paused" | "done" | "aborted";
const ROLLOUT_EVENTS: Record<RolloutKind, NotifyEventType> = {
  planned: "rollout.planned",
  ready: "rollout.approved",
  delivered: "rollout.wave_delivered",
  failed: "rollout.target_failed",
  auto_paused: "rollout.auto_paused",
  done: "rollout.done",
  aborted: "rollout.aborted",
};
const VERB: Record<RolloutKind, string> = { planned: "planned", ready: "ready to start", delivered: "wave delivered", failed: "cluster failed", auto_paused: "paused automatically", done: "done", aborted: "aborted" };

/**
 * The hook rollout events go through (rollouts.ts and rollback.ts `log()`):
 * kinds that map to a notification type are queued (to the rollout's organization's channels), the rest ignored.
 */
export async function notifyRolloutEvent(db: Db, e: { rolloutId: string; kind: string | null | undefined; actor: string; message: string }): Promise<void> {
  if (!e.kind || !(e.kind in ROLLOUT_EVENTS)) return;
  const kind = e.kind as RolloutKind;
  try {
    const [r] = await db
      .select({ organizationId: rollouts.organizationId, ref: rollouts.ref, kind: rollouts.kind, status: rollouts.status, approvalsRequired: rollouts.approvalsRequired, chart: charts.name, version: chartVersions.version })
      .from(rollouts)
      .innerJoin(charts, eq(charts.id, rollouts.chartId))
      .innerJoin(chartVersions, eq(chartVersions.id, rollouts.toVersionId))
      .where(eq(rollouts.id, e.rolloutId));
    if (!r) return;
    const waiting = kind === "planned" && r.status === "planned" ? ` Needs ${r.approvalsRequired} ${r.approvalsRequired === 1 ? "approval" : "approvals"}.` : "";
    await notify(db, r.organizationId, {
      type: ROLLOUT_EVENTS[kind],
      // A removal has no target version: say what it removes.
      title: r.kind === "remove" ? `${r.ref} ${VERB[kind]}: remove ${r.chart}` : r.kind === "adopt" ? `${r.ref} ${VERB[kind]}: adopt ${r.chart}` : `${r.ref} ${VERB[kind]}: ${r.chart} → ${r.version}`,
      text: `${e.message}${waiting}`,
      link: `/rollouts/${r.ref}`,
      facts: [
        { label: "Rollout", value: r.ref },
        { label: "By", value: e.actor },
      ],
      ...(e.actor === "automation" ? { rule: "automation" } : {}),
      data: { rollout: r.ref, kind: r.kind, chart: r.chart, version: r.version, status: r.status },
    });
  } catch (err) {
    console.error("[notify] rollout event", err);
  }
}

// ---------------------------------------------------------------------------
// Payloads

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function absoluteLink(link: string | undefined, publicUrl: string): string | null {
  if (!link) return null;
  try {
    return new URL(link, publicUrl.endsWith("/") ? publicUrl : `${publicUrl}/`).toString();
  } catch {
    return null;
  }
}

/** A readable Slack message: bold title, the text, facts as context, and a link into Charthouse. */
export function slackPayload(event: NotifyEvent, publicUrl: string) {
  const url = absoluteLink(event.link, publicUrl);
  const body = `*${esc(event.title)}*\n${esc(event.text)}${url ? `\n<${url}|Open in Charthouse>` : ""}`;
  const facts = [...(event.facts ?? []), ...(event.rule ? [{ label: "Rule", value: event.rule }] : [])];
  return {
    text: event.title,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: body } },
      ...(facts.length ? [{ type: "context", elements: [{ type: "mrkdwn", text: facts.map((f) => `*${esc(f.label)}:* ${esc(f.value)}`).join("  ·  ") }] }] : []),
    ],
  };
}

/** A notification as email: the title as subject, text and facts, and a link into Charthouse. */
export function emailMessage(event: NotifyEvent, publicUrl: string, to: string[]): MailMessage {
  const url = absoluteLink(event.link, publicUrl);
  const facts = [...(event.facts ?? []), ...(event.rule ? [{ label: "Rule", value: event.rule }] : [])];
  const footer = "Sent by Charthouse because this address is on an email notification channel. Owners and admins change channels in Settings > Notifications.";
  const text = [event.title, "", event.text, ...(facts.length ? ["", ...facts.map((f) => `${f.label}: ${f.value}`)] : []), ...(url ? ["", `Open in Charthouse: ${url}`] : []), "", "--", footer, ""].join("\n");
  return {
    to,
    subject: subjectLine(`[Charthouse] ${event.title}`),
    text,
    html: htmlLayout({ heading: event.title, paragraphs: [event.text], facts, link: url ? { href: url, label: "Open in Charthouse" } : null, footer }),
  };
}

/** HMAC-SHA256 over `<timestamp>.<body>`, hex: what `x-charthouse-signature: sha256=…` carries. */
export function signBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/**
 * A generic webhook request. Receivers verify by recomputing the signature over
 * `x-charthouse-timestamp` + "." + the raw body with their copy of the secret,
 * and should refuse timestamps more than a few minutes old.
 */
export function webhookRequest(event: NotifyEvent & { at?: string }, opts: { deliveryId: string; secret: string | null; publicUrl: string; now?: Date }) {
  const timestamp = String(Math.floor((opts.now ?? new Date()).getTime() / 1000));
  const body = JSON.stringify({
    id: opts.deliveryId,
    type: event.type,
    title: event.title,
    text: event.text,
    url: absoluteLink(event.link, opts.publicUrl),
    facts: event.facts ?? [],
    rule: event.rule ?? null,
    data: event.data ?? {},
    at: event.at ?? new Date().toISOString(),
  });
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "Charthouse-Webhook",
    "x-charthouse-event": event.type,
    "x-charthouse-delivery": opts.deliveryId,
    "x-charthouse-timestamp": timestamp,
  };
  if (opts.secret) headers["x-charthouse-signature"] = signBody(opts.secret, timestamp, body);
  return { body, headers };
}

/** Channel URLs must be https (http only to localhost, for development). */
export function checkChannelUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("the secret's url isn't a URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) throw new Error("channel URLs must use https");
  return url;
}

// ---------------------------------------------------------------------------
// Sending

type Channel = typeof notificationChannels.$inferSelect;

/** Send one event to one channel now. Throws with a readable reason on any failure. */
export async function deliver(channel: Pick<Channel, "kind" | "secretRef"> & { recipients?: string[] }, event: NotifyEvent & { at?: string }, deliveryId: string, deps: NotifyDeps): Promise<void> {
  if (channel.kind === "email") {
    if (!deps.mailer) throw new Error("SMTP isn't configured on the API (set SMTP_URL, or SMTP_HOST and SMTP_FROM)");
    if (!channel.recipients?.length) throw new Error("the channel has no recipients");
    try {
      await deps.mailer.send(emailMessage(event, deps.publicUrl, channel.recipients));
    } catch (err) {
      throw new Error(`${deps.mailer.host}: ${(err as Error).message}`);
    }
    return;
  }
  if (!channel.secretRef) throw new Error("the channel has no secret");
  const secret = await deps.resolveSecret(channel.secretRef);
  if (!secret?.url) throw new Error(`secret ${channel.secretRef} has no url (mount it at <NOTIFY_SECRETS_DIR>/${channel.secretRef}/url)`);
  const url = checkChannelUrl(secret.url);
  const req =
    channel.kind === "slack"
      ? { body: JSON.stringify(slackPayload(event, deps.publicUrl)), headers: { "content-type": "application/json" } as Record<string, string> }
      : webhookRequest(event, { deliveryId, secret: secret.secret, publicUrl: deps.publicUrl });
  let res: Response;
  try {
    res = await (deps.fetch ?? safeFetch)(url.toString(), { method: "POST", body: req.body, headers: req.headers, redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`${url.host}: ${(err as Error).message}`);
  }
  if (res.status < 200 || res.status >= 300) {
    const detail = (await res.text().catch(() => "")).slice(0, 200).trim();
    throw new Error(`${url.host} answered HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }
}

/** Send what's due: pending deliveries whose next attempt has come. Failures back off; after MAX_ATTEMPTS they're marked failed. */
export async function sendDue(db: Db, deps: NotifyDeps, opts: { limit?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const due = await db
    .select({ d: notificationDeliveries, channel: notificationChannels })
    .from(notificationDeliveries)
    .innerJoin(notificationChannels, eq(notificationChannels.id, notificationDeliveries.channelId))
    .where(and(eq(notificationDeliveries.status, "pending"), lte(notificationDeliveries.nextAttemptAt, now)))
    .orderBy(asc(notificationDeliveries.nextAttemptAt))
    .limit(opts.limit ?? 100);
  const out = { sent: 0, retrying: 0, failed: 0 };
  for (const { d, channel } of due) {
    const attempts = d.attempts + 1;
    try {
      await deliver(channel, d.payload as unknown as NotifyEvent, d.id, deps);
      await db.update(notificationDeliveries).set({ status: "sent", attempts, sentAt: new Date(), lastError: null }).where(eq(notificationDeliveries.id, d.id));
      out.sent++;
    } catch (err) {
      const message = (err as Error).message.slice(0, 500);
      const failed = attempts >= MAX_ATTEMPTS;
      await db
        .update(notificationDeliveries)
        .set({ status: failed ? "failed" : "pending", attempts, lastError: message, nextAttemptAt: new Date(now.getTime() + backoffMs(attempts)) })
        .where(eq(notificationDeliveries.id, d.id));
      if (failed) out.failed++;
      else out.retrying++;
    }
  }
  // Keep the outbox small: sent or failed deliveries older than 30 days go.
  await db.delete(notificationDeliveries).where(and(inArray(notificationDeliveries.status, ["sent", "failed"]), lte(notificationDeliveries.createdAt, new Date(now.getTime() - 30 * 86_400_000))));
  return out;
}

/** Send a test message to one channel right away (not queued), and say how it went. */
export async function sendTest(db: Db, orgId: OrgId, deps: NotifyDeps, channelId: string, actor: string): Promise<{ ok: boolean; message: string }> {
  const [channel] = await db
    .select()
    .from(notificationChannels)
    .where(and(eq(notificationChannels.id, channelId), eq(notificationChannels.organizationId, orgId)));
  if (!channel) throw new DomainError("NOT_FOUND", "Channel not found");
  try {
    await deliver(channel, { type: "rollout.planned", title: "Test notification from Charthouse", text: `${actor} sent this to check the ${channel.name} channel.`, link: "/settings/notifications" }, "test", deps);
    return { ok: true, message: "Sent" };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Channels

export type ChannelInput = { id?: string; name: string; kind: "slack" | "webhook" | "email"; secretRef?: string | null; recipients?: string[]; events: string[]; enabled: boolean };

export async function listChannels(db: Db, orgId: OrgId) {
  const rows = await db.select().from(notificationChannels).where(eq(notificationChannels.organizationId, orgId)).orderBy(asc(notificationChannels.name));
  const stats = rows.length
    ? await db
        .select({ channelId: notificationDeliveries.channelId, status: notificationDeliveries.status, n: count() })
        .from(notificationDeliveries)
        .where(inArray(notificationDeliveries.channelId, rows.map((r) => r.id)))
        .groupBy(notificationDeliveries.channelId, notificationDeliveries.status)
    : [];
  const last = rows.length
    ? await db
        .selectDistinctOn([notificationDeliveries.channelId], { channelId: notificationDeliveries.channelId, status: notificationDeliveries.status, lastError: notificationDeliveries.lastError, at: sql<Date>`coalesce(${notificationDeliveries.sentAt}, ${notificationDeliveries.createdAt})` })
        .from(notificationDeliveries)
        .where(and(inArray(notificationDeliveries.channelId, rows.map((r) => r.id)), sql`${notificationDeliveries.attempts} > 0`))
        .orderBy(notificationDeliveries.channelId, desc(notificationDeliveries.createdAt))
    : [];
  return rows.map((r) => {
    const n = (s: string) => Number(stats.find((x) => x.channelId === r.id && x.status === s)?.n ?? 0);
    const l = last.find((x) => x.channelId === r.id);
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      secretRef: r.secretRef,
      recipients: r.recipients,
      events: r.events.filter(isNotifyEventType),
      enabled: r.enabled,
      createdBy: r.createdBy,
      pending: n("pending"),
      sent: n("sent"),
      failed: n("failed"),
      last: l ? { status: l.status, error: l.lastError, at: new Date(l.at).toISOString() } : null,
    };
  });
}

export async function saveChannel(db: Db, orgId: OrgId, input: ChannelInput, actor: string): Promise<{ id: string }> {
  const name = input.name.trim();
  if (!name) throw new DomainError("CONFLICT", "Name the channel");
  let secretRef: string | null = null;
  let recipients: string[] = [];
  if (input.kind === "email") {
    try {
      recipients = normalizeRecipients(input.recipients ?? []);
    } catch (err) {
      throw new DomainError("CONFLICT", (err as Error).message);
    }
    if (!recipients.length) throw new DomainError("CONFLICT", "Add at least one recipient");
    if (recipients.length > MAX_RECIPIENTS) throw new DomainError("CONFLICT", `At most ${MAX_RECIPIENTS} recipients per channel`);
  } else {
    secretRef = (input.secretRef ?? "").trim();
    if (!SECRET_NAME.test(secretRef) || secretRef.includes("..")) throw new DomainError("CONFLICT", "The secret reference is a Kubernetes secret name (lowercase letters, digits, - and .); paste the URL into that secret, not here");
  }
  const unknown = input.events.filter((e) => !isNotifyEventType(e));
  if (unknown.length) throw new DomainError("CONFLICT", `Unknown event types: ${unknown.join(", ")}`);
  const values = { name, kind: input.kind, secretRef, recipients, events: [...new Set(input.events)], enabled: input.enabled };
  const [clash] = await db
    .select({ id: notificationChannels.id })
    .from(notificationChannels)
    .where(and(eq(notificationChannels.organizationId, orgId), eq(notificationChannels.name, name)));
  if (clash && clash.id !== input.id) throw new DomainError("CONFLICT", `A channel named ${name} exists`);
  if (input.id) {
    const done = await db
      .update(notificationChannels)
      .set(values)
      .where(and(eq(notificationChannels.id, input.id), eq(notificationChannels.organizationId, orgId)))
      .returning({ id: notificationChannels.id });
    if (!done.length) throw new DomainError("NOT_FOUND", "Channel not found");
    return { id: input.id };
  }
  const [row] = await db
    .insert(notificationChannels)
    .values({ ...values, organizationId: orgId, createdBy: actor })
    .returning({ id: notificationChannels.id });
  return { id: row!.id };
}

export async function deleteChannel(db: Db, orgId: OrgId, id: string) {
  const done = await db
    .delete(notificationChannels)
    .where(and(eq(notificationChannels.id, id), eq(notificationChannels.organizationId, orgId)))
    .returning({ id: notificationChannels.id });
  if (!done.length) throw new DomainError("NOT_FOUND", "Channel not found");
}

/** The latest deliveries across the organization's channels, for the settings page. */
export async function recentDeliveries(db: Db, orgId: OrgId, limit = 30) {
  const rows = await db
    .select({ d: notificationDeliveries, channel: notificationChannels.name })
    .from(notificationDeliveries)
    .innerJoin(notificationChannels, eq(notificationChannels.id, notificationDeliveries.channelId))
    .where(eq(notificationChannels.organizationId, orgId))
    .orderBy(desc(notificationDeliveries.createdAt))
    .limit(limit);
  return rows.map(({ d, channel }) => ({
    id: d.id,
    channel,
    event: d.event,
    title: String((d.payload as { title?: unknown }).title ?? d.event),
    status: d.status,
    attempts: d.attempts,
    lastError: d.lastError,
    createdAt: d.createdAt.toISOString(),
    sentAt: d.sentAt?.toISOString() ?? null,
  }));
}
