"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { loadNavBadges } from "@/app/(app)/nav-badges";
import { BrandMark } from "@/components/brand";
import { CommandPalette, type PaletteDoc } from "@/components/command-palette";
import { ICONS, NavLinks, type NavBadge } from "@/components/nav-links";
import { LiveDot, useLiveVersion } from "@/components/realtime";
import { ThemeSwitcher } from "@/components/theme-switcher";
import { Tooltip } from "@/components/tooltip";
import { UserMenu } from "@/components/user-menu";

type ThemeMode = "system" | "light" | "dark";

/** Read server-side in (app)/layout.tsx so the rail renders collapsed with no flash. */
const SIDEBAR_COOKIE = "sidebar";

function Chevron({ left }: { left: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={left ? "m15 18-6-6 6-6" : "m9 18 6-6-6-6"} />
    </svg>
  );
}

/** Typing in a field (or a contenteditable such as Monaco) must not toggle the sidebar. */
function typingIn(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || !!t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role='textbox'], .monaco-editor");
}

const ICON_BUTTON = "inline-flex shrink-0 items-center justify-center rounded-md border border-line text-muted hover:bg-hover hover:text-fg";

/**
 * The signed-in chrome: a grouped left sidebar (248 px, collapsible to a 68 px
 * icon rail with the chevron or `[`, remembered in a cookie; a drawer on
 * narrow screens), a slim top bar with the theme switcher and user menu, and
 * the ⌘K command palette.
 */
