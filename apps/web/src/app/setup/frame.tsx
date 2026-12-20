import Link from "next/link";
import type { ReactNode } from "react";

import { BrandMark } from "@/components/brand";
import { ThemeSwitcher } from "@/components/theme-switcher";
import type { ThemeMode } from "@/lib/theme";

import { STEPS } from "./steps";

export type RailStep = { id: (typeof STEPS)[number]["id"]; state: "done" | "skipped" | "todo" | "not_needed"; note?: string };

const check = (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" aria-hidden="true">
    <path d="M5 12l5 5L20 7" />
  </svg>
);

/** The focused setup layout: header, the step rail (steps that don't apply say "not needed"), and the step. No app sidebar. */
export function SetupFrame({ theme, stepLabel, steps, active, linkable, footer, children }: { theme: ThemeMode; stepLabel: string; steps: RailStep[]; active: RailStep["id"]; linkable: boolean; footer?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-ink">
      <header className="flex items-center gap-3 border-b border-line bg-panel-2 px-4 py-3 sm:px-7">
        <BrandMark />
        <span className="text-muted">· Setup</span>
        <div className="flex-1" />
        <span className="hidden text-muted sm:inline">{stepLabel}</span>
        <ThemeSwitcher initial={theme} />
      </header>
      <div className="grid flex-1 grid-cols-[minmax(0,1fr)] md:grid-cols-[300px_minmax(0,1fr)]">
        <nav aria-label="Setup steps" className="flex flex-col gap-3.5 border-b border-line px-4 py-5 md:border-r md:border-b-0 md:py-6">
          <div className="px-2.5 text-[11px] font-medium tracking-wider text-muted uppercase">Setup</div>
          <ol className="grid gap-0.5">
            {steps.map((s, i) => {
              const meta = STEPS.find((m) => m.id === s.id)!;
              const on = s.id === active;
              const dot = (
                <span
                  className={`flex size-[22px] items-center justify-center rounded-full border text-[11px] font-semibold ${
                    on ? "border-accent bg-accent text-on-accent" : s.state === "done" ? "border-safe/40 bg-safe/10 text-safe" : s.state === "not_needed" ? "border-dashed border-line text-muted/70" : "border-line-strong text-muted"
                  }`}
                >
                  {s.state === "done" && !on ? check : i + 1}
                </span>
              );
              const body = (
                <>
                  {dot}
                  <span className="min-w-0">
                    <span className={`block font-medium ${s.state === "not_needed" && !on ? "text-muted" : ""}`}>{meta.title}</span>
                    <span className="block text-xs text-muted">{s.state === "not_needed" ? "not needed" : (s.note ?? (s.state === "skipped" ? "Skipped for now" : meta.subtitle))}</span>
                  </span>
                </>
              );
              const cls = `grid grid-cols-[26px_1fr] items-start gap-2.5 rounded-lg px-2.5 py-2 ${on ? "bg-hover" : linkable ? "hover:bg-hover" : ""}`;
              return (
                <li key={s.id}>
                  {linkable ? (
                    <Link href={`/setup?step=${s.id}`} aria-current={on ? "step" : undefined} className={cls}>
                      {body}
                    </Link>
                  ) : (
                    <div aria-current={on ? "step" : undefined} className={cls}>
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
          <div className="mt-auto rounded-lg border border-line bg-panel px-3.5 py-3 text-xs leading-relaxed">
            <div className="mb-1 font-semibold">You can leave at any step</div>
            <span className="text-muted">Progress is saved. Settings → Setup reopens this list, and every step (&quot;not needed&quot; ones too) also lives on its normal settings page.</span>
            {footer}
          </div>
        </nav>
        <main className="min-w-0 px-4 py-6 sm:px-8 md:py-8">{children}</main>
      </div>
    </div>
  );
}

/** Main column plus an aside, as in the mock; the aside drops below on narrow screens. */
export function StepLayout({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="grid content-start gap-7 xl:grid-cols-[minmax(0,1fr)_340px]">
      <div className="flex min-w-0 flex-col gap-5">{children}</div>
      {aside && <aside className="flex flex-col gap-3.5">{aside}</aside>}
    </div>
  );
}

export function AsideCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 rounded-xl border border-line bg-panel px-4 py-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      <div className="text-sm leading-relaxed text-muted">{children}</div>
    </section>
  );
}

export function StepHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div>
      <h1 className="text-2xl font-semibold">{title}</h1>
      {children && <p className="mt-1.5 max-w-2xl leading-relaxed text-muted">{children}</p>}
    </div>
  );
}

/** A card with a title row (and an optional pill), like the mock's sections. */
export function StepCard({ title, pill, children }: { title?: string; pill?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-4 rounded-xl border border-line bg-panel px-4 py-4 sm:px-5">
      {(title || pill) && (
        <div className="flex flex-wrap items-center gap-2.5">
          {title && <h2 className="text-base font-semibold">{title}</h2>}
          {pill}
        </div>
      )}
      {children}
    </section>
  );
}

export function Code({ children, label }: { children: string; label?: string }) {
  return (
    <pre aria-label={label} className="overflow-x-auto rounded-lg border border-line bg-panel-2 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre text-fg-2">
      {children}
    </pre>
  );
}

export type CheckStatus = "passed" | "failed" | "waiting" | "pending";

/** A live check row: icon, label, status pill. */
export function CheckRow({ status, label, pill, message }: { status: CheckStatus; label: ReactNode; pill?: string; message?: string }) {
  const icon =
    status === "passed" ? (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" className="text-safe" aria-hidden="true">
        <path d="M5 12l5 5L20 7" />
      </svg>
    ) : status === "failed" ? (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" className="text-break" aria-hidden="true">
        <path d="M6 6l12 12M18 6 6 18" />
      </svg>
    ) : status === "waiting" ? (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-info" aria-hidden="true">
        <circle cx="12" cy="12" r="9" strokeDasharray="4 3" />
      </svg>
    ) : (
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-muted" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
      </svg>
    );
  const tone = status === "passed" ? "border-safe/40 bg-safe/10 text-safe" : status === "failed" ? "border-break/40 bg-break/10 text-break" : status === "waiting" ? "border-info/40 bg-info/10 text-info" : "border-line bg-panel-2 text-fg-2";
  const text = pill ?? (status === "passed" ? "Passed" : status === "failed" ? "Failed" : status === "waiting" ? "Checking" : "Next");
  return (
    <div role="listitem" className="grid grid-cols-[22px_1fr_auto] items-start gap-2.5 border-t border-line/70 py-2.5 first:border-t-0">
      <span className="pt-0.5">{icon}</span>
      <span className="min-w-0">
        <span className="block">{label}</span>
        {message && <span className="block text-xs break-words text-muted">{message}</span>}
      </span>
      <span className={`inline-flex items-center rounded border px-2 py-0.5 text-xs whitespace-nowrap ${tone}`}>{text}</span>
    </div>
  );
}
