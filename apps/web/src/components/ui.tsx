import Link from "next/link";
import type { ReactNode } from "react";

export type Severity = "safe" | "warning" | "breaking";
type Tone = "muted" | "brass" | "info" | Severity;

const TONE: Record<Tone, string> = {
  muted: "border-line bg-panel-2 text-fg-2",
  brass: "border-brass/40 bg-brass/10 text-brass",
  info: "border-info/40 bg-info/10 text-info",
  safe: "border-safe/40 bg-safe/10 text-safe",
  warning: "border-warn/40 bg-warn/10 text-warn",
  breaking: "border-break/40 bg-break/10 text-break",
};

export function Badge({ children, tone = "muted", className = "" }: { children: ReactNode; tone?: Tone; className?: string }) {
  return <span className={`inline-flex items-center whitespace-nowrap rounded border px-1.5 py-0.5 text-xs ${TONE[tone]} ${className}`}>{children}</span>;
}

export function SeverityBadge({ severity }: { severity: Severity }) {
  return (
    <Badge tone={severity} className="font-medium">
      {severity}
    </Badge>
  );
}

export function Panel({
  title,
  action,
  children,
  className = "",
  flush = false,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  /** No inner padding (tables that run edge to edge). */
  flush?: boolean;
}) {
  return (
    <section className={`rounded-lg border border-line bg-panel ${className}`}>
      {(title || action) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <h2 className="text-sm font-medium">{title}</h2>
          {action}
        </div>
      )}
      <div className={flush ? "" : "p-4"}>{children}</div>
    </section>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
  crumbs,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  /** `Group / Page` for top-level pages (lib/nav navCrumbs); a crumb without href is plain text. */
  crumbs?: { href?: string; label: string }[];
}) {
  return (
    <div className="space-y-2">
      {crumbs && (
        <nav aria-label="Breadcrumb" className="flex flex-wrap gap-1.5 text-xs text-muted">
          {crumbs.map((c, i) => (
            <span key={`${c.href ?? ""}${c.label}`} className="flex gap-1.5">
              {i > 0 && <span aria-hidden="true">/</span>}
              {c.href ? (
                <Link href={c.href} className="hover:text-fg">
                  {c.label}
                </Link>
              ) : (
                <span aria-current={i === crumbs.length - 1 ? "page" : undefined}>{c.label}</span>
              )}
            </span>
          ))}
        </nav>
      )}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">{title}</h1>
          {subtitle && <p className="mt-1 max-w-2xl text-muted">{subtitle}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
    </div>
  );
}

/** Tabs as links (?tab=...), so server components need no client state. */
export function Tabs({ tabs, active, hrefFor }: { tabs: { id: string; label: ReactNode; disabled?: boolean }[]; active: string; hrefFor: (id: string) => string }) {
  return (
    <div role="tablist" className="flex flex-wrap gap-1 border-b border-line">
      {tabs.map((t) =>
        t.disabled ? (
          <span key={t.id} className="px-3 py-2 text-muted/70">
            {t.label}
          </span>
        ) : (
          <Link
            key={t.id}
            role="tab"
            aria-selected={t.id === active}
            href={hrefFor(t.id)}
            className={`-mb-px border-b-2 px-3 py-2 ${t.id === active ? "border-accent text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {t.label}
          </Link>
        ),
      )}
    </div>
  );
}

const BUTTON = {
  primary: "bg-accent text-on-accent hover:bg-accent/90",
  secondary: "border border-line-strong bg-panel text-fg hover:bg-hover",
  danger: "border border-break/50 bg-break/10 text-break hover:bg-break/20",
};

export function Button({
  children,
  variant = "secondary",
  href,
  disabled,
  type = "button",
}: {
  children: ReactNode;
  variant?: keyof typeof BUTTON;
  href?: string;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  const cls = `inline-flex min-h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3.5 font-medium ${BUTTON[variant]} ${disabled ? "pointer-events-none opacity-50" : ""}`;
  if (href) {
    return (
      <Link href={href} className={cls} aria-disabled={disabled}>
        {children}
      </Link>
    );
  }
  return (
    <button type={type} className={cls} disabled={disabled}>
      {children}
    </button>
  );
}

export function Field({ label, hint, htmlFor, children }: { label: ReactNode; hint?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block font-medium">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-muted">{hint}</p>}
    </div>
  );
}

export const inputClass =
  "w-full rounded-md border border-line bg-ink px-3 py-2 text-fg placeholder:text-muted/80 focus:border-brass focus:outline-none focus:ring-2 focus:ring-brass/20";

/** `stickyFirst`: the first column stays put while a narrow card scrolls the table sideways. */
export function Table({ head, children, minWidth = 640, stickyFirst = false }: { head: ReactNode[]; children: ReactNode; minWidth?: number; stickyFirst?: boolean }) {
  const sticky = stickyFirst ? "first:sticky first:left-0 first:z-[1] first:bg-panel" : "";
  return (
    // relative: sr-only cells (absolute) stay inside the scroller instead of widening the page on phones.
    <div className="relative overflow-x-auto">
      <table className="w-full border-collapse text-left" style={{ minWidth }}>
        <thead className="text-muted">
          <tr className="border-b border-line">
            {head.map((h, i) => (
              <th key={i} className={`px-3 py-2 font-medium first:pl-4 last:pr-4 ${sticky}`}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody
          className={`[&>tr:not(:last-child)]:border-b [&>tr]:border-line/70 [&_td]:px-3 [&_td]:py-2.5 [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 ${stickyFirst ? "[&_td:first-child]:sticky [&_td:first-child]:left-0 [&_td:first-child]:z-[1] [&_td:first-child]:bg-panel" : ""}`}
        >
          {children}
        </tbody>
      </table>
    </div>
  );
}

export function Initials({ name, size = "md" }: { name: string; size?: "sm" | "md" }) {
  const letters = name
    .split(/[\s@.]+/)
    .filter(Boolean)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-full bg-brass/15 font-semibold text-brass ${size === "sm" ? "size-6 text-[10px]" : "size-7 text-xs"}`}
    >
      {letters}
    </span>
  );
}

/** A labelled stat tile, optionally a link. */
export function Stat({ label, value, href, tone }: { label: ReactNode; value: ReactNode; href?: string; tone?: "breaking" | "warning" }) {
  const toneCls = tone === "breaking" ? "border-break/40 bg-break/5" : tone === "warning" ? "border-warn/40 bg-warn/5" : "border-line bg-panel";
  const valueCls = tone === "breaking" ? "text-break" : tone === "warning" ? "text-warn" : "";
  const body = (
    <>
      <div className={`text-3xl font-semibold tabular-nums ${valueCls}`}>{value}</div>
      <div className="mt-1 text-muted">{label}</div>
    </>
  );
  return href ? (
    <Link href={href} className={`block rounded-lg border p-5 hover:border-brass/60 ${toneCls}`}>
      {body}
    </Link>
  ) : (
    <div className={`rounded-lg border p-5 ${toneCls}`}>{body}</div>
  );
}

/** Shown on screens whose data the API can't serve yet (fixtures only). */
export function PreviewNotice({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-md border border-info/40 bg-info/5 px-4 py-2.5 text-sm text-fg-2">
      <span className="font-medium text-info">Preview</span> · {children}
    </div>
  );
}

export function ErrorNotice({ children }: { children: ReactNode }) {
  return <div className="rounded-md border border-break/40 bg-break/5 px-4 py-3 text-sm">{children}</div>;
}

export const fmtDate = (iso: string) => new Date(iso).toISOString().slice(0, 10);
