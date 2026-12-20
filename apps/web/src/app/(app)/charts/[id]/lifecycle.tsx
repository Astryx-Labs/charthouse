"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { TypeToConfirm, useConfirm } from "@/components/confirm-dialog";

import { deleteChart, setArchived, type LifecycleResult } from "./lifecycle-actions";

const btn = "inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover disabled:opacity-60";

/** Archive (after an in-page confirm) or unarchive a chart. */
export function ArchiveButton({ id, name, archived }: { id: string; name: string; archived: boolean }) {
  const router = useRouter();
  const { ask, dialog } = useConfirm();
  const [pending, start] = useTransition();
  const [result, setResult] = useState<LifecycleResult | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {dialog}
      <button
        type="button"
        disabled={pending}
        className={btn}
        onClick={async () => {
          // Ask outside the transition: state set inside one waits for it, so the dialog would never show.
          if (
            !archived &&
            !(await ask({
              title: `Archive ${name}?`,
              body: "It leaves the chart list, promotions and automation. Its versions stay, releases that run it keep running, and you can unarchive it any time.",
              confirmLabel: "Archive chart",
              danger: false,
            }))
          )
            return;
          start(async () => {
            const r = await setArchived(id, !archived);
            setResult(r);
            if (r.ok) router.refresh();
          });
        }}
      >
        {pending ? (archived ? "Unarchiving…" : "Archiving…") : archived ? "Unarchive" : "Archive chart"}
      </button>
      <span role="status" className="text-sm">
        {result && <span className={result.ok ? "text-safe" : "text-break"}>{result.message}</span>}
      </span>
    </div>
  );
}

/** Delete a never-deployed chart after typing its name; `blocker` says why it can't be (then archive instead). */
export function DeleteChart({ id, name, blocker }: { id: string; name: string; blocker: string | null }) {
  const router = useRouter();
  return (
    <div className="space-y-2">
      <p className="text-muted">Deletes the chart with every version, file, CRD revision and setting. Only for charts that were never rolled out and that no release runs. Archives already pushed to a registry stay there.</p>
      {blocker && <p className="text-sm text-warn">{blocker}</p>}
      <TypeToConfirm
        name={name}
        title={`Delete ${name}?`}
        body="This can't be undone: its versions, files and CRD revisions are removed from Charthouse."
        confirmLabel="Delete chart"
        trigger="Delete chart"
        disabled={!!blocker}
        triggerClassName="inline-flex min-h-10 items-center rounded-md border border-break/50 bg-break/10 px-3.5 font-medium text-break hover:bg-break/20 disabled:opacity-50"
        onConfirm={async () => {
          const r = await deleteChart(id, name);
          if (!r.ok) return r.message;
          router.push("/charts");
          return null;
        }}
      />
    </div>
  );
}
