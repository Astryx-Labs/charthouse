import type { ClusterSummary, DriftStatus, Driver, ReleaseHealth } from "@charthouse/contracts";

import { RelativeTime } from "./time";
import { Tooltip } from "./tooltip";
import { Badge } from "./ui";

export const DRIVER_LABEL: Record<Driver, string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };
export const isDirect = (d: Driver) => d === "helm" || d === "managed";

export function DriverBadge({ driver }: { driver: Driver }) {
  return <Badge tone={isDirect(driver) ? "brass" : "muted"}>{DRIVER_LABEL[driver]}</Badge>;
}

export const DRIFT_LABEL: Record<DriftStatus, { label: string; cls: string; hint: string }> = {
  in_sync: { label: "in sync", cls: "text-safe", hint: "Live CRD matches what the running chart version ships" },
  behind: { label: "behind", cls: "text-warn", hint: "Live CRD is an older revision: Helm skipped a CRD upgrade" },
  ahead: { label: "ahead", cls: "text-break", hint: "Live CRD is a newer revision than the chart ships" },
  modified: { label: "modified", cls: "text-break", hint: "Live CRD matches no revision Charthouse has" },
  untracked: { label: "untracked", cls: "text-muted", hint: "No release here ships it in a chart version Charthouse knows" },
};

/** "6 behind · 1 ahead · 30 in sync" (problems first, zeros left out). */
export function DriftChips({ drift }: { drift: ClusterSummary["drift"] }) {
  const order: DriftStatus[] = ["ahead", "modified", "behind", "in_sync", "untracked"];
  const parts = order.filter((k) => drift[k] > 0);
  if (!parts.length) return <span className="text-muted">no CRDs</span>;
  return (
    <span className="flex flex-wrap gap-x-2">
      {parts.map((k) => (
        <Tooltip key={k} label={DRIFT_LABEL[k].hint} side="top" wrap>
          <span className={DRIFT_LABEL[k].cls}>
            {drift[k]} {DRIFT_LABEL[k].label}
          </span>
        </Tooltip>
      ))}
    </span>
  );
}

const NOT_SEEN_MS = 60 * 60 * 1000;

export function LastSeen({ at }: { at: string | null }) {
  if (!at) return <span className="text-warn">never</span>;
  const ms = Date.now() - new Date(at).getTime();
  return <RelativeTime iso={at} className={ms > NOT_SEEN_MS ? "text-warn" : "text-muted"} />;
}

const HEALTH_DOT = { healthy: "bg-safe", progressing: "bg-warn", degraded: "bg-break", unknown: "bg-muted" } as const;

/** A cluster's roll-up health (its worst release): a dot and the word. */
export function HealthDot({ state }: { state: keyof typeof HEALTH_DOT }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden="true" className={`inline-block size-2 rounded-full ${HEALTH_DOT[state]}`} />
      {state}
    </span>
  );
}

const HEALTH_TONE = { healthy: "safe", progressing: "info", degraded: "breaking", unknown: "muted" } as const;

/** core/health verdict; the rules behind it in the tooltip and, when not healthy, underneath. */
export function HealthBadge({ health }: { health: ReleaseHealth }) {
  const why = health.reasons.map((r) => r.message).join("; ");
  const w = health.workloads;
  return (
    <span>
      {why ? (
        <Tooltip label={why} side="top" wrap>
          <span>
            <Badge tone={HEALTH_TONE[health.state]}>{health.state}</Badge>
          </span>
        </Tooltip>
      ) : (
        <Badge tone={HEALTH_TONE[health.state]}>{health.state}</Badge>
      )}
      {w && w.workloads > 0 && (
        <span className="ml-1.5 text-xs text-muted">
          {w.ready}/{w.workloads} ready{w.restarts > 0 && ` · ${w.restarts} restarts`}
        </span>
      )}
      {health.state !== "healthy" && health.state !== "unknown" && <span className="block text-xs text-muted">{health.reasons[0]?.message}</span>}
    </span>
  );
}
