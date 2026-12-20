import type { NotificationChannel, SmtpStatus } from "@charthouse/contracts";
import type { Metadata } from "next";

import { Badge, ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { LocalTime } from "../freezes/forms";
import { ChannelForm, DeleteChannel, TestChannel } from "./forms";

export const metadata: Metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

const STATUS = { pending: "warning", sent: "safe", failed: "breaking" } as const;

export default async function NotificationsPage() {
  const viewer = await getViewer();
  let channels: NotificationChannel[] = [];
  let events: { type: string; label: string }[] = [];
  let deliveries: Awaited<ReturnType<ReturnType<typeof api>["notifications"]["deliveries"]>> = [];
  let smtp: SmtpStatus | null = null;
  let error: string | null = null;
  try {
    [channels, events, deliveries, smtp] = await Promise.all([api().notifications.channels(), api().notifications.events(), api().notifications.deliveries(), api().notifications.smtp()]);
  } catch (err) {
    error = errorMessage(err);
  }
  const label = new Map(events.map((e) => [e.type, e.label]));
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Notifications"
        subtitle="Slack incoming webhooks, generic webhooks and email, per event. A webhook URL is a credential, so it lives in a mounted secret (url, plus secret for the webhook HMAC signature), never in Charthouse; email channels hold recipient addresses only. Sends retry with backoff, up to 6 attempts."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {smtp && (
        <p className="flex flex-wrap items-center gap-2 text-sm" aria-label="Email (SMTP) status">
          <span className="text-muted">Email:</span>
          {smtp.configured ? (
            <>
              <Badge tone="safe">SMTP configured</Badge>
              <span>
                from <span className="font-mono">{smtp.from}</span> via <span className="font-mono">{smtp.host}</span>
              </span>
            </>
          ) : (
            <>
              <Badge tone="warning">SMTP not configured</Badge>
              <span className="text-muted">
                Set <span className="font-mono">SMTP_URL</span> (or <span className="font-mono">SMTP_HOST</span>) and <span className="font-mono">SMTP_FROM</span> on the API to send email; invite links are copied by hand until then.
              </span>
            </>
          )}
        </p>
      )}
      <Panel title={`Channels (${channels.length})`} flush>
        {channels.length === 0 ? (
          <p className="p-4 text-muted">No channels yet.</p>
        ) : (
          <Table head={["Channel", "Events", "Deliveries", "Last", ""]} minWidth={860}>
            {channels.map((c) => (
              <tr key={c.id} className="align-top">
                <td>
                  <div className="font-medium">
                    {c.name} {!c.enabled && <Badge>off</Badge>}
                  </div>
                  <div className="max-w-md break-words text-xs text-muted">
                    {c.kind === "email" ? (
                      <>
                        Email · {c.recipients.length === 1 ? "1 recipient" : `${c.recipients.length} recipients`}: {c.recipients.join(", ")}
                      </>
                    ) : (
                      <>
                        {c.kind === "slack" ? "Slack" : "Webhook"} · secret <span className="font-mono">{c.secretRef}</span>
                      </>
                    )}
                  </div>
                  {viewer.canManage && (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-sm text-brass">Edit</summary>
                      <div className="mt-2 rounded-md border border-line p-3">
                        <ChannelForm events={events} channel={c} smtp={smtp} />
                      </div>
                    </details>
                  )}
                </td>
                <td className="text-xs">{c.events.length === events.length ? "all events" : c.events.map((e) => label.get(e) ?? e).join(", ") || <span className="text-muted">none</span>}</td>
                <td className="whitespace-nowrap text-xs tabular-nums">
                  {c.sent} sent · {c.pending} queued · {c.failed} failed
                </td>
                <td className="text-xs">
                  {c.last ? (
                    <>
                      <Badge tone={STATUS[c.last.status]}>{c.last.status}</Badge> <LocalTime iso={c.last.at} />
                      {c.last.error && <div className="mt-1 max-w-xs text-break">{c.last.error}</div>}
                    </>
                  ) : (
                    <span className="text-muted">nothing sent yet</span>
                  )}
                </td>
                <td className="text-right">
                  {viewer.canManage && (
                    <div className="flex flex-col items-end gap-1">
                      <TestChannel id={c.id} />
                      <DeleteChannel id={c.id} name={c.name} />
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
      {viewer.canManage ? (
        <Panel title="Add a channel">
          <ChannelForm events={events} smtp={smtp} />
          <p className="mt-3 text-xs text-muted">
            Email goes through the API&apos;s SMTP server to the listed recipients. For Slack and webhooks, mount the secret at <span className="font-mono">$NOTIFY_SECRETS_DIR/&lt;name&gt;/url</span> (and <span className="font-mono">/secret</span> for generic webhooks). Webhook requests carry{" "}
            <span className="font-mono">x-charthouse-signature: sha256=HMAC(secret, timestamp + &quot;.&quot; + body)</span> and <span className="font-mono">x-charthouse-timestamp</span>.
          </p>
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins manage channels.</p>
      )}
      <Panel title="Recent deliveries" flush>
        {deliveries.length === 0 ? (
          <p className="p-4 text-muted">Nothing queued or sent yet.</p>
        ) : (
          <Table head={["", "Channel", "Notification", "Attempts", "Queued"]} minWidth={760}>
            {deliveries.map((d) => (
              <tr key={d.id} className="align-top">
                <td>
                  <Badge tone={STATUS[d.status]}>{d.status}</Badge>
                </td>
                <td>{d.channel}</td>
                <td>
                  {d.title}
                  {d.lastError && d.status !== "sent" && <div className="text-xs text-break">{d.lastError}</div>}
                </td>
                <td className="tabular-nums">{d.attempts}</td>
                <td className="whitespace-nowrap">
                  <LocalTime iso={d.createdAt} />
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
  );
}
