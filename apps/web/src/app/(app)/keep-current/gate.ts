import type { KeepCurrentEnvironment } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";

const bake = (m: number) => (m === 0 ? "no bake" : m % 60 === 0 ? `bake ${m / 60} h` : `bake ${m} min`);

/** The gate a keep-current rollout meets in an environment (Settings → Environments). Server- and client-safe. */
export function gateText(env: KeepCurrentEnvironment | undefined): string {
  if (!env) return "not in the pipeline: default approvals, no bake";
  const approvals = env.approvalsRequired === null ? "default approvals (1, 2 if breaking)" : env.approvalsRequired === 0 ? "no approvals (Propose still waits for one)" : plural(env.approvalsRequired, "approval");
  return [approvals, bake(env.bakeMinutes), env.freeze ? `frozen until ${env.freeze.endsAt.slice(0, 16).replace("T", " ")}` : null, env.autoMergeKeepCurrent ? "auto-merges its Flux PRs" : null].filter(Boolean).join(" · ");
}
