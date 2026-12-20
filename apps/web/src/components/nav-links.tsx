"use client";

import { pinHref, type Pin } from "@charthouse/core/pins";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, type ReactNode } from "react";

import { Tooltip } from "@/components/tooltip";
import { NAV_FOOTER_ENTRIES, NAV_SECTIONS, type NavEntry } from "@/lib/nav";
import { usePins } from "@/lib/pins";

/** `shortcut`: shown in the rail tooltip. */
export type NavItem = { href: string; label: string; icon: ReactNode; shortcut?: string };
export type NavGroup = { label: string | null; items: NavItem[] };
/** A count shown beside a nav item (e.g. active issues); "urgent" when any are critical or high. */
export type NavBadge = { count: number; urgent: boolean; label: string };

const svg = (children: ReactNode) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

export const ICONS = {
  overview: svg(
    <>
      <rect x="3" y="3" width="7" height="9" rx="1.5" />
      <rect x="14" y="3" width="7" height="5" rx="1.5" />
      <rect x="14" y="12" width="7" height="9" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
    </>,
  ),
  issues: svg(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v6M12 16.5v.5" />
    </>,
  ),
  charts: svg(
    <>
      <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
      <path d="M4 7.5 12 12l8-4.5M12 12v9" />
    </>,
  ),
  crds: svg(<path d="M8 4H7a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h1M16 4h1a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-1" />),
  clusters: svg(
    <>
      <circle cx="12" cy="12" r="3" />
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5V9M12 15v5.5M3.5 12H9M15 12h5.5" />
    </>,
  ),
  environments: svg(
    <>
      <path d="M12 3 3 8l9 5 9-5-9-5Z" />
      <path d="m3 13 9 5 9-5" />
    </>,
  ),
  topology: svg(
    <>
      <path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2Z" />
      <path d="M9 4v14M15 6v14" />
    </>,
  ),
  drift: svg(
    <>
      <path d="M3 8c3-3 6 3 9 0s6-3 9 0" />
      <path d="M3 16c3-3 6 3 9 0s6-3 9 0" strokeDasharray="2 3" />
    </>,
  ),
  keep: svg(
    <>
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 4v5h-5" />
      <path d="m8.5 12.5 2.5 2.5 4.5-5" />
    </>,
  ),
  promotions: svg(
    <>
      <path d="m4 18 6-6 4 4 6-8" />
      <path d="M15 8h5v5" />
    </>,
  ),
  rollouts: svg(
    <>
      <path d="M4 12h12" />
      <path d="m12 6 6 6-6 6" />
      <path d="M20 5v14" />
    </>,
  ),
  vulnerabilities: svg(
    <>
      <path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6l-7-3Z" />
      <path d="M12 8v4M12 15.5v.5" />
    </>,
  ),
  misconfigurations: svg(
    <>
      <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="10" cy="12" r="2" />
      <circle cx="18" cy="18" r="2" />
    </>,
  ),
  images: svg(
    <>
      <rect x="4" y="13" width="16" height="7" rx="1.5" />
      <path d="M6 13V9.5A1.5 1.5 0 0 1 7.5 8h9A1.5 1.5 0 0 1 18 9.5V13M8 8V5.5A1.5 1.5 0 0 1 9.5 4h5A1.5 1.5 0 0 1 16 5.5V8" />
    </>,
  ),
  freezes: svg(<path d="M12 2v20M4.5 6.5l15 11M19.5 6.5l-15 11M9 4l3 2 3-2M9 20l3-2 3 2" />),
  audit: svg(
    <>
      <path d="M7 3h8l4 4v14H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z" />
      <path d="M14 3v5h5M9 13h7M9 17h5" />
    </>,
  ),
  settings: svg(
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
    </>,
  ),
  docs: svg(
    <>
      <path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2V5Z" />
      <path d="M4 19a2 2 0 0 1 2-2h13v4H6a2 2 0 0 1-2-2Z" />
    </>,
  ),
  plus: svg(<path d="M12 5v14M5 12h14" />),
  arrow: svg(<path d="M5 12h14M13 6l6 6-6 6" />),
  search: svg(
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </>,
  ),
  secrets: svg(
    <>
      <rect x="4" y="10" width="16" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </>,
  ),
  gitops: svg(
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <circle cx="18" cy="12" r="2.5" />
      <path d="M6 8.5v7M8.5 6.5c5 0 7 2 7 5" />
    </>,
  ),
  policies: svg(<path d="M7 3h10v18l-5-3-5 3V3z" />),
  pin: svg(<path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />),
} as const;

