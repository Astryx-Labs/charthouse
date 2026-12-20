"use client";

import type { NotificationChannel, SmtpStatus } from "@charthouse/contracts";
import { useActionState, useId, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import { deleteChannel, saveChannel, testChannel, type ChannelState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

type Kind = NotificationChannel["kind"];

export function ChannelForm({ events, channel, smtp }: { events: { type: string; label: string }[]; channel?: NotificationChannel; smtp: SmtpStatus | null }) {
  const [state, action, pending] = useActionState<ChannelState, FormData>(saveChannel, { error: null });
  const [kind, setKind] = useState<Kind>(channel?.kind ?? "slack");
  const selected = new Set<string>(channel?.events ?? events.map((e) => e.type));
  const formId = useId();
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-3">
      {channel && <input type="hidden" name="id" value={channel.id} />}
      <label className="space-y-1">
        <span className="block text-xs text-muted">Name</span>
        <input name="name" required maxLength={63} defaultValue={channel?.name} placeholder={kind === "email" ? "security-oncall" : "platform-alerts"} className={inputClass} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Kind</span>
        <select name="kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)} className={inputClass}>
          <option value="slack">Slack incoming webhook</option>
          <option value="webhook">Generic webhook (signed JSON)</option>
          <option value="email">Email</option>
        </select>
      </label>
      {kind === "email" ? (
        <label className="space-y-1">
          <span className="block text-xs text-muted">Recipients (comma or one per line, up to 20)</span>
          <textarea
            name="recipients"
            required
            rows={2}
            defaultValue={channel?.recipients.join("\n")}
            placeholder={"secops@example.com\noncall@example.com"}
            aria-describedby={`${formId}-smtp`}
            className={`${inputClass} min-h-10 py-2`}
          />
          <span id={`${formId}-smtp`} className={`block text-xs ${smtp && !smtp.configured ? "text-warn" : "text-muted"}`}>
            {smtp?.configured ? `Sent from ${smtp.from}` : smtp ? "SMTP isn't configured on the API yet: deliveries will fail until it is." : null}
          </span>
        </label>
      ) : (
        <label className="space-y-1">
          <span className="block text-xs text-muted">Secret holding url (and secret)</span>
          <input name="secretRef" required maxLength={253} defaultValue={channel?.secretRef ?? ""} placeholder="notify-platform-slack" className={`${inputClass} font-mono`} />
        </label>
      )}
      <fieldset className="sm:col-span-3">
        <legend className="mb-1 text-xs text-muted">Events</legend>
        <div className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {events.map((e) => (
            <label key={e.type} className="flex items-center gap-2">
              <input type="checkbox" name="events" value={e.type} defaultChecked={selected.has(e.type)} />
              <span>{e.label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
        <label className="flex items-center gap-2">
          <input type="checkbox" name="enabled" defaultChecked={channel?.enabled ?? true} />
          <span>Enabled</span>
        </label>
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Saving…" : channel ? "Save" : "Add channel"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Saved</span>}
      </div>
    </form>
  );
}

export function TestChannel({ id }: { id: string }) {
  const [state, action, pending] = useActionState<ChannelState, FormData>(testChannel, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <button type="submit" disabled={pending} className={`${btn} border border-line-strong hover:bg-hover`}>
        {pending ? "Sending…" : "Send test"}
      </button>
      {state.error && <span className="max-w-xs text-right text-xs text-break">{state.error}</span>}
      {state.message && !state.error && <span className="text-xs text-safe">{state.message}</span>}
    </form>
  );
}

export function DeleteChannel({ id, name }: { id: string; name: string }) {
  const [state, action, pending] = useActionState<ChannelState, FormData>(deleteChannel, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit disabled={pending} confirm={`Remove the ${name} channel? Its queued notifications are dropped.`} className={`${btn} text-muted hover:text-break`}>
        Remove
      </ConfirmSubmit>
      {state.error && <span className="max-w-xs text-right text-xs text-break">{state.error}</span>}
    </form>
  );
}
