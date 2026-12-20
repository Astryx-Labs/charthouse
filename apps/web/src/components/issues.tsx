import type { Issue, IssueKind, IssueSeverity } from "@charthouse/contracts";
import { formatDuration, plural } from "@charthouse/core/format";
import { issuePanel } from "@charthouse/core/panel-stack";
import Link from "next/link";
import type { ReactNode } from "react";

import { CveFixActions } from "./cve-actions";
import { DRIVER_LABEL, DriverBadge } from "./fleet";
import { PanelLink } from "./slide-panel";
import { LocalDateTime, RelativeTime } from "./time";
import { Tooltip } from "./tooltip";
import { Initials } from "./ui";

export const SEVERITIES: IssueSeverity[] = ["critical", "high", "medium", "low"];

const SEVERITY_CLS: Record<IssueSeverity, string> = {
  critical: "border-break/50 bg-break/10 text-break",
  high: "border-warn/50 bg-warn/10 text-warn",
  medium: "border-info/40 bg-info/10 text-info",
  low: "border-line bg-panel-2 text-fg-2",
};

export const KIND_LABEL: Record<IssueKind, string> = {
  crd_drift: "CRD drift",
  rollout_failed: "Rollout · failed wave",
  rollout_paused: "Rollout · paused",
  agent_silent: "Agent silent",
  policy_violation: "Version policy",
  command_failed: "Signed command",
  automation_failed: "Automation",
  rendered_check: "Rendered check",
  vulnerability: "Vulnerability",
  exception_expiring: "Acceptance expiring",
  agent_version_skew: "Agent version",
  release_drift: "Release drift",
  unsigned_image: "Unsigned image",
};

export const STATUS_LABEL: Record<Issue["status"], string> = { open: "Open", acknowledged: "Acknowledged", snoozed: "Snoozed" };

export function IssueSeverityBadge({ severity }: { severity: IssueSeverity }) {
  return <span className={`inline-flex min-w-16 items-center justify-center rounded border px-2 py-0.5 text-xs font-semibold capitalize ${SEVERITY_CLS[severity]}`}>{severity}</span>;
}

/**
 * The severity an issue row shows: for vulnerabilities, the scanner's own severity for the CVE (what the
 * Vulnerabilities page and the scanner say), not the inbox priority it's ranked by.
 */
export function IssueRowSeverity({ issue }: { issue: Issue }) {
  const s = issue.scanner?.severity;
  if (!s) return <IssueSeverityBadge severity={issue.severity} />;
  if (s === "unknown") return <span className={`inline-flex min-w-16 items-center justify-center rounded border px-2 py-0.5 text-xs font-semibold ${SEVERITY_CLS.low}`}>Unknown</span>;
  return <IssueSeverityBadge severity={s} />;
}

/** "priority high · raised by KEV": why a vulnerability ranks above its scanner severity (core priorityRaisedBy). */
export function RaisedTag({ issue }: { issue: Issue }) {
  const raised = issue.scanner?.raisedBy ?? [];
  if (!raised.length) return null;
  return (
    <span className="inline-flex items-center gap-1 rounded border border-warn/40 bg-warn/5 px-1.5 py-px align-middle text-[11px] font-normal text-warn">
      priority {issue.severity} · raised by {raised.join(", ")}
    </span>
  );
}

/** "<1 min", "12 min", "3 h", "2 d" since `iso` (core/format formatDuration). */
export function age(iso: string, now = Date.now()): string {
  return formatDuration(now - new Date(iso).getTime());
}

function affects(i: Issue): string {
  if (!i.clusters.length) return i.resource.label;
  return `${plural(i.clusters.length, "cluster")}${i.environments.length ? ` · ${i.environments.join(", ")}` : ""}`;
}

/** A filter chip: a link that keeps the other filters. */
export function Chip({ href, on, children }: { href: string; on?: boolean; children: ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={on ? "true" : undefined}
      className={`inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-xs ${on ? "border-brand bg-brand/10 text-fg" : "border-line-strong bg-panel text-fg-2 hover:bg-hover"}`}
    >
      {children}
    </Link>
  );
}