const withIcon = (e: NavEntry): NavItem => ({ href: e.href, label: e.label, icon: ICONS[e.icon] });

/** The main navigation, grouped (names and groups live in lib/nav.ts, shared with page breadcrumbs). */
export const NAV_GROUPS: NavGroup[] = NAV_SECTIONS.map((s) => ({ label: s.label, items: s.items.map(withIcon) }));

/** Pinned to the bottom of the sidebar. */
export const NAV_FOOTER: NavItem[] = NAV_FOOTER_ENTRIES.map(withIcon);

const ALL_HREFS = [...NAV_GROUPS.flatMap((g) => g.items), ...NAV_FOOTER].map((i) => i.href);

/** The nav item a path belongs to: the longest matching href ("/" only matches itself), so /settings/freezes is Change freezes, not Settings. */
export function activeHref(path: string): string | null {
  let best: string | null = null;
  for (const href of ALL_HREFS) {
    const hit = href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
    if (hit && (!best || href.length > best.length)) best = href;
  }
  return best;
}

/* Row metrics: 34 px rows expanded and 32 px on the rail (44 px wide), so the full nav fits a ~850 px tall window without scrolling, 20 px icons (22 px on the rail), 13.5 px labels. */
const ROW = "relative flex items-center rounded-lg text-[13.5px]";
const ICON = "relative inline-flex shrink-0 [&_svg]:size-5";
const RAIL_ICON = "relative inline-flex shrink-0 [&_svg]:size-[22px]";
/** The blue bar that marks where you are. */
const BAR = "before:absolute before:top-2 before:bottom-2 before:w-[3px] before:rounded-full before:bg-brand";
const ON = `bg-brand/10 font-medium text-fg ${BAR}`;
const OFF = "text-fg-2 hover:bg-hover hover:text-fg";

const shortCount = (n: number) => (n > 99 ? "99+" : String(n));

function NavLink({ item, active, collapsed, badge, onNavigate }: { item: NavItem; active: boolean; collapsed: boolean; badge?: NavBadge; onNavigate?: () => void }) {
  const shown = badge && badge.count > 0 ? badge : undefined;
  const link = (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? (shown ? `${item.label}, ${shown.label}` : item.label) : undefined}
      onClick={onNavigate}
      className={`${ROW} ${collapsed ? "mx-auto h-8 w-11 justify-center before:-left-3 before:top-1.5 before:bottom-1.5" : "min-h-[34px] gap-3 px-2.5 before:-left-2.5"} ${active ? ON : OFF}`}
    >
      <span className={`${collapsed ? RAIL_ICON : ICON} ${active ? "text-brand" : "text-muted"}`}>
        {item.icon}
        {shown && collapsed && <span aria-hidden="true" className={`absolute -top-1 -right-1 size-2 rounded-full ${shown.urgent ? "bg-break" : "bg-muted"}`} />}
      </span>
      {!collapsed && <span className="truncate">{item.label}</span>}
      {shown && !collapsed && (
        <span className={`ml-auto rounded-full px-1.5 text-[11px] font-medium tabular-nums ${shown.urgent ? "bg-break/15 text-break" : "bg-hover text-muted"}`} aria-label={shown.label}>
          {shortCount(shown.count)}
        </span>
      )}
    </Link>
  );
  if (!collapsed) return link;
  return (
    <Tooltip label={shown ? `${item.label} · ${shortCount(shown.count)}` : item.label} shortcut={item.shortcut}>
      {link}
    </Tooltip>
  );
}

