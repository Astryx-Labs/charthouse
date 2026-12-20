import type { CommandSummary } from "@charthouse/contracts";
import { progressText } from "@charthouse/core/storage-migration";
import Link from "next/link";

import { RelativeTime } from "@/components/time";
import { Badge } from "@/components/ui";

export const COMMAND_TONE = { queued: "muted", leased: "info", succeeded: "safe", failed: "breaking", expired: "warning", cancelled: "muted" } as const;

const when = (iso: string | null) => (iso ? <RelativeTime iso={iso} /> : "—");

/** Agent commands with their status and, once run, the agent's exit code and (redacted) output tails. */
export function CommandList({ commands, showCluster = false, showRollout = false }: { commands: CommandSummary[]; showCluster?: boolean; showRollout?: boolean }) {
  if (!commands.length) return <p className="p-4 text-muted">No commands.</p>;
  return (
    <ul className="divide-y divide-line">
      {commands.map((c) => (
        <li key={c.id} className="space-y-1.5 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={COMMAND_TONE[c.status]}>{c.status}</Badge>
            <span className="font-mono text-xs text-fg-2">{c.kind}</span>
            <span className="min-w-0 flex-1">{c.summary}</span>
            {c.purpose === "revert" && <Badge tone="warning">revert</Badge>}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted">
            {showCluster && (
              <Link href={`/fleet/${c.clusterId}`} className="hover:text-brass">
                {c.cluster}
              </Link>
            )}
            {showRollout && c.rollout && (
              <Link href={`/rollouts/${c.rollout}`} className="hover:text-brass">
                {c.rollout}
              </Link>
            )}
            <span>queued {when(c.createdAt)} by {c.createdBy}</span>
            {c.leasedAt && <span>signed and leased {when(c.leasedAt)}</span>}
            {c.finishedAt && <span>finished {when(c.finishedAt)}</span>}
            {c.result?.exitCode !== null && c.result?.exitCode !== undefined && <span>exit {c.result.exitCode}</span>}
            {c.result?.durationMs !== null && c.result?.durationMs !== undefined && <span>{(c.result.durationMs / 1000).toFixed(1)} s</span>}
            {c.progress && <span className="tabular-nums">{progressText(c.progress)}</span>}
            {c.payloadSha256 && <span className="font-mono" title="sha256 of the signed payload">payload {c.payloadSha256.slice(0, 12)}…</span>}
          </div>
          {c.result?.message && <p className={c.result.outcome === "succeeded" ? "text-fg-2" : "text-break"}>{c.result.message}</p>}
          {c.result && (c.result.stdoutTail || c.result.stderrTail) && (
            <details className="text-xs">
              <summary className="cursor-pointer text-brass">Output (last 4 KiB, secrets masked)</summary>
              {c.result.stdoutTail && <pre className="mt-1.5 max-h-72 overflow-auto rounded-md bg-ink px-3 py-2 font-mono leading-relaxed text-fg-2 whitespace-pre-wrap">{c.result.stdoutTail}</pre>}
              {c.result.stderrTail && <pre className="mt-1.5 max-h-72 overflow-auto rounded-md bg-ink px-3 py-2 font-mono leading-relaxed text-break whitespace-pre-wrap">{c.result.stderrTail}</pre>}
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}
