"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { safeNextPath } from "@charthouse/core/redirect";

import { Field, inputClass } from "@/components/ui";
import { authClient, signInWithSso as startSso } from "@/lib/auth-client";

/** Better Auth sends SSO failures back here as ?error=<code>. */
const SSO_ERRORS: Record<string, string> = {
  signup_disabled: "There's no Charthouse account for that SSO identity yet. Access is by invitation: accept your invitation first, then sign in with SSO.",
};

export function SignInForm({ sso, next, ssoError }: { sso: boolean; next?: string; ssoError?: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(ssoError ? (SSO_ERRORS[ssoError] ?? "SSO sign-in failed.") : null);
  const [pending, setPending] = useState(false);
  // Only a path on this site, so ?next= can't send someone off to another site.
  const target = safeNextPath(next);
  // With nowhere particular to go, /setup/continue sends owners and admins to the setup wizard while it's unfinished.
  const landing = target === "/" ? "/setup/continue" : target;

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setPending(true);
    setError(null);
    const { error } = await authClient.signIn.email({
      email: String(form.get("email") ?? ""),
      password: String(form.get("password") ?? ""),
      rememberMe: form.get("remember") === "on",
    });
    setPending(false);
    if (error) {
      setError(error.status === 401 || error.code === "INVALID_EMAIL_OR_PASSWORD" ? "That email and password don't match." : (error.message ?? "Sign-in failed."));
      return;
    }
    router.push(landing);
    router.refresh();
  }

  async function signInWithSso() {
    setPending(true);
    const { error } = await startSso(landing);
    if (error) {
      setPending(false);
      setError(error.message ?? "SSO sign-in failed.");
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-line bg-panel p-6">
      {sso && (
        <>
          <button
            type="button"
            onClick={signInWithSso}
            disabled={pending}
            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md bg-accent font-semibold text-on-accent hover:bg-accent/90 disabled:opacity-60"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <rect x="3" y="7" width="10" height="7" rx="1.5" />
              <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
            </svg>
            Continue with SSO
          </button>
          <div className="flex items-center gap-3 text-xs text-muted">
            <span className="h-px flex-1 bg-line" />
            or with email
            <span className="h-px flex-1 bg-line" />
          </div>
        </>
      )}
      <form onSubmit={onSubmit} className="space-y-3">
        <Field label="Email" htmlFor="email">
          <input id="email" name="email" type="email" required autoComplete="email" placeholder="name@example.com" className={inputClass} />
        </Field>
        <Field label="Password" htmlFor="password">
          <input id="password" name="password" type="password" required autoComplete="current-password" className={inputClass} />
        </Field>
        <label className="flex items-center gap-2 text-fg-2">
          <input type="checkbox" name="remember" defaultChecked className="size-4 accent-[var(--color-accent)]" /> Keep me signed in for 7 days
        </label>
        {error && (
          <p role="alert" className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-break">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={pending}
          className={`inline-flex min-h-11 w-full items-center justify-center rounded-md font-medium disabled:opacity-60 ${sso ? "border border-line-strong hover:bg-hover" : "bg-accent text-on-accent hover:bg-accent/90"}`}
        >
          {pending ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}
