"use client";

/**
 * Slide-in detail panels: a 560 px right-side panel (full width on phones)
 * over a scrim, stacked when a panel opens another one.
 *
 *   <PanelStack kinds={["release"]} render={(entry) => <ReleasePanel … />}>
 *     …page content, with <PanelLink entry={releasePanel(ref)}> triggers…
 *   </PanelStack>
 *
 * The stack lives in the URL (`?panel=kind:id`, one per level, see
 * @charthouse/core/panel-stack), so links and reloads reopen it and browser
 * Back pops it. Escape closes the top panel, Back returns to the one beneath,
 * "close all" empties the stack. Focus is trapped in the top panel and goes
 * back to whatever opened it.
 */

import { parsePanelStack, popPanel, pushPanel, withPanelStack, type PanelEntry } from "@charthouse/core/panel-stack";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

import { Tooltip } from "@/components/tooltip";

type PanelApi = {
  stack: PanelEntry[];
  /** From the page: the stack becomes just this panel. */
  open: (e: PanelEntry) => void;
  /** From inside a panel: stack it on top. */
  push: (e: PanelEntry) => void;
  back: () => void;
  closeAll: () => void;
};

const StackContext = createContext<PanelApi | null>(null);
const LevelContext = createContext<{ index: number; depth: number } | null>(null);

export function usePanels(): PanelApi | null {
  return useContext(StackContext);
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

function go(url: string, replace: boolean) {
  // Next.js syncs useSearchParams with native history calls, without a server round trip.
  if (replace) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
}

const urlFor = (stack: PanelEntry[]) => `${window.location.pathname}${withPanelStack(window.location.search, stack)}${window.location.hash}`;

export function PanelStack({ kinds, render, children }: { kinds: readonly string[]; render: (entry: PanelEntry, below: PanelEntry | undefined) => ReactNode; children: ReactNode }) {
  const params = useSearchParams();
  const key = params.getAll("panel").join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- re-parse only when the panel params change
  const stack = useMemo(() => parsePanelStack(params, kinds), [key, kinds]);

  // Panels already in the URL when we arrived (or after a replace) have no history entry of ours under them:
  // closing those replaces the URL instead of going back.
  const base = useRef<number | null>(null);
  if (base.current === null) base.current = stack.length;
  if (stack.length < base.current) base.current = stack.length;
  const ours = () => Math.max(0, stack.length - (base.current ?? 0));

  // Whatever had focus when each level opened, to give it back when that level closes.
  const triggers = useRef<(HTMLElement | null)[]>([]);
  const remember = (index: number) => {
    triggers.current[index] = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };

  const api = useMemo<PanelApi>(
    () => ({
      stack,
      open: (e) => {
        remember(0);
        go(urlFor([e]), stack.length > 0);
      },
      push: (e) => {
        const next = pushPanel(stack, e);
        if (next === stack) return;
        remember(next.length - 1);
        go(urlFor(next), false);
      },
      back: () => {
        if (ours() > 0) window.history.back();
        else {
          base.current = stack.length - 1;
          go(urlFor(popPanel(stack)), true);
        }
      },
      closeAll: () => {
        if (ours() >= stack.length) window.history.go(-stack.length);
        else {
          base.current = 0;
          go(urlFor([]), true);
        }
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stack],
  );

  // Focus goes back to the trigger of the level that closed.
  const prevDepth = useRef(stack.length);
  useEffect(() => {
    const was = prevDepth.current;
    prevDepth.current = stack.length;
    if (stack.length >= was) return;
    const t = triggers.current[stack.length];
    triggers.current.length = stack.length;
    if (t?.isConnected) t.focus();
    else if (stack.length === 0) document.getElementById("main")?.focus();
  }, [stack.length]);

  // Escape closes the top panel (unless something above it, like a confirm dialog, handled it).
  useEffect(() => {
    if (!stack.length) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const top = document.querySelector("[data-panel-top='true']");
      const t = e.target as Node | null;
      if (t && t !== document.body && top && !top.contains(t)) return;
      e.preventDefault();
      api.back();
    };
    document.addEventListener("keydown", onKey);
    const html = document.documentElement;
    const overflow = html.style.overflow;
    html.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      html.style.overflow = overflow;
    };
  }, [stack.length, api]);

  return (
    <StackContext.Provider value={api}>
      {children}
      {stack.length > 0 && (
        <div className="fixed inset-0 z-40">
          <div className="panel-scrim absolute inset-0 bg-black/50" aria-hidden="true" onClick={api.closeAll} />
          {stack.map((entry, index) => (
            <LevelContext.Provider key={`${index}:${entry.kind}:${entry.id}`} value={{ index, depth: stack.length }}>
              {render(entry, stack[index - 1])}
            </LevelContext.Provider>
          ))}
        </div>
      )}
    </StackContext.Provider>
  );
}

/** A link that opens a panel (or stacks it, from inside a panel); a plain link for new tabs and no-JS. */
export function PanelLink({ entry, className, children, label }: { entry: PanelEntry; className?: string; children: ReactNode; label?: string }) {
  const api = usePanels();
  const level = useContext(LevelContext);
  const pathname = usePathname();
  const params = useSearchParams();
  const target = level && api ? pushPanel(api.stack, entry) : [entry];
  const href = `${pathname}${withPanelStack(params.toString(), target)}`;
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!api || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (level) api.push(entry);
    else api.open(entry);
  };
  return (
    <Link href={href} scroll={false} onClick={onClick} className={className} aria-label={label} aria-haspopup="dialog">
      {children}
    </Link>
  );
}

