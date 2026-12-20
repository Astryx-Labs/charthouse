"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { Tooltip } from "./tooltip";

/**
 * A small "i" button that explains a number ("what this counts"): our Tooltip on hover or keyboard focus,
 * the explanation as its accessible description. Never the native `title`.
 */
export function InfoHint({ label, name = "What this counts", side = "top" }: { label: string; name?: string; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <Tooltip label={label} side={side} wrap>
      <button type="button" aria-label={name} className="inline-flex size-4 shrink-0 cursor-help items-center justify-center rounded-full border border-line-strong text-[10px] leading-none font-semibold text-muted hover:text-fg focus-visible:text-fg">
        <span aria-hidden="true">i</span>
      </button>
    </Tooltip>
  );
}

/** A text button that opens a small panel below it (Escape or a click outside closes it). */
export function HelpPopover({ label, children, align = "right" }: { label: string; children: ReactNode; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  return (
    <div ref={root} className="relative text-xs">
      <button ref={button} type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} className="rounded text-muted hover:text-fg">
        {label}
      </button>
      <div id={id} hidden={!open} className={`absolute z-10 mt-1 w-64 rounded-md border border-line-strong bg-panel p-3 text-fg-2 shadow-lg ${align === "right" ? "right-0" : "left-0"}`}>
        {children}
      </div>
    </div>
  );
}
