import type { StorageMigrationState, StorageMigrationStep } from "@charthouse/contracts";
import { dropped, progressText, STORAGE_MIGRATION_WARNING } from "@charthouse/core/storage-migration";
import Link from "next/link";

import { DRIVER_LABEL, isDirect } from "@/components/fleet";
import { Badge, Panel } from "@/components/ui";

type Step = StorageMigrationStep & Partial<Pick<StorageMigrationState, "status" | "progress" | "runs">>;
type Target = { clusterId: string; name: string; driver: keyof typeof DRIVER_LABEL; migrations?: Step[] };

const TONE = { pending: "muted", held: "warning", running: "info", done: "safe", failed: "breaking" } as const;
const LABEL = { pending: "not started", held: "held", running: "migrating", done: "done", failed: "failed" } as const;

/** objects rewritten / total as a bar; the total is the agent's estimate until the list is done. */
function ProgressBar({ step }: { step: Step }) {
  const p = step.progress;
  const total = p?.total || step.objects || 0;
  const done = p ? p.migrated + p.gone : 0;
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : step.status === "done" ? 100 : 0;
  const text = p ? progressText(p) : step.objects !== null ? `${step.objects.toLocaleString("en-US")} objects to rewrite` : "object count unknown";
  return (
    <div className="min-w-[12rem] flex-1">
      <div
        role="progressbar"
        aria-label={`${step.crd} on this cluster: ${text}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-1.5 overflow-hidden rounded-full bg-line"
      >
        <span className={`block h-full ${step.status === "failed" ? "bg-break" : step.status === "done" ? "bg-safe" : "bg-info"}`} style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1 text-xs text-muted tabular-nums">
        {text}
        {step.runs && step.runs > 1 ? ` · ${step.runs} runs` : ""}
      </div>
    </div>
  );
}

/**
 * The storage-version migration steps of a plan or a rollout: per cluster, which CRD is rewritten in which version
 * and what is dropped from storedVersions, with live progress on a running rollout. Always with the warning that
 * it can't be undone. Nothing when no target migrates.
 */
export function MigrationSteps({ targets, live = false }: { targets: Target[]; live?: boolean }) {
  const migrating = targets.filter((t) => t.migrations?.length);
  if (!migrating.length) return null;
  const steps = migrating.reduce((n, t) => n + t.migrations!.length, 0);
  return (
    <Panel title={`Storage-version migrations (${steps})`} action={<Badge tone="breaking">irreversible</Badge>} flush>
      <div className="space-y-1.5 border-b border-line px-4 py-3 text-fg-2">
        <p>
          These clusters still store a CRD version this upgrade stops serving. Before the upgrade, each cluster&apos;s agent rewrites every object of that CRD in its current storage version, then
          trims <code className="font-mono">status.storedVersions</code>; only then are the new CRDs applied (Helm, Managed) or the change proposed in Git (Flux, Argo CD). Needs the
          cluster&apos;s &quot;Storage-version migrations&quot; opt-in.
        </p>
        <p className="font-medium text-warn">{STORAGE_MIGRATION_WARNING}</p>
      </div>
      <ul className="divide-y divide-line">
        {migrating.flatMap((t) =>
          t.migrations!.map((m) => (
            <li key={`${t.clusterId}/${m.crd}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
              <div className="min-w-[14rem] flex-[2_1_14rem]">
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/fleet/${t.clusterId}`} className="font-medium hover:text-brass">
                    {t.name}
                  </Link>
                  <span className={`text-xs ${isDirect(t.driver) ? "text-brass" : "text-muted"}`}>{DRIVER_LABEL[t.driver]}</span>
                  {live && m.status && <Badge tone={TONE[m.status]}>{LABEL[m.status]}</Badge>}
                </div>
                <div className="mt-0.5 text-sm">
                  <span className="font-mono">{m.crd}</span>: rewrite as <span className="font-mono">{m.to}</span>, drop <span className="font-mono">{dropped(m).join(", ")}</span> from storedVersions
                </div>
                {live && m.status === "held" && (
                  <Link href={`/fleet/${t.clusterId}?tab=settings`} className="mt-0.5 inline-block text-xs text-brass hover:underline">
                    Turn on storage-version migrations for {t.name}
                  </Link>
                )}
              </div>
              {live ? <ProgressBar step={m} /> : <div className="text-xs text-muted tabular-nums">{m.objects !== null ? `${m.objects.toLocaleString("en-US")} objects` : "object count unknown"}</div>}
            </li>
          )),
        )}
      </ul>
    </Panel>
  );
}
