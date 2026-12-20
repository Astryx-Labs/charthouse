/**
 * Accepted findings (exceptions): the status badge and the list both the Misconfigurations page ("Accepted"
 * filter) and Policies › Exceptions show. Misconfiguration rows open the acceptance's panel.
 */
import type { Exception } from "@charthouse/contracts";
import { exceptionPanel } from "@charthouse/core/panel-stack";
import Link from "next/link";

import { acceptedBy, ExceptionStatusBadge, expiresText, reasonLabel } from "./exception-labels";
import { SignatureExceptionActions } from "./signatures";
import { PanelLink } from "./slide-panel";
import { Badge, Table } from "./ui";

export { acceptedBy, ExceptionStatusBadge, expiresText, reasonLabel } from "./exception-labels";

const SEVERITY_TONE = { critical: "breaking", high: "warning", medium: "muted", low: "muted" } as const;

const firstLine = (s: string, max = 90) => {
  const line = s.split("\n")[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export function ExceptionsTable({ items, showKind, now, viewerName }: { items: Exception[]; showKind?: boolean; now: Date; viewerName?: string | null }) {
  const head = [showKind ? "Finding" : "Rule", ...(showKind ? ["Kind"] : []), "Covers", "Why", "Accepted by", "Expires", "Status"];
  return (
    <Table head={head} minWidth={showKind ? 980 : 900}>
      {items.map((e) => (
        <tr key={`${e.kind}:${e.id}`} className="align-top">
          <td>
            {e.kind === "misconfiguration" ? (
              <PanelLink entry={exceptionPanel(e.id)} className="font-medium hover:text-brass">
                {e.title}
              </PanelLink>
            ) : e.kind === "signature" ? (
              <Link href={`/images?panel=${encodeURIComponent(`image:${e.covers.digest ?? ""}`)}`} className="font-medium hover:text-brass">
                {e.title}
              </Link>
            ) : (
              <Link href={`/vulnerabilities?panel=${encodeURIComponent(`cve:${e.finding}`)}`} className="font-mono font-medium hover:text-brass">
                {e.finding}
              </Link>
            )}
            {e.kind === "misconfiguration" && <div className="font-mono text-[11px] text-muted">{e.finding}</div>}
            {e.severity && e.severity !== "unknown" && !showKind && (
              <div className="mt-0.5">
                <Badge tone={SEVERITY_TONE[e.severity]} className="capitalize">
                  {e.severity}
                </Badge>
              </div>
            )}
          </td>
          {showKind && <td className="text-sm">{e.kind === "cve" ? "CVE" : e.kind === "signature" ? "Signature" : "Misconfiguration"}</td>}
          <td className="max-w-64 text-sm break-words">{e.covers.label}</td>
          <td className="max-w-72 text-sm">
            <div>{reasonLabel(e.reasonKind)}</div>
            <div className="text-xs text-muted">&ldquo;{firstLine(e.reason)}&rdquo;</div>
          </td>
          <td className="text-sm">{acceptedBy(e, viewerName)}</td>
          <td className="whitespace-nowrap text-sm">{expiresText(e, now)}</td>
          <td>
            <ExceptionStatusBadge status={e.status} />
            {e.pendingRenewal && e.status !== "pending_approval" && <div className="mt-1 text-xs text-info">renewal pending approval</div>}
            {e.kind === "signature" && <SignatureExceptionActions id={e.id} status={e.status} label={e.covers.label} />}
          </td>
        </tr>
      ))}
    </Table>
  );
}