const PIN_DOT: Record<Pin["kind"], string> = { cluster: "bg-safe", chart: "bg-brass", rollout: "bg-info" };

function Pinned({ pins, path, onNavigate, labelledBy }: { pins: Pin[]; path: string; onNavigate?: () => void; labelledBy: string }) {
  return (
    <ul aria-labelledby={labelledBy}>
      {pins.map((p) => {
        const href = pinHref(p);
        const active = path === href || path.startsWith(`${href}/`);
        return (
          <li key={`${p.kind}:${p.id}`}>
            <Link href={href} aria-current={active ? "page" : undefined} onClick={onNavigate} className={`${ROW} min-h-[34px] gap-3 px-2.5 before:-left-2.5 ${active ? ON : OFF}`}>
              <span className="inline-flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
                <span className={`size-2 rounded-full ${PIN_DOT[p.kind]}`} />
              </span>
              <span className="truncate">{p.label}</span>
              <span className="ml-auto text-[11px] text-muted">{p.kind}</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Sidebar navigation: groups with headings and the viewer's pins, or the
 * icon rail (separators between groups, instant tooltips) when collapsed.
 */
export function NavLinks({ collapsed = false, badges = {}, onNavigate, search }: { collapsed?: boolean; badges?: Record<string, NavBadge>; onNavigate?: () => void; search?: ReactNode }) {
  const path = usePathname();
  const active = activeHref(path);
  const { pins } = usePins();
  const uid = useId();
  return (
    <nav aria-label="Main" className="flex min-h-0 flex-1 flex-col">
      <div className={`min-h-0 flex-1 overflow-x-hidden overflow-y-auto ${collapsed ? "-mx-3 px-3" : "-mx-2.5 px-2.5"}`}>
        {search}
        {NAV_GROUPS.map((g, i) => {
          const id = g.label ? `${uid}-${g.label.toLowerCase()}` : undefined;
          return (
            <div key={g.label ?? i}>
              {g.label &&
                (collapsed ? (
                  <div className="mx-auto my-1 w-7 border-t border-line" aria-hidden="true" />
                ) : (
                  <div id={id} className="px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium tracking-wider text-muted uppercase">
                    {g.label}
                  </div>
                ))}
              <ul aria-labelledby={collapsed ? undefined : id} aria-label={collapsed && g.label ? g.label : undefined}>
                {g.items.map((item) => (
                  <li key={item.href}>
                    <NavLink item={item} active={active === item.href} collapsed={collapsed} badge={badges[item.href]} onNavigate={onNavigate} />
                  </li>
                ))}
              </ul>
              {/* Pins sit under Overview and Issues, as in the mock; the rail leaves them out. */}
              {i === 0 && !collapsed && pins.length > 0 && (
                <>
                  <div id={`${uid}-pinned`} className="flex items-center justify-between px-2.5 pt-1.5 pb-0.5 text-[11px] font-medium tracking-wider text-muted uppercase">
                    Pinned
                    <span aria-hidden="true" className="[&_svg]:size-3">
                      {ICONS.pin}
                    </span>
                  </div>
                  <Pinned pins={pins} path={path} onNavigate={onNavigate} labelledBy={`${uid}-pinned`} />
                </>
              )}
            </div>
          );
        })}
      </div>
      {/* Expanded, Docs and Settings share one row to save height; the rail stacks them. */}
      <ul className={`mt-1 border-t border-line pt-1 ${collapsed ? "" : "grid grid-cols-2 gap-1 [&_a]:gap-2 [&_a]:px-2"}`}>
        {NAV_FOOTER.map((item) => (
          <li key={item.href} className="min-w-0">
            <NavLink item={item} active={active === item.href} collapsed={collapsed} badge={badges[item.href]} onNavigate={onNavigate} />
          </li>
        ))}
      </ul>
    </nav>
  );
}

