"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { startDraft } from "../../authoring-actions";

export function StartDraft({ chartId, fromVersion, fromVersionId }: { chartId: string; fromVersion: string; fromVersionId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          const r = await startDraft(chartId, fromVersionId);
          if (!r.ok) {
            setPending(false);
            setError(r.message);
            return;
          }
          router.refresh();
        }}
        className="inline-flex min-h-10 items-center rounded-md bg-accent px-4 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-60"
      >
        {pending ? "Starting…" : `Start a draft from ${fromVersion}`}
      </button>
      {error && <p className="text-break">{error}</p>}
    </div>
  );
}
