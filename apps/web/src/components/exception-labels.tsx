/** Accepted findings (exceptions): status badge and labels, client-safe (the panel and the tables share them). */
import type { Exception, ExceptionStatus } from "@charthouse/contracts";
import { REASON_LABEL, relativeDays, type ReasonKind } from "@charthouse/core/exceptions";

import { Badge, fmtDate } from "./ui";

const STATUS: Record<ExceptionStatus, { label: string; tone: "safe" | "warning" | "info" | "muted" | "breaking" }> = {
  active: { label: "Active", tone: "safe" },
  expires_soon: { label: "Expires soon", tone: "warning" },
  pending_approval: { label: "Pending approval", tone: "info" },
  fixed: { label: "Fixed: no longer matches", tone: "muted" },
  expired: { label: "Expired", tone: "breaking" },
  revoked: { label: "Revoked", tone: "muted" },
  closed: { label: "Closed", tone: "muted" },
};

export function ExceptionStatusBadge({ status }: { status: ExceptionStatus }) {
  const s = STATUS[status];
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export const reasonLabel = (k: Exception["reasonKind"]) => (k === "not_affected" ? "Not affected" : REASON_LABEL[k as ReasonKind]);

/** "you", "Ada", "Ada, approved by Bo", "Ada (solo owner)". */
export function acceptedBy(e: Pick<Exception, "requestedBy" | "approvedBy" | "soloOwner">, viewerName?: string | null): string {
  const who = (n: string) => (viewerName && n === viewerName ? "you" : n);
  if (e.soloOwner) return `${who(e.requestedBy)} (solo owner)`;
  return e.approvedBy && e.approvedBy !== e.requestedBy ? `${who(e.requestedBy)}, approved by ${who(e.approvedBy)}` : who(e.requestedBy);
}

export function expiresText(e: Pick<Exception, "expiresAt" | "status">, now: Date): string {
  if (!e.expiresAt) return "no expiry";
  if (e.status === "fixed" || e.status === "expired" || e.status === "revoked" || e.status === "closed") return fmtDate(e.expiresAt);
  return relativeDays(new Date(e.expiresAt), now);
}

