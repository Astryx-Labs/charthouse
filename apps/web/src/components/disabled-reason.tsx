"use client";

import type { ReactNode } from "react";

import { Tooltip } from "./tooltip";

/**
 * A disabled action with the reason you can't take it (core/access explanations: whom to ask), in our instant
 * tooltip, never the native title. The wrapper takes the hover and keyboard focus, since disabled buttons don't.
 */
export function DisabledReason({ reason, children, className = "" }: { reason: string; children: ReactNode; className?: string }) {
  return (
    <Tooltip label={reason} side="bottom" wrap>
      <span tabIndex={0} className="inline-flex rounded-md focus-visible:outline-2 focus-visible:outline-brass">
        <button type="button" disabled aria-disabled className={`inline-flex min-h-10 items-center rounded-md border border-line px-3.5 font-medium text-muted pointer-events-none opacity-60 ${className}`}>
          {children}
        </button>
      </span>
    </Tooltip>
  );
}
