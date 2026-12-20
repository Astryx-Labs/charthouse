"use client";

import type { SmtpStatus } from "@charthouse/contracts";
import { useActionState, useEffect, useRef, useState } from "react";

import { Field, inputClass } from "@/components/ui";

import { cancelInvitation, inviteMember, type MemberActionState } from "./actions";
import { MEMBER_ROLE_OPTIONS } from "./roles";

export function InviteForm({ smtp }: { smtp: SmtpStatus | null }) {
  const [state, action, pending] = useActionState<MemberActionState, FormData>(inviteMember, { error: null });
  const formRef = useRef<HTMLFormElement>(null);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (submitted && !pending && !state.error) formRef.current?.reset();
  }, [submitted, pending, state.error]);

  return (
    <form ref={formRef} action={action} onSubmit={() => setSubmitted(true)} className="space-y-3">
      <Field label="Email" htmlFor="invite-email">
        <input id="invite-email" name="email" type="email" required placeholder="name@example.com" className={inputClass} />
      </Field>
      <Field label="Role" htmlFor="invite-role">
        <select id="invite-role" name="role" defaultValue="member" className={inputClass}>
          {MEMBER_ROLE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </Field>
      {state.error && <p className="text-sm text-break">{state.error}</p>}
      <button type="submit" disabled={pending} className="inline-flex min-h-10 items-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-60">
        {pending ? "Creating…" : "Create invitation"}
      </button>
      <p className="text-xs text-muted">
        {smtp?.configured
          ? `The invite link is emailed from ${smtp.from}. You can also copy it from the pending list.`
          : "Email isn't set up (SMTP on the API): copy the link from the pending list and send it yourself."}
      </p>
    </form>
  );
}

export function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(url);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      className="text-brass hover:underline"
    >
      {copied ? "Copied" : "Copy link"}
    </button>
  );
}

export function CancelInvitation({ invitationId }: { invitationId: string }) {
  const [state, action, pending] = useActionState<MemberActionState, FormData>(cancelInvitation, { error: null });
  return (
    <form action={action} className="inline-flex flex-col items-end">
      <input type="hidden" name="invitationId" value={invitationId} />
      <button type="submit" disabled={pending} className="text-muted hover:text-break disabled:opacity-60">
        {pending ? "Canceling…" : "Cancel"}
      </button>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}