export function AppShell({
  initialCollapsed,
  theme,
  user,
  docs,
  banner,
  badges: initialBadges,
  live = false,
  children,
}: {
  initialCollapsed: boolean;
  theme: ThemeMode;
  user: { name: string; email: string };
  docs: PaletteDoc[];
  banner?: ReactNode;
  badges?: Record<string, NavBadge>;
  /** Live updates are on (a member of an organization): the status dot shows, and the nav counts follow signals. */
  live?: boolean;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(false);
  const [shortcut, setShortcut] = useState("⌘K");
  const drawerRef = useRef<HTMLDivElement>(null);
  // Nav counts: from the layout on each render, re-loaded when issues may have changed (throttled; counts read the issue snapshot).
  const [badges, setBadges] = useState(initialBadges);
  const [seenInitial, setSeenInitial] = useState(initialBadges);
  if (seenInitial !== initialBadges) {
    setSeenInitial(initialBadges);
    setBadges(initialBadges);
  }
  const badgeVersion = useLiveVersion(live ? { issues: true, clusters: true, rollouts: true } : null, 1000);
  useEffect(() => {
    if (!badgeVersion) return;
    let current = true;
    loadNavBadges().then((b) => current && setBadges(b));
    return () => {
      current = false;
    };
  }, [badgeVersion]);
  const menuButton = useRef<HTMLButtonElement>(null);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((was) => {
      const next = !was;
      document.cookie = next ? `${SIDEBAR_COOKIE}=collapsed; path=/; max-age=31536000; samesite=lax` : `${SIDEBAR_COOKIE}=; path=/; max-age=0; samesite=lax`;
      return next;
    });
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawer(false);
    menuButton.current?.focus();
  }, []);

  useEffect(() => {
    if (!/Mac|iPhone|iPad/.test(navigator.platform)) setShortcut("Ctrl K");
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((o) => !o);
        return;
      }
      // `[` collapses or expands the sidebar, except while typing or inside a dialog.
      if (e.key === "[" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.defaultPrevented && !typingIn(e.target) && !document.querySelector("[aria-modal='true']")) {
        e.preventDefault();
        toggleCollapsed();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleCollapsed]);

  useEffect(() => {
    if (!drawer) return;
    drawerRef.current?.querySelector<HTMLElement>("a, button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeDrawer();
      if (e.key === "Tab" && drawerRef.current) {
        // Keep focus in the drawer while it's open.
        const f = [...drawerRef.current.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input, select")];
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer, closeDrawer]);

  const searchRow = (onOpen: () => void) => (
    <button
      type="button"
      onClick={onOpen}
      aria-haspopup="dialog"
      aria-keyshortcuts="Meta+K Control+K"
      className="mb-1 flex min-h-[34px] w-full items-center gap-3 rounded-lg border border-line bg-ink px-2.5 text-left text-[13.5px] text-muted hover:border-line-strong hover:text-fg"
    >
      <span className="inline-flex [&_svg]:size-[18px]">{ICONS.search}</span>
      <span className="truncate">Search or jump to…</span>
      <kbd className="ml-auto font-sans text-[11px] text-muted">{shortcut}</kbd>
    </button>
  );

  const searchRail = (
    <Tooltip label="Search" shortcut={shortcut}>
      <button type="button" onClick={() => setPalette(true)} aria-label="Search or jump to" aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" className="mx-auto mb-0.5 flex h-8 w-11 items-center justify-center rounded-lg text-muted hover:bg-hover hover:text-fg [&_svg]:size-[22px]">
        {ICONS.search}
      </button>
    </Tooltip>
  );

  const collapseButton = (
    <Tooltip label={collapsed ? "Expand navigation" : "Collapse navigation"} shortcut="[">
      <button
        type="button"
        onClick={toggleCollapsed}
        aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
        aria-expanded={!collapsed}
        aria-controls="sidebar"
        aria-keyshortcuts="["
        className={`${ICON_BUTTON} ${collapsed ? "mx-auto size-11 rounded-lg border-transparent" : "ml-auto size-8"}`}
      >
        <Chevron left={!collapsed} />
      </button>
    </Tooltip>
  );

  return (
    <>
      <a href="#main" className="sr-only rounded-md bg-panel px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:shadow-lg">
        Skip to content
      </a>
      <div className="flex min-h-dvh">
        <aside
          id="sidebar"
          aria-label="Sidebar"
          className={`sticky top-0 hidden h-dvh shrink-0 flex-col border-r border-line bg-panel-2 py-3 md:flex ${collapsed ? "w-[68px] px-3" : "w-[248px] px-2.5"}`}
        >
          <div className={`mb-2 flex items-center ${collapsed ? "justify-center" : "gap-2 px-2.5"}`}>
            {collapsed ? (
              <Tooltip label="Charthouse overview">
                <Link href="/" aria-label="Charthouse overview" className="flex size-11 items-center justify-center rounded-lg hover:bg-hover">
                  <BrandMark className="[&_img]:h-[22px] [&>span:last-child]:hidden" />
                </Link>
              </Tooltip>
            ) : (
              <>
                <Link href="/" aria-label="Charthouse overview" className="min-w-0 shrink overflow-hidden">
                  <BrandMark />
                </Link>
                {collapseButton}
              </>
            )}
          </div>
          <NavLinks collapsed={collapsed} badges={badges} search={collapsed ? searchRail : searchRow(() => setPalette(true))} />
          {collapsed && <div className="mt-1">{collapseButton}</div>}
        </aside>

        {drawer && (
          <div className="fixed inset-0 z-40 md:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
            <div className="absolute inset-0 bg-black/40" onClick={closeDrawer} aria-hidden="true" />
            <div ref={drawerRef} id="mobile-nav" className="relative flex h-full w-[248px] max-w-[85vw] flex-col border-r border-line bg-panel-2 px-2.5 py-3 shadow-xl">
              <div className="mb-2 flex items-center gap-2 px-2.5">
                <Link href="/" aria-label="Charthouse overview" onClick={() => setDrawer(false)}>
                  <BrandMark />
                </Link>
                <button type="button" onClick={closeDrawer} aria-label="Close navigation" className={`${ICON_BUTTON} ml-auto size-10`}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <path d="M6 6l12 12M18 6 6 18" />
                  </svg>
                </button>
              </div>
              <NavLinks
                badges={badges}
                onNavigate={() => setDrawer(false)}
                search={searchRow(() => {
                  setDrawer(false);
                  setPalette(true);
                })}
              />
              <div className="mt-3 border-t border-line px-1 pt-3 sm:hidden">
                <ThemeSwitcher initial={theme} />
              </div>
            </div>
          </div>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex items-center gap-3 border-b border-line bg-panel px-4 py-2.5 md:px-6">
            <button
              ref={menuButton}
              type="button"
              onClick={() => setDrawer(true)}
              aria-label="Open navigation"
              aria-expanded={drawer}
              aria-controls="mobile-nav"
              className={`${ICON_BUTTON} size-10 md:hidden`}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            {/* On phones the sidebar (and its search row) is in the drawer, so search stays in the bar. */}
            <button
              type="button"
              onClick={() => setPalette(true)}
              aria-haspopup="dialog"
              aria-keyshortcuts="Meta+K Control+K"
              className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md border border-line bg-panel-2 px-3 text-left text-muted hover:border-line-strong hover:text-fg md:hidden"
            >
              {ICONS.search}
              <span className="truncate">Search…</span>
            </button>
            <div className="hidden flex-1 md:block" />
            <div className="flex shrink-0 items-center gap-2 sm:gap-3">
              {live && <LiveDot />}
              <div className="hidden sm:block">
                <ThemeSwitcher initial={theme} />
              </div>
              <UserMenu name={user.name} email={user.email} />
            </div>
          </header>
          {banner}
          <main id="main" tabIndex={-1} className="w-full min-w-0 px-4 py-8 focus:outline-none md:px-6 xl:px-8">
            {children}
          </main>
        </div>
      </div>
      <CommandPalette open={palette} onClose={() => setPalette(false)} docs={docs} />
    </>
  );
}
