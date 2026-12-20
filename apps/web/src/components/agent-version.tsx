import { versionSkew, type SkewStatus } from "@charthouse/core/version";

import { Badge } from "./ui";

const LABEL: Partial<Record<SkewStatus, string>> = { outdated: "outdated", ahead: "newer than hub" };

/**
 * A warning badge when an agent's version is too far from the hub's (core/version: more than one minor
 * behind, or newer). Nothing otherwise, including dev builds and an unknown hub version.
 */
export function AgentSkewBadge({ version, hub, prefix }: { version: string | null | undefined; hub: string | null | undefined; prefix?: string }) {
  const skew = versionSkew(version, hub);
  if (!skew.flagged) return null;
  return (
    <Badge tone="warning">
      {prefix ? `${prefix} ${LABEL[skew.status]}` : LABEL[skew.status]}
      <span className="sr-only">: {skew.message}</span>
    </Badge>
  );
}

/** The agent's version with its skew badge, and the skew explained when `detail` is set. */
export function AgentVersion({ version, hub, detail = false }: { version: string | null | undefined; hub: string | null | undefined; detail?: boolean }) {
  const skew = versionSkew(version, hub);
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className="font-mono text-xs">{version}</span>
      <AgentSkewBadge version={version} hub={hub} />
      {detail && skew.flagged && <span className="basis-full text-xs text-warn">{skew.message}</span>}
      {detail && !skew.flagged && hub && skew.status !== "unknown" && <span className="text-xs text-muted">hub {hub}</span>}
    </span>
  );
}