export type PanelTab = { id: string; label: ReactNode; content: ReactNode };

const ICON_BTN = "inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-line-strong bg-panel text-fg-2 hover:bg-hover hover:text-fg";

const Icon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

/**
 * One panel of the stack. `title` is the heading (also the dialog's label);
 * `tabs` get proper tablist semantics; `footer` holds the actions.
 */
export function SlidePanel({
  title,
  crumbs,
  meta,
  fullPageHref,
  tabs,
  footer,
  children,
}: {
  title: ReactNode;
  crumbs?: ReactNode;
  meta?: ReactNode;
  fullPageHref?: string;
  tabs?: PanelTab[];
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const level = useContext(LevelContext);
  const api = usePanels();
  const ref = useRef<HTMLElement>(null);
  const headingId = useId();
  const index = level?.index ?? 0;
  const depth = level?.depth ?? 1;
  const isTop = index === depth - 1;
  const behind = depth - 1 - index;

  // The top panel takes focus when it opens or becomes the top again (unless focus is already inside).
  useLayoutEffect(() => {
    if (isTop && ref.current && !ref.current.contains(document.activeElement)) ref.current.focus({ preventScroll: true });
  }, [isTop]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Tab" || !ref.current) return;
    const f = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!f.length) {
      e.preventDefault();
      return;
    }
    const first = f[0]!;
    const last = f[f.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === ref.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <aside
      ref={ref}
      role="dialog"
      aria-modal={isTop ? true : undefined}
      aria-labelledby={headingId}
      aria-hidden={isTop ? undefined : true}
      inert={!isTop}
      tabIndex={-1}
      data-panel-top={isTop ? "true" : undefined}
      onKeyDown={onKeyDown}
      style={behind ? { transform: `translateX(-${Math.min(behind, 3) * 32}px)`, opacity: 0.55, filter: "saturate(0.6)" } : undefined}
      className="panel-enter panel-step absolute inset-y-0 right-0 flex w-full flex-col border-l border-line-strong bg-panel shadow-2xl outline-none sm:w-[560px]"
    >
      <div className="flex items-start gap-2.5 border-b border-line px-4 py-3.5 sm:px-5">
        {index > 0 && api && (
          <Tooltip label="Back" shortcut="Esc" side="bottom">
            <button type="button" onClick={api.back} aria-label="Back to the previous panel" className={ICON_BTN}>
              <Icon d="M15 6l-6 6 6 6" />
            </button>
          </Tooltip>
        )}
        <div className="grid min-w-0 flex-1 gap-1">
          {crumbs && <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted">{crumbs}</div>}
          <h2 id={headingId} className="min-w-0 break-words text-lg font-semibold">
            {title}
          </h2>
          {meta && <div className="flex flex-wrap items-center gap-1.5">{meta}</div>}
        </div>
        {fullPageHref && (
          <Tooltip label="Open as full page" side="bottom">
            <Link href={fullPageHref} aria-label="Open as full page" className={ICON_BTN}>
              <Icon d="M14 4h6v6M20 4l-8 8M10 6H5a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5" />
            </Link>
          </Tooltip>
        )}
        {api && (
          <Tooltip label={depth > 1 ? "Close all panels" : "Close"} shortcut={depth > 1 ? undefined : "Esc"} side="bottom">
            <button type="button" onClick={api.closeAll} aria-label={depth > 1 ? "Close all panels" : "Close panel"} className={ICON_BTN}>
              <Icon d="M6 6l12 12M18 6 6 18" />
            </button>
          </Tooltip>
        )}
      </div>
      {tabs && tabs.length > 0 ? <PanelTabs tabs={tabs} /> : <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5">{children}</div>}
      {footer && <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3 sm:px-5">{footer}</div>}
    </aside>
  );
}

/** Tabs inside a panel: a tablist with roving focus (arrows, Home, End), one tabpanel. */
function PanelTabs({ tabs }: { tabs: PanelTab[] }) {
  const [active, setActive] = useState(tabs[0]!.id);
  const id = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = tabs.find((t) => t.id === active) ?? tabs[0]!;
  const onKey = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
      const n = tabs.length;
      const to = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : -1;
      if (to < 0) return;
      e.preventDefault();
      setActive(tabs[to]!.id);
      refs.current[to]?.focus();
    },
    [tabs],
  );
  return (
    <>
      <div role="tablist" aria-label="Sections" className="flex gap-0.5 overflow-x-auto border-b border-line px-3 text-sm sm:px-4">
        {tabs.map((t, i) => {
          const on = t.id === current.id;
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${t.id}`}
              aria-selected={on}
              aria-controls={`${id}-panel`}
              tabIndex={on ? 0 : -1}
              onClick={() => setActive(t.id)}
              onKeyDown={(e) => onKey(e, i)}
              className={`-mb-px min-h-11 whitespace-nowrap border-b-2 px-3 ${on ? "border-brand text-fg" : "border-transparent text-muted hover:text-fg"}`}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${current.id}`} tabIndex={0} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 focus-visible:outline-offset-[-2px] sm:px-5">
        {current.content}
      </div>
    </>
  );
}
