import { Tooltip } from "@/components/tooltip";
import { Button } from "@/components/ui";

/** Where "Roll back to <version>…" goes: the rollback plan of a done rollout, for one cluster or all of its clusters. */
export const rollbackHref = (ref: string, clusterId?: string) => `/rollouts/rollback?${new URLSearchParams({ ref, ...(clusterId ? { cluster: clusterId } : {}) })}`;

/**
 * "Roll back to <version>…": opens the rollback plan (nothing is saved until it's confirmed there). When it
 * isn't available the button is shown disabled with the reason in our tooltip (and in its accessible name).
 */
export function RollbackLink({ href, toVersion, available, reason }: { href: string | null; toVersion: string | null; available: boolean; reason: string }) {
  if (available && href) {
    return (
      <Button href={href} variant="danger">
        Roll back{toVersion ? ` to ${toVersion}` : ""}…
      </Button>
    );
  }
  return (
    <Tooltip fromServer label={reason} side="bottom" wrap>
      <span className="inline-flex" tabIndex={0} aria-label={`Roll back: not available. ${reason}`}>
        <Button disabled>Roll back…</Button>
      </span>
    </Tooltip>
  );
}
