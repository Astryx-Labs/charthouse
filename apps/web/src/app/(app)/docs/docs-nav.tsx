"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export function DocsNav({ pages }: { pages: { slug: string; title: string }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Handbook" className="text-sm">
      <Link href="/docs" className={`mb-2 block px-2.5 text-xs font-semibold tracking-wide uppercase ${pathname === "/docs" ? "text-fg" : "text-muted hover:text-fg"}`}>
        Handbook
      </Link>
      <ul className="space-y-0.5">
        {pages.map((p) => {
          const active = pathname === `/docs/${p.slug}`;
          return (
            <li key={p.slug}>
              <Link
                href={`/docs/${p.slug}`}
                aria-current={active ? "page" : undefined}
                className={`block rounded px-2.5 py-1.5 ${active ? "bg-hover font-medium text-fg" : "text-fg-2 hover:bg-hover hover:text-fg"}`}
              >
                {p.title}
              </Link>
            </li>
          );
        })}
      </ul>
      <a href="/api/reference" target="_blank" rel="noopener" className="mt-4 block border-t border-line px-2.5 pt-3 text-fg-2 hover:text-fg">
        API reference ↗
      </a>
    </nav>
  );
}
