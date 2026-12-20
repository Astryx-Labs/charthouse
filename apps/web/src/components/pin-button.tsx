"use client";

import { isPinned, type Pin } from "@charthouse/core/pins";

import { Tooltip } from "@/components/tooltip";
import { usePins } from "@/lib/pins";

/** Pin or unpin a cluster, chart or rollout in the sidebar (detail page headers). */
export function PinButton({ pin }: { pin: Pin }) {
  const { pins, toggle } = usePins();
  const on = isPinned(pins, pin);
  const label = on ? `Unpin ${pin.label} from the sidebar` : `Pin ${pin.label} to the sidebar`;
  return (
    <Tooltip label={on ? "Unpin" : "Pin to sidebar"} side="bottom">
      <button
        type="button"
        onClick={() => toggle(pin)}
        aria-label={label}
        aria-pressed={on}
        className={`inline-flex size-10 shrink-0 items-center justify-center rounded-md border ${on ? "border-brand/50 bg-brand/10 text-brand" : "border-line-strong bg-panel text-muted hover:bg-hover hover:text-fg"}`}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 4h6l-1 6 3 3H7l3-3-1-6zM12 13v7" />
        </svg>
      </button>
    </Tooltip>
  );
}
