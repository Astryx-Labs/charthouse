/** Small building blocks shared by the slide-in detail panels (chart, CRD, rollout). */
import type { HealthState } from "@charthouse/contracts";
import Link from "next/link";
import type { ReactNode } from "react";

export const HEALTH_TONE: Record<HealthState, "safe" | "info" | "breaking" | "muted"> = { healthy: "safe", progressing: "info", degraded: "breaking", unknown: "muted" };

export function Kv({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2 rounded-lg border border-line p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-line-strong px-4 py-6 text-center text-sm text-muted">{children}</p>;
}

export function PanelLoading() {
  return (
    <p role="status" className="text-sm text-muted">
      Loading…
    </p>
  );
}

/** Links into the full page's tabs, for deep work. */
export function DeepLinks({ links }: { links: { href: string; label: string }[] }) {
  return (
    <nav aria-label="Open on the full page" className="flex flex-wrap gap-1.5">
      {links.map((l) => (
        <Link key={l.href} href={l.href} className="inline-flex min-h-8 items-center rounded-md border border-line-strong bg-panel px-2.5 text-xs text-fg-2 hover:bg-hover hover:text-fg">
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
