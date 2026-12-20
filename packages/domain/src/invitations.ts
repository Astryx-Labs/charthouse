/**
 * Invitation emails and the per-organization invitation rate limit.
 *
 * Better Auth's organization plugin creates invitations (apps/api/src/auth.ts);
 * these are the hooks it calls. With SMTP configured the invite link is
 * emailed; without it (or if sending fails) nothing breaks: the pending list
 * in Settings > Members keeps the copy-the-link fallback. The email carries the
 * single-use link and who invited whom, nothing else.
 */
import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, count, eq, gte } from "drizzle-orm";

import { invitationMessage, slidingWindow, type Mailer } from "./mail";
import type { OrgId } from "./scope";

const { invitation } = schema;

/** New invitations per organization per hour. */
export const INVITES_PER_HOUR = 20;
/** Invitation emails (new and resent) per organization per hour, per replica. */
export const INVITE_EMAILS_PER_HOUR = 30;
const HOUR = 3_600_000;

/** Whether the organization may create another invitation now (fewer than INVITES_PER_HOUR in the last hour). */
export async function invitationAllowed(db: Db, orgId: OrgId, now = new Date()): Promise<boolean> {
  const [row] = await db
    .select({ n: count() })
    .from(invitation)
    .where(and(eq(invitation.organizationId, orgId), gte(invitation.createdAt, new Date(now.getTime() - HOUR))));
  return Number(row?.n ?? 0) < INVITES_PER_HOUR;
}

/** The web app's accept page for an invitation. */
export const inviteUrl = (publicUrl: string, id: string): string => new URL(`/invite/${encodeURIComponent(id)}`, publicUrl.endsWith("/") ? publicUrl : `${publicUrl}/`).toString();

export type InviteMailDeps = { mailer: Mailer | null; publicUrl: string; limiter?: ReturnType<typeof slidingWindow> };

export type InviteEmailOutcome = { emailed: true } | { emailed: false; reason: "not_configured" | "rate_limited" | "failed"; message: string };

export const inviteEmailLimiter = () => slidingWindow(INVITE_EMAILS_PER_HOUR, HOUR);

/**
 * Email an invitation's link if SMTP is configured. Never throws: an invitation
 * must not fail because mail did, and the link can always be copied instead.
 */
export async function sendInvitationEmail(
  deps: InviteMailDeps,
  i: { id: string; email: string; role: string; organizationId: string; organizationName: string; inviterName: string; expiresAt: Date },
): Promise<InviteEmailOutcome> {
  if (!deps.mailer) return { emailed: false, reason: "not_configured", message: "SMTP isn't configured: copy the invite link instead" };
  if (deps.limiter && !deps.limiter.take(i.organizationId)) return { emailed: false, reason: "rate_limited", message: "Too many invitation emails this hour: copy the invite link instead" };
  try {
    await deps.mailer.send(invitationMessage({ email: i.email, organization: i.organizationName, inviter: i.inviterName, role: i.role, url: inviteUrl(deps.publicUrl, i.id), expiresAt: i.expiresAt }));
    return { emailed: true };
  } catch (err) {
    return { emailed: false, reason: "failed", message: (err as Error).message.slice(0, 300) };
  }
}
