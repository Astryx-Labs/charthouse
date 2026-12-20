"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { authClient } from "@/lib/auth-client";

export function UserMenu({ name, email }: { name: string; email: string }) {
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const router = useRouter();

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  async function signOut() {
    setSigningOut(true);
    await authClient.signOut();
    router.push("/sign-in");
    router.refresh();
  }

  const initials = name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <div ref={ref} className="relative">
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-hover">
        <span aria-hidden="true" className="inline-flex size-7 items-center justify-center rounded-full bg-brass/15 text-xs font-semibold text-brass">
          {initials}
        </span>
        <span className="hidden sm:inline">{name}</span>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-20 mt-1.5 w-60 rounded-lg border border-line bg-panel p-1.5 shadow-lg">
          <div className="border-b border-line px-2.5 pt-1 pb-2">
            <div className="font-medium">{name}</div>
            <div className="truncate text-xs text-muted">{email}</div>
          </div>
          <Link role="menuitem" href="/settings" onClick={() => setOpen(false)} className="mt-1 block rounded px-2.5 py-1.5 hover:bg-hover">
            Settings
          </Link>
          <Link role="menuitem" href="/docs" onClick={() => setOpen(false)} className="block rounded px-2.5 py-1.5 hover:bg-hover">
            Docs
          </Link>
          {/* Served by the API (Scalar), proxied on this origin: a full page load, not client navigation. */}
          <a role="menuitem" href="/api/reference" target="_blank" rel="noopener" onClick={() => setOpen(false)} className="block rounded px-2.5 py-1.5 hover:bg-hover">
            API reference
          </a>
          <div className="my-1 border-t border-line" />
          <button role="menuitem" type="button" onClick={signOut} disabled={signingOut} className="block w-full rounded px-2.5 py-1.5 text-left hover:bg-hover disabled:opacity-60">
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      )}
    </div>
  );
}
