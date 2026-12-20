"use client";

import { useState } from "react";

import { Tooltip } from "./tooltip";

type ThemeMode = "system" | "light" | "dark";

const OPTIONS: { mode: ThemeMode; label: string; icon: React.ReactNode }[] = [
  {
    mode: "system",
    label: "System",
    icon: (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <rect x="2" y="3" width="12" height="8" rx="1.5" />
        <path d="M6 14h4M8 11v3" />
      </svg>
    ),
  },
  {
    mode: "light",
    label: "Light",
    icon: (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <circle cx="8" cy="8" r="3" />
        <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" />
      </svg>
    ),
  },
  {
    mode: "dark",
    label: "Dark",
    icon: (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z" />
      </svg>
    ),
  },
];

/**
 * System / Light / Dark. Writes the `theme` cookie (read server-side in the
 * root layout, so there's no flash on reload) and flips <html data-theme>
 * right away. "System" leaves the choice to the OS via CSS color-scheme.
 */
export function ThemeSwitcher({ initial }: { initial: ThemeMode }) {
  const [mode, setMode] = useState<ThemeMode>(initial);

  function choose(next: ThemeMode) {
    setMode(next);
    document.documentElement.dataset.theme = next;
    // System is the default: forget the choice rather than storing it, so the OS decides.
    document.cookie = next === "system" ? "theme=; path=/; max-age=0; samesite=lax" : `theme=${next}; path=/; max-age=31536000; samesite=lax`;
  }

  return (
    <div role="radiogroup" aria-label="Theme" className="inline-flex rounded-md border border-line bg-panel-2 p-0.5">
      {OPTIONS.map((o) => (
        <Tooltip key={o.mode} label={o.label} side="top">
          <button
            type="button"
            role="radio"
            aria-checked={mode === o.mode}
            aria-label={o.label}
            onClick={() => choose(o.mode)}
            className={`inline-flex size-7 items-center justify-center rounded ${mode === o.mode ? "bg-panel text-fg shadow-sm" : "text-muted hover:text-fg"}`}
          >
            {o.icon}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
