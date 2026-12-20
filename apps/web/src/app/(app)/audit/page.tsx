import type { AuditActorKind, AuditEvent } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";

import { FilterBar } from "@/components/filter-bar";
import { LocalClock, LocalDayGroups } from "@/components/local-day-groups";
import { LocalDateTime } from "@/components/time";
import { ViewsMenu } from "@/components/views-menu";
import { Badge, ErrorNotice, PageHeader } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { loadViews } from "@/lib/list-views";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { auditHref, auditParams, parseAuditQuery } from "./query";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Audit log" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const PAGE = 50;
const KIND_TONE: Record<AuditActorKind, "info" | "muted" | "brass"> = { person: "info", automation: "muted", agent: "muted", token: "brass" };

export default async function AuditPage({ searchParams }: Props) {
  const sp = await searchParams;
  const [viewer, views] = await Promise.all([getViewer(), loadViews("audit", sp)]);
  const query = parseAuditQuery(sp);
  let data: Awaited<ReturnType<ReturnType<typeof api>["audit"]["list"]>> | null = null;
  let error: string | null = null;
  try {
    data = await api().audit.list({ filter: query.filter, cursor: query.cursor, limit: PAGE });
  } catch (err) {
    error = errorMessage(err);
  }

  const exportHref = (format: "csv" | "json") => `/audit/export?${auditParams({ ...query, cursor: undefined }, { format })}`;
  const shown = data?.events.length ?? 0;

  return (
    <div className="space-y-5">
      <PageHeader
        crumbs={navCrumbs("/audit")}
        title="Audit log"
        subtitle="Every change by people, automation, agents and API tokens. Append-only: events can't be edited or deleted. Times in your time zone."
        actions={
          <>
            <ViewsMenu page="audit" views={views} canShare={viewer.canManage} />
            <a href={exportHref("csv")} className="inline-flex min-h-10 items-center rounded-md border border-line-strong bg-panel px-3.5 font-medium hover:bg-hover" download>
              Export CSV
            </a>
            <a href={exportHref("json")} className="inline-flex min-h-10 items-center rounded-md border border-line-strong bg-panel px-3.5 font-medium hover:bg-hover" download>
              Export JSON
            </a>
          </>
        }
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      {data && <FilterBar page="audit" facets={data.counts} matching={shown} sort={false} hasDefaultView={views.some((v) => v.isDefault)} trailing={data.nextCursor ? <span className="text-xs text-muted">newest first · more on the next page</span> : undefined} />}

      {data && (
        <div className="overflow-hidden rounded-lg border border-line bg-panel">
          <div className="hidden grid-cols-[110px_220px_1fr_180px] gap-4 border-b border-line bg-panel-2 px-4 py-2 text-sm font-medium text-muted md:grid">
            <span>When</span>
            <span>Actor</span>
            <span>What happened</span>
            <span>Where</span>
          </div>
          {/* Day headings in the viewer's own time zone (grouped in the browser). */}
          <LocalDayGroups
            items={(data?.events ?? []).map((e) => ({ id: e.id, at: e.occurredAt, node: <EventRow e={e} /> }))}
            empty={<p className="px-4 py-10 text-center text-muted">{query.cursor ? "No older events." : "No events match these filters."}</p>}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
        <span>Rows can&apos;t be edited or deleted. Each event has an ID you can quote in tickets.</span>
        <span className="ml-auto flex gap-3">
          {query.cursor && (
            <Link href={auditHref({ ...query, cursor: undefined })} className="hover:text-fg">
              « Newest
            </Link>
          )}
          {data?.nextCursor && (
            <Link href={auditHref(query, { cursor: data.nextCursor })} className="hover:text-fg">
              Older ›
            </Link>
          )}
        </span>
      </div>
    </div>
  );
}

function EventRow({ e }: { e: AuditEvent }) {
  const diff = diffLines(e.before, e.after);
  const ctx = Object.entries(e.context).filter(([, v]) => v !== null && v !== undefined && v !== "");
  return (
    <details className="group">
      <summary className="grid cursor-pointer list-none grid-cols-1 gap-x-4 gap-y-1 px-4 py-2.5 hover:bg-hover/50 group-open:bg-info/5 md:grid-cols-[110px_220px_1fr_180px] [&::-webkit-details-marker]:hidden">
        <LocalClock iso={e.occurredAt} className="font-mono text-xs text-muted" />
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{e.actor.label}</span>
          <Badge tone={KIND_TONE[e.actor.kind]}>{e.actor.kind}</Badge>
        </span>
        <span className="min-w-0">
          <span className="mr-1.5 font-mono text-xs text-fg-2">{e.action}</span>
          {e.summary}
        </span>
        <span className="flex items-center justify-between gap-2 text-muted">
          <span className="truncate">{[e.environment, e.cluster?.name].filter(Boolean).join(" · ") || "—"}</span>
          <span aria-hidden="true" className="text-xs group-open:rotate-90">
            ▸
          </span>
        </span>
      </summary>
      <div className="grid gap-5 border-t border-line/70 bg-panel-2 px-4 py-3.5 md:grid-cols-[1fr_320px] md:pl-[146px]">
        <div className="min-w-0 space-y-2">
          <h3 className="text-xs tracking-wide text-muted uppercase">Change</h3>
          {diff.length ? (
            <div className="overflow-x-auto rounded-md border border-line font-mono text-xs">
              {diff.map((l, i) => (
                <div key={i} className={`px-2.5 py-0.5 whitespace-pre ${l.op === "-" ? "bg-break/10 text-break" : l.op === "+" ? "bg-safe/10 text-safe" : "text-fg-2"}`}>
                  {l.op} {l.path}: {l.value}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted">No before/after snapshot for this event.</p>
          )}
        </div>
        <div className="grid content-start gap-1.5 text-sm">
          <h3 className="text-xs tracking-wide text-muted uppercase">Context</h3>
          <dl className="grid gap-1.5">
          <Row k="Event">
            <span className="font-mono text-xs select-all">{e.id}</span>
          </Row>
          <Row k="At"><LocalDateTime iso={e.occurredAt} /></Row>
          <Row k="Resource">
            {e.resourceType}
            {e.resourceLabel ? ` · ${e.resourceLabel}` : ""}
          </Row>
          {e.source === "commands" && <Row k="Trail">direct-delivery command log</Row>}
          {ctx.map(([k, v]) => (
            <Row key={k} k={k}>
              <span className="break-all">{typeof v === "string" ? v : JSON.stringify(v)}</span>
            </Row>
          ))}
          </dl>
          <ResourceLink e={e} />
        </div>
      </div>
    </details>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-2">
      <dt className="w-20 shrink-0 text-muted">{k}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function ResourceLink({ e }: { e: AuditEvent }) {
  const href =
    e.resourceType === "rollout" && e.resourceId
      ? `/rollouts/${encodeURIComponent(e.resourceId)}`
      : e.cluster
        ? `/fleet/${e.cluster.id}`
        : e.resourceType === "chart" && e.resourceId
          ? `/charts/${e.resourceId}`
          : null;
  return (
    <div className="mt-1.5 flex gap-3">
      {href && (
        <Link href={href} className="text-info hover:underline">
          Open {e.resourceType === "rollout" ? "rollout" : e.cluster ? "cluster" : "chart"}
        </Link>
      )}
      {e.resourceId && (
        <Link href={`/audit?range=all&q=${encodeURIComponent(e.resourceId)}`} className="text-info hover:underline">
          Related events
        </Link>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
/** Flatten to dotted paths → JSON text. */
function flatten(v: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length) {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) flatten(x, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) {
    out.set(prefix, JSON.stringify(v));
  }
  return out;
}

/** before → after as - / + lines; unchanged keys shown once with a space. */
function diffLines(before: AuditEvent["before"], after: AuditEvent["after"]) {
  const b = flatten(before ?? {});
  const a = flatten(after ?? {});
  const lines: { op: "-" | "+" | " "; path: string; value: string }[] = [];
  for (const path of [...new Set([...b.keys(), ...a.keys()])]) {
    const x = b.get(path);
    const y = a.get(path);
    if (x === y) lines.push({ op: " ", path, value: x! });
    else {
      if (x !== undefined) lines.push({ op: "-", path, value: x });
      if (y !== undefined) lines.push({ op: "+", path, value: y });
    }
  }
  return lines;
}

