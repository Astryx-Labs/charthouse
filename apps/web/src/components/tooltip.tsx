"use client";

import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState, type FocusEvent, type PointerEvent, type ReactElement } from "react";

type Side = "right" | "bottom" | "left" | "top";

type TriggerProps = {
  "aria-describedby"?: string;
  onPointerEnter?: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (e: PointerEvent<HTMLElement>) => void;
  onFocus?: (e: FocusEvent<HTMLElement>) => void;
  onBlur?: (e: FocusEvent<HTMLElement>) => void;
};

/** How long the pointer or focus rests before the tip shows: fast, unlike the native title tooltip. */
const DELAY_MS = 50;
const GAP = 8;
/** The tip showing now, if any. */
let current: (() => void) | null = null;

/**
 * Our tooltip for icon-only controls (never the native `title`): shows ~50 ms
 * after hover or keyboard focus, hides on leave, blur or Escape. The control
 * keeps its accessible name in `aria-label`; the tip is its description
 * (role="tooltip" + aria-describedby). Fixed-positioned so scrolling
 * containers (the nav rail) don't clip it.
 */
export function Tooltip({ label, shortcut, side = "right", wrap = false, fromServer = false, children }: {
  label: string;
  shortcut?: string;
  side?: Side;
  /** Long text: wraps at ~20rem instead of one line. */
  wrap?: boolean;
  /**
   * Set it when a server component renders this Tooltip. Its children can reach the server render as unresolved
   * references but the browser as elements, so the clone-or-wrap choice below would differ and break hydration:
   * this always wraps.
   */
  fromServer?: boolean;
  children: ReactElement<TriggerProps>;
}) {
  const id = useId();
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hide = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setPos(null);
    if (current === hide) current = null;
  }, []);

  const show = useCallback(
    (el: HTMLElement) => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        // A display:contents wrapper (children rendered on the server) has no box: measure what it wraps.
        const box = getComputedStyle(el).display === "contents" ? (el.firstElementChild as HTMLElement | null) ?? el : el;
        const r = box.getBoundingClientRect();
        const at = {
          right: { x: r.right + GAP, y: r.top + r.height / 2 },
          left: { x: r.left - GAP, y: r.top + r.height / 2 },
          bottom: { x: r.left + r.width / 2, y: r.bottom + GAP },
          top: { x: r.left + r.width / 2, y: r.top - GAP },
        }[side];
        // One tip at a time: a keyboard tip replaces the one under the mouse, and vice versa.
        if (current && current !== hide) current();
        current = hide;
        setPos(at);
      }, DELAY_MS);
    },
    [side, hide],
  );

  useEffect(() => {
    if (!pos) return;
    // Escape dismisses the tip first; panels and dialogs underneath don't also close.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        hide();
      }
    };
    const onScroll = () => hide();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [pos, hide]);

  useEffect(() => hide, [hide]);

  // Children a server component passes in arrive as lazy references, not elements we can clone: wrap them
  // in a display:contents span that carries the handlers instead (no box, so layout doesn't change).
  const cloneable = !fromServer && isValidElement(children) && !!(children as ReactElement<TriggerProps>).props && typeof children.type !== "object";
  const p: TriggerProps = cloneable ? children.props : {};
  const handlers = {
    "aria-describedby": [p["aria-describedby"], id].filter(Boolean).join(" "),
    onPointerEnter: (e: PointerEvent<HTMLElement>) => {
      p.onPointerEnter?.(e);
      if (e.pointerType !== "touch") show(e.currentTarget);
    },
    onPointerLeave: (e: PointerEvent<HTMLElement>) => {
      p.onPointerLeave?.(e);
      hide();
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      p.onFocus?.(e);
      // Keyboard focus only: a click focuses too, and the hover already showed it.
      if ((e.target as HTMLElement).matches(":focus-visible")) show(e.currentTarget);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      p.onBlur?.(e);
      hide();
    },
  };
  const trigger = cloneable ? (
    cloneElement(children, handlers)
  ) : (
    <span style={{ display: "contents" }} {...handlers}>
      {children}
    </span>
  );

  const transform = { right: "translateY(-50%)", left: "translate(-100%, -50%)", bottom: "translateX(-50%)", top: "translate(-50%, -100%)" }[side];

  return (
    <>
      {trigger}
      <span
        id={id}
        role="tooltip"
        hidden={!pos}
        style={pos ? { left: pos.x, top: pos.y, transform } : undefined}
        className={`pointer-events-none fixed z-[70] flex items-center gap-2 rounded-md ${wrap ? "w-max max-w-xs whitespace-normal leading-snug" : "whitespace-nowrap"} bg-accent px-2.5 py-1 text-xs font-medium text-on-accent shadow-lg`}
      >
        {label}
        {shortcut && <kbd className="rounded border border-on-accent/30 px-1 font-mono text-[10px] text-on-accent/70">{shortcut}</kbd>}
      </span>
    </>
  );
}
