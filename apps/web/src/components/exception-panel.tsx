"use client";

/**
 * An accepted finding as a slide-in panel (`?panel=exception:<id>`): what it covers, why, who accepted and
 * approved it, its history (accepted, approved, renewed, revoked, expired), and Renew / Revoke / Approve,
 * each an in-page dialog.
 */
import type { ExceptionDetail, ExceptionEvent, ExceptionPolicy } from "@charthouse/contracts";
import { DEFAULT_EXCEPTION_POLICY, relativeDays } from "@charthouse/core/exceptions";
import { releasePanel } from "@charthouse/core/panel-stack";
import { useEffect, useState, type ReactNode } from "react";

import { approveException, loadExceptionPanel, type ExceptionPanelData } from "@/lib/exception-actions";

import { RenewButton, RevokeButton } from "./exception-dialogs";
import { acceptedBy, ExceptionStatusBadge, reasonLabel } from "./exception-labels";
import { PanelLink, SlidePanel } from "./slide-panel";
import { fmtDate } from "./ui";

const H3 = ({ children }: { children: ReactNode }) => <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{children}</h3>;
const DAY = 86_400_000;

const EVENT: Record<ExceptionEvent["kind"], string> = {
  accepted: "accepted it",
  approved: "approved",
  renewal_requested: "asked to renew it",
  renewed: "renewed it",
  revoked: "revoked it",
  expired: "expired",
};

function historyLine(h: ExceptionEvent): string {
  const days = h.expiresAt ? Math.round((new Date(h.expiresAt).getTime() - new Date(h.at).getTime()) / DAY) : null;
  const who = h.kind === "expired" ? "It" : h.actor;
  const verb = EVENT[h.kind];
  const span = (h.kind === "accepted" || h.kind === "renewed" || h.kind === "renewal_requested") && days !== null && days > 0 ? ` for ${days} days` : "";
  return `${who} ${verb}${span}`;
}

