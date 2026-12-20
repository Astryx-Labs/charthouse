"use client";

import { useState } from "react";

/** Copies `text` to the clipboard; for code blocks. */
export function CopyButton({ text, className = "" }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context): leave the button as is.
    }
  }

  return (
    <button
      type="button"
      onClick={copy}
      aria-label="Copy code"
      className={`absolute top-2 right-2 rounded border border-line bg-panel px-2 py-0.5 text-xs text-muted hover:bg-hover hover:text-fg ${className}`}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}
