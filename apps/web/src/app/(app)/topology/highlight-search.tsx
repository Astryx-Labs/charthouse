"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

import { ICONS } from "@/components/nav-links";

const DEBOUNCE_MS = 250;

/**
 * Highlight a chart or CRD across the map as you type: the query goes into
 * the URL (`?q=`), so the server finds the clusters that run it and the link
 * can be shared. A plain GET form without JavaScript.
 */
export function HighlightSearch({ initial }: { initial: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [value, setValue] = useState(initial);
  const [pending, start] = useTransition();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const push = (q: string) => {
    const next = new URLSearchParams(params.toString());
    if (q.trim()) next.set("q", q.trim());
    else next.delete("q");
    const s = next.toString();
    start(() => router.replace(s ? `${pathname}?${s}` : pathname, { scroll: false }));
  };

  return (
    <form method="get" role="search" className="flex flex-wrap items-center gap-2" onSubmit={(e) => (e.preventDefault(), push(value))}>
      {[...params.entries()]
        .filter(([k]) => k !== "q" && k !== "panel")
        .map(([k, v]) => (
          <input key={`${k}=${v}`} type="hidden" name={k} value={v} />
        ))}
      <label className="flex h-9 w-full min-w-0 items-center gap-2 rounded-md border border-line-strong bg-ink px-2.5 text-muted focus-within:border-brass sm:w-80 [&_svg]:size-4">
        {ICONS.search}
        <span className="sr-only">Highlight a chart or CRD across clusters</span>
        <input
          type="search"
          name="q"
          value={value}
          autoComplete="off"
          placeholder="Highlight a chart or CRD across clusters"
          onChange={(e) => {
            const q = e.target.value;
            setValue(q);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => push(q), DEBOUNCE_MS);
          }}
          className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-muted/80"
        />
      </label>
      <span className="text-xs text-muted" aria-live="polite">
        {pending ? "Looking…" : "Type a chart or CRD to light up every cluster that runs it: the blast radius before you plan."}
      </span>
    </form>
  );
}
