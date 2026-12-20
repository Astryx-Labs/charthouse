"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { SETTINGS_GROUPS } from "./settings-nav";

export function SettingsSubNav() {
  const path = usePathname();
  return (
    <nav aria-label="Settings" className="text-sm">
      <Link href="/settings" aria-current={path === "/settings" ? "page" : undefined} className="block px-2.5 pb-1 text-base font-semibold text-fg">
        Settings
      </Link>
      {/* A horizontal strip on narrow screens, grouped from md up. */}
      <div className="-mx-1 flex gap-1 overflow-x-auto pb-1 md:mx-0 md:block md:overflow-visible md:pb-0">
        {SETTINGS_GROUPS.map((g) => {
          const id = `settings-group-${g.label.toLowerCase().replace(/\s+/g, "-")}`;
          return (
            <div key={g.label} className="contents md:block">
              <div id={id} className="hidden px-2.5 pt-4 pb-1 text-[11px] font-medium tracking-wider text-muted uppercase md:block">
                {g.label}
              </div>
              <ul aria-labelledby={id} className="contents md:block md:space-y-0.5">
                {g.links.map((l) => {
                  // The longest matching link wins, so /settings/security/exceptions doesn't light up /settings/security too.
                  const matches = (href: string) => path === href || path.startsWith(`${href}/`);
                  const active = matches(l.href) && !SETTINGS_GROUPS.some((x) => x.links.some((o) => o.href.length > l.href.length && o.href.startsWith(l.href) && matches(o.href)));
                  return (
                    <li key={l.href} className="shrink-0">
                      <Link
                        href={l.href}
                        aria-current={active ? "page" : undefined}
                        className={`block rounded-md px-2.5 py-1.5 whitespace-nowrap ${active ? "bg-hover font-medium text-fg" : "text-fg-2 hover:bg-hover hover:text-fg"}`}
                      >
                        {l.label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </nav>
  );
}