/** The ranked list. Each row opens the issue's slide-in panel (`?panel=issue:<key>`), no page load. */
export function IssueList({ issues, selected = null }: { issues: Issue[]; selected?: string | null }) {
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-panel">
      <div aria-hidden="true" className="hidden grid-cols-[80px_1fr_170px_110px_84px] gap-3.5 border-b border-line px-4 py-2 text-sm font-medium text-muted md:grid">
        <span>Severity</span>
        <span>Issue</span>
        <span>Affects</span>
        <span>Owner</span>
        <span>Age</span>
      </div>
      <ul aria-label="Issues, worst first" className="divide-y divide-line">
        {issues.map((i) => {
          const on = i.key === selected;
          return (
            <li key={i.key}>
              <PanelLink
                entry={issuePanel(i.key)}
                className={`grid gap-x-3.5 gap-y-1.5 px-4 py-3 md:grid-cols-[80px_1fr_170px_110px_84px] md:items-center ${on ? "bg-brand/5 shadow-[inset_2px_0_0_var(--color-brand)]" : "hover:bg-hover"}`}
              >
                <span>
                  {i.scanner && <span className="sr-only">Scanner severity </span>}
                  <IssueRowSeverity issue={i} />
                </span>
                <span className="min-w-0">
                  <span className="block font-medium">
                    {i.title}
                    {i.status !== "open" && <span className="ml-2 align-middle text-xs font-normal text-muted">({STATUS_LABEL[i.status].toLowerCase()})</span>}
                    {i.scanner && i.scanner.raisedBy.length > 0 && (
                      <>
                        {" "}
                        <RaisedTag issue={i} />
                      </>
                    )}
                  </span>
                  <span className="block truncate text-sm text-muted">{i.summary}</span>
                </span>
                <span className="text-sm text-muted">{affects(i)}</span>
                <span className="text-sm">
                  {i.assignee ? (
                    <Tooltip label={`Assigned to ${i.assignee.name}`} side="top">
                      <span className="inline-flex items-center gap-1.5">
                        <Initials name={i.assignee.name} size="sm" />
                        <span className="truncate md:sr-only">{i.assignee.name}</span>
                      </span>
                    </Tooltip>
                  ) : (
                    <span className="text-muted">Unassigned</span>
                  )}
                </span>
                <span className="text-sm text-muted">
                  <span className="sr-only">First seen </span>
                  <RelativeTime iso={i.firstSeenAt} />
                </span>
              </PanelLink>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-muted">{label}</dt>
      <dd className="min-w-0 text-right">{children}</dd>
    </div>
  );
}

/**
 * The selected issue: what, where, what to do. Triage controls are passed in (a client form). `inPanel`: the
 * body of a slide-in panel, which has the title as its own heading.
 */
export function IssueDetail({ issue, triage, inPanel = false, canManage = false }: { issue: Issue; triage: ReactNode; inPanel?: boolean; canManage?: boolean }) {
  const Wrap = inPanel ? "div" : "aside";
  return (
    <Wrap aria-labelledby={inPanel ? undefined : "issue-title"} className={inPanel ? "flex flex-col gap-4" : "flex flex-col gap-4 rounded-lg border border-line bg-panel-2 p-5"}>
      <div className="flex flex-wrap items-center gap-2">
        {issue.scanner && <span className="sr-only">Scanner severity </span>}
        <IssueRowSeverity issue={issue} />
        <span className="text-xs text-muted">{KIND_LABEL[issue.kind]}</span>
        {issue.status !== "open" && (
          <span className="text-xs text-muted">
            · {STATUS_LABEL[issue.status]}
            {issue.snoozedUntil && (
              <>
                {" until "}
                <LocalDateTime iso={issue.snoozedUntil} />
              </>
            )}
          </span>
        )}
        <RaisedTag issue={issue} />
      </div>
      {!inPanel && (
        <h2 id="issue-title" className="text-lg font-semibold leading-snug">
          {issue.title}
        </h2>
      )}
      <p className="text-sm leading-relaxed text-fg-2">{issue.summary}</p>

      <dl className="grid gap-2 rounded-lg border border-line p-3 text-sm">
        <Fact label="Resource">
          <Link href={issue.resource.href} className="font-mono text-xs text-info hover:underline">
            {issue.resource.label}
          </Link>
        </Fact>
        {issue.clusters.length > 0 && (
          <Fact label={issue.clusters.length === 1 ? "Cluster" : "Clusters"}>
            <span className="flex flex-wrap justify-end gap-x-2">
              {issue.clusters.slice(0, 8).map((c) => (
                <Link key={c.id} href={`/fleet/${c.id}`} className="font-mono text-xs text-info hover:underline">
                  {c.name}
                </Link>
              ))}
              {issue.clusters.length > 8 && <span className="text-xs text-muted">+{issue.clusters.length - 8} more</span>}
            </span>
          </Fact>
        )}
        {issue.environments.length > 0 && <Fact label="Environment">{issue.environments.join(", ")}</Fact>}
        {issue.drivers.length > 0 && (
          <Fact label="Driver">
            <span className="flex flex-wrap justify-end gap-1" aria-label={issue.drivers.map((d) => DRIVER_LABEL[d]).join(", ")}>
              {issue.drivers.map((d) => (
                <DriverBadge key={d} driver={d} />
              ))}
            </span>
          </Fact>
        )}
        <Fact label="First seen"><RelativeTime iso={issue.firstSeenAt} /></Fact>
        <Fact label="Owner">{issue.assignee?.name ?? <span className="text-muted">Unassigned</span>}</Fact>
      </dl>

      <section aria-labelledby="issue-steps">
        <h3 id="issue-steps" className="mb-2 text-[11px] uppercase tracking-wide text-muted">
          Suggested next steps
        </h3>
        <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-relaxed">
          {issue.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        {issue.vulnerability && (
          <div className="mt-3 space-y-2 rounded-lg border border-line p-3">
            <h4 className="text-[11px] uppercase tracking-wide text-muted">Fix it</h4>
            <CveFixActions row={issue.vulnerability} clusterId={issue.clusters.length === 1 ? issue.clusters[0]!.id : null} canManage={canManage} />
          </div>
        )}
        {issue.irreversible && (
          <p className="mt-3 rounded-md border border-warn/40 bg-warn/5 px-3 py-2 text-sm">
            <span className="font-medium text-warn">Can&apos;t be undone:</span> {issue.irreversible}
          </p>
        )}
        <div className="mt-3">
          <Link href={issue.resource.href} className="inline-flex min-h-10 w-full items-center justify-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90">
            Open {issue.resource.label}
          </Link>
        </div>
      </section>

      {triage}

      {issue.note && (
        <p className="text-sm">
          <span className="text-muted">Note:</span> {issue.note}
        </p>
      )}
      <p className="text-xs leading-relaxed text-muted">
        {issue.resolves}
        {issue.updatedBy && issue.updatedAt ? ` Last triaged by ${issue.updatedBy}, ${age(issue.updatedAt)} ago.` : ""}
      </p>
    </Wrap>
  );
}

/** Nothing wrong (or nothing matching the filters). */
export function IssuesEmpty({ filtered, clearHref }: { filtered: boolean; clearHref: string }) {
  return (
    <div className="rounded-lg border border-line bg-panel px-6 py-12 text-center">
      {filtered ? (
        <>
          <p className="font-medium">No issues match these filters.</p>
          <p className="mt-1 text-muted">
            <Link href={clearHref} className="text-info hover:underline">
              Clear the filters
            </Link>{" "}
            to see everything that needs attention.
          </p>
        </>
      ) : (
        <>
          <p className="font-medium">Nothing needs attention.</p>
          <p className="mt-1 text-muted">No CRD drift, failed or paused rollouts, silent agents, policy violations, failed commands or automation failures right now.</p>
        </>
      )}
    </div>
  );
}
