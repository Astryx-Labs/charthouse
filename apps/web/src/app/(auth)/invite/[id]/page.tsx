import type { Metadata } from "next";
import Link from "next/link";

import { Logo } from "@/components/brand";
import { getSession } from "@/lib/session";

import { AcceptAsNewUser, AcceptAsSignedIn } from "./accept-invite";

export const metadata: Metadata = { title: "Invitation" };
export const dynamic = "force-dynamic";

type Invitation = {
  id: string;
  organizationName: string;
  email: string;
  role: string;
  status: "pending" | "accepted" | "rejected" | "canceled" | "expired";
  accountExists: boolean;
};

async function loadInvitation(id: string): Promise<Invitation | null> {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) return null;
  try {
    const res = await fetch(`${process.env.API_URL ?? "http://localhost:3001"}/api/auth/invitations/${encodeURIComponent(id)}`, { cache: "no-store" });
    return res.ok ? ((await res.json()) as Invitation) : null;
  } catch {
    return null;
  }
}

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm space-y-6">
        <div className="text-center">
          <Logo width={220} />
          <h1 className="mt-3 text-lg font-medium">{title}</h1>
        </div>
        <div className="space-y-4 rounded-xl border border-line bg-panel p-6">{children}</div>
      </div>
    </div>
  );
}

export default async function InvitePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [inv, viewer] = await Promise.all([loadInvitation(id), getSession()]);

  if (!inv) {
    return (
      <Shell title="Invitation not found">
        <p className="text-muted">This link isn&apos;t valid. Ask whoever invited you for a new one.</p>
      </Shell>
    );
  }
  if (inv.status !== "pending") {
    return (
      <Shell title={`Invitation ${inv.status}`}>
        <p className="text-muted">
          {inv.status === "accepted" ? "This invitation has been used. " : "This invitation can't be used anymore. "}
          {inv.status === "accepted" ? (
            <Link href="/sign-in" className="text-brass hover:underline">
              Sign in
            </Link>
          ) : (
            "Ask for a new one."
          )}
        </p>
      </Shell>
    );
  }

  const intro = (
    <p className="text-fg-2">
      You&apos;re invited to <span className="font-semibold">{inv.organizationName}</span> as <span className="font-medium">{inv.role}</span>.
    </p>
  );

  if (viewer) {
    if (viewer.user.email.toLowerCase() !== inv.email.toLowerCase()) {
      return (
        <Shell title={`Join ${inv.organizationName}`}>
          {intro}
          <p className="text-muted">
            This invitation is for {inv.email}, but you&apos;re signed in as {viewer.user.email}. Sign out and open the link again, or ask for an invitation to your
            address.
          </p>
        </Shell>
      );
    }
    return (
      <Shell title={`Join ${inv.organizationName}`}>
        {intro}
        <AcceptAsSignedIn invitationId={inv.id} organizationName={inv.organizationName} />
      </Shell>
    );
  }

  if (inv.accountExists) {
    return (
      <Shell title={`Join ${inv.organizationName}`}>
        {intro}
        <p className="text-muted">You already have an account for {inv.email}.</p>
        <Link
          href={`/sign-in?next=${encodeURIComponent(`/invite/${inv.id}`)}`}
          className="inline-flex min-h-11 w-full items-center justify-center rounded-md bg-accent font-semibold text-on-accent hover:bg-accent/90"
        >
          Sign in to accept
        </Link>
      </Shell>
    );
  }

  return (
    <Shell title={`Join ${inv.organizationName}`}>
      {intro}
      <AcceptAsNewUser invitationId={inv.id} email={inv.email} />
    </Shell>
  );
}