function Body({ e, policy, onChanged }: { e: ExceptionDetail; policy: ExceptionPolicy; onChanged: () => void }) {
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const now = new Date();
  const expires = e.expiresAt ? new Date(e.expiresAt) : null;
  const days = expires ? Math.round((expires.getTime() - now.getTime()) / DAY) : null;
  const severity = (e.severity ?? "medium") as "critical" | "high" | "medium" | "low";
  const done = (m: string) => {
    setMessage(m);
    setError(null);
    onChanged();
  };
  const approve = async () => {
    setBusy(true);
    const r = await approveException(e.id);
    setBusy(false);
    if (r.ok) done(r.message ?? "Approved.");
    else setError(r.error);
  };
  const live = e.status !== "revoked" && e.status !== "closed";

  return (
    <div className="space-y-5">
      {e.status === "expires_soon" && expires && (
        <p className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2 text-sm">
          Expires {relativeDays(expires, now)}. After that it&apos;s failing again{e.severity === "high" || e.severity === "critical" ? ", and holds rollouts where a scan policy holds critical or high misconfigurations" : ""}.
        </p>
      )}
      {e.status === "expired" && <p className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-sm">Expired on {fmtDate(e.expiresAt!)}: the finding is failing again. Renew it if the reason still holds.</p>}
      {e.status === "pending_approval" && <p className="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-sm">Waiting for a second owner or admin: until then the finding still counts as failing.</p>}
      {e.status === "fixed" && <p className="rounded-md border border-line bg-panel-2 px-3 py-2 text-sm">It no longer matches anything (the fix landed). It closes itself 7 days after it stopped matching.</p>}
      {e.pendingRenewal && e.status !== "pending_approval" && (
        <p className="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-sm">
          {e.pendingRenewal.requestedBy} asked to renew it until {fmtDate(e.pendingRenewal.expiresAt)}; waiting for a second owner or admin. The current acceptance applies until it expires.
        </p>
      )}

      <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-2 text-sm">
        <dt className="text-muted">Covers</dt>
        <dd className="min-w-0 break-words">
          {e.covers.release ? (
            <PanelLink entry={releasePanel(e.covers.release)} className="hover:text-brass">
              {e.covers.label}
            </PanelLink>
          ) : (
            e.covers.label
          )}
          {e.matches !== null && (
            <span className="text-muted">
              {" "}
              · {e.matches} object{e.matches === 1 ? "" : "s"} match today
            </span>
          )}
        </dd>
        <dt className="text-muted">Why</dt>
        <dd className="break-words">
          {reasonLabel(e.reasonKind)}: &ldquo;{e.reason}&rdquo;
        </dd>
        <dt className="text-muted">Accepted by</dt>
        <dd>
          {acceptedBy(e)}
          {e.secondApprover && !e.soloOwner && e.approvedBy && <span className="text-muted"> ({e.severity === "critical" ? "Critical" : "High"}{e.production ? " in prod" : ""})</span>}
        </dd>
        <dt className="text-muted">Since</dt>
        <dd>
          {fmtDate(e.createdAt)}
          {days !== null && e.status !== "expired" && <span className="text-muted"> · expires {fmtDate(e.expiresAt!)}</span>}
        </dd>
        {e.revokedAt && (
          <>
            <dt className="text-muted">Revoked</dt>
            <dd className="break-words">
              {fmtDate(e.revokedAt)} by {e.revokedBy}
              {e.revokeNote ? `: "${e.revokeNote}"` : ""}
            </dd>
          </>
        )}
      </dl>

      <section className="space-y-2">
        <H3>History</H3>
        <ol className="space-y-1.5 border-l border-line pl-3 text-sm">
          {e.history.map((h, i) => (
            <li key={i}>
              <span className="text-muted">{fmtDate(h.at)}</span> · {historyLine(h)}
              {h.note && <div className="text-xs break-words text-fg-2">&ldquo;{h.note}&rdquo;</div>}
            </li>
          ))}
        </ol>
      </section>

      {(message || error) && (
        <p role={error ? "alert" : "status"} className={`text-sm ${error ? "text-break" : "text-safe"}`}>
          {error ?? message}
        </p>
      )}

      {live && (
        <div className="space-y-2 border-t border-line pt-4">
          <div className="flex flex-wrap gap-2">
            {e.viewer.canApprove && (
              <button type="button" onClick={approve} disabled={busy} className="inline-flex min-h-10 items-center justify-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50">
                {busy ? "Approving…" : e.status === "pending_approval" ? "Approve" : "Approve renewal"}
              </button>
            )}
            {e.viewer.canChange && <RevokeButton id={e.id} title={e.title} onDone={done} />}
            {e.viewer.canChange && e.status !== "pending_approval" && !e.pendingRenewal && <RenewButton id={e.id} title={e.title} severity={severity} policy={policy} reasonKind={e.reasonKind === "not_affected" ? "does_not_apply" : e.reasonKind} reason={e.reason} onDone={done} />}
          </div>
          {e.viewer.approveProblem && <p className="text-xs text-muted">{e.viewer.approveProblem}.</p>}
          {!e.viewer.canChange && <p className="text-xs text-muted">Chart-wide acceptances are renewed and revoked by owners and admins.</p>}
          <p className="text-xs text-muted">Renewing asks for the reason again (prefilled) and, for High in prod, a second approver again. Revoking asks for a short note; both land in the audit log.</p>
        </div>
      )}
    </div>
  );
}

/** `policy`: the organization's, for the renew dialog's choices (the API enforces it either way). */
export function ExceptionPanel({ id, policy = DEFAULT_EXCEPTION_POLICY }: { id: string; policy?: ExceptionPolicy }) {
  const [d, setD] = useState<ExceptionPanelData | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    loadExceptionPanel(id).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [id, tick]);
  const e = d?.ok ? d.exception : null;
  return (
    <SlidePanel
      title={e ? e.title : "Accepted finding"}
      crumbs={
        <>
          Misconfigurations <span aria-hidden="true">/</span> Accepted
        </>
      }
      meta={
        e ? (
          <>
            <ExceptionStatusBadge status={e.status} />
            <span className="text-xs text-muted">
              {e.covers.label}
              {e.expiresAt && e.status !== "expired" && e.status !== "revoked" ? ` · expires ${relativeDays(new Date(e.expiresAt), new Date())}` : ""}
            </span>
          </>
        ) : undefined
      }
    >
      {!d ? <p className="text-sm text-muted">Loading…</p> : !d.ok ? <p className="text-sm text-break">{d.error}</p> : <Body e={d.exception} policy={policy} onChanged={() => setTick((t) => t + 1)} />}
    </SlidePanel>
  );
}
