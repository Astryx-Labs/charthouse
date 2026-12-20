"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { Field, inputClass } from "@/components/ui";
import { authClient } from "@/lib/auth-client";

const primary = "inline-flex min-h-11 w-full items-center justify-center rounded-md bg-accent font-semibold text-on-accent hover:bg-accent/90 disabled:opacity-60";

/** New account: name + password; the email is the invited one and can't be changed. */
export function AcceptAsNewUser({ invitationId, email }: { invitationId: string; email: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const password = String(form.get("password") ?? "");
    if (password !== String(form.get("confirm") ?? "")) {
      setError("The passwords don't match.");
      return;
    }
    setPending(true);
    setError(null);
    const res = await fetch(`/api/auth/invitations/${encodeURIComponent(invitationId)}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: String(form.get("name") ?? ""), password }),
    });
    if (!res.ok) {
      setPending(false);
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      setError(body?.message ?? "Could not accept the invitation.");
      return;
    }
    router.push("/");
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <Field label="Email" htmlFor="email">
        <input id="email" value={email} readOnly className={`${inputClass} text-muted`} />
      </Field>
      <Field label="Your name" htmlFor="name">
        <input id="name" name="name" required autoComplete="name" className={inputClass} />
      </Field>
      <Field label="Password" htmlFor="password" hint="At least 12 characters.">
        <input id="password" name="password" type="password" required minLength={12} autoComplete="new-password" className={inputClass} />
      </Field>
      <Field label="Confirm password" htmlFor="confirm">
        <input id="confirm" name="confirm" type="password" required minLength={12} autoComplete="new-password" className={inputClass} />
      </Field>
      {error && (
        <p role="alert" className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-break">
          {error}
        </p>
      )}
      <button type="submit" disabled={pending} className={primary}>
        {pending ? "Joining…" : "Create account and join"}
      </button>
    </form>
  );
}

/** Already signed in as the invited email: one click. */
export function AcceptAsSignedIn({ invitationId, organizationName }: { invitationId: string; organizationName: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function accept() {
    setPending(true);
    setError(null);
    const { data, error } = await authClient.organization.acceptInvitation({ invitationId });
    if (error) {
      setPending(false);
      setError(error.message ?? "Could not accept the invitation.");
      return;
    }
    const organizationId = (data as { member?: { organizationId?: string } } | null)?.member?.organizationId;
    if (organizationId) await authClient.organization.setActive({ organizationId });
    router.push("/");
    router.refresh();
  }

  return (
    <div className="space-y-3">
      {error && (
        <p role="alert" className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-break">
          {error}
        </p>
      )}
      <button type="button" onClick={accept} disabled={pending} className={primary}>
        {pending ? "Joining…" : `Join ${organizationName}`}
      </button>
    </div>
  );
}
