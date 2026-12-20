/**
 * The Issues inbox rules: how bad each derived issue is, how the inbox is
 * ranked, what a snoozed issue's status is now, and the suggested next steps
 * per delivery driver. Pure: the facts come from packages/domain/src/issues.ts.
 *
 * Severity: every kind has a base severity from its facts; an issue touching a
 * production environment (environmentRank ≥ 5: prod, production, live…) is
 * one level worse, capped at critical. Automation failures (image watches,
 * Helm repo sync) touch no cluster and are never bumped.
 */
import type { Driver } from "./lifecycle";
import { environmentRank } from "./rollout";

export const ISSUE_SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];

export const ISSUE_KINDS = ["crd_drift", "rollout_failed", "rollout_paused", "agent_silent", "policy_violation", "command_failed", "automation_failed", "rendered_check", "vulnerability", "exception_expiring", "agent_version_skew", "release_drift", "unsigned_image"] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

export const ISSUE_STATUSES = ["open", "acknowledged", "snoozed"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

/** Production-like environments (same ranking rollouts cut waves by). */
export const isProduction = (environment: string | null): boolean => environment !== null && environmentRank(environment) >= 5;

/** An agent that hasn't reported for this long is silent (matches the fleet's "not seen in 1 hour"). */
export const SILENT_AFTER_MS = 60 * 60 * 1000;
/** Silent this long: the cluster has been unobserved for a day. */
export const LONG_SILENT_MS = 24 * 60 * 60 * 1000;

export type IssueFacts =
  | { kind: "crd_drift"; production: boolean; drift: "behind" | "modified" }
  | { kind: "rollout_failed"; production: boolean; failedTargets: number }
  | { kind: "rollout_paused"; production: boolean; auto: boolean }
  /** silentMs null: the agent never reported. */
  | { kind: "agent_silent"; production: boolean; silentMs: number | null }
  | { kind: "policy_violation"; production: boolean; rule: "blocked" | "not_allowed" | "eol" | "skew" }
  | { kind: "command_failed"; production: boolean; status: "failed" | "expired" }
  | { kind: "automation_failed"; source: "image_watch" | "source_sync" }
  | { kind: "rendered_check"; production: boolean; removedApis: number; conflicts: number; unservedApis: number; missingDependencies: number }
  /** A CVE running in the fleet that is known exploited (CISA KEV) or likely to be (EPSS). fix: a newer imported chart version without it. */
  | { kind: "vulnerability"; production: boolean; kev: boolean; severity: "critical" | "high" | "medium" | "low" | "unknown"; fix: { chart: string; version: string } | null; inCluster: boolean; epss?: number | null }
  /** An accepted misconfiguration (exceptions) that expires within 7 days: then it's failing again and can hold rollouts. */
  | { kind: "exception_expiring"; production: boolean; severity: "critical" | "high" | "medium" | "low" }
  /** The agent is more than one minor version behind the hub (outdated) or newer than it (ahead): core/version. */
  | { kind: "agent_version_skew"; production: boolean; skew: "outdated" | "ahead" }
  /** A release moved away from what Charthouse delivered (core/release-drift); `drift` is its worst drift severity. */
  | { kind: "release_drift"; production: boolean; drift: "breaking" | "warning" | "notice"; driftKinds: string[] }
  /** An image running in an environment whose trust policy requires signatures isn't verified (core/signatures). */
  | { kind: "unsigned_image"; production: boolean; status: "untrusted" | "unsigned" | "not_checked" };

const RANK: Record<IssueSeverity, number> = { critical: 3, high: 2, medium: 1, low: 0 };
const BY_RANK: IssueSeverity[] = ["low", "medium", "high", "critical"];

const bump = (s: IssueSeverity, production: boolean): IssueSeverity => (production ? BY_RANK[Math.min(RANK[s] + 1, 3)]! : s);

function baseSeverity(f: IssueFacts): IssueSeverity {
  switch (f.kind) {
    case "crd_drift":
      // Both mean the next CRD apply changes something Helm won't: behind skips fields the chart needs,
      // modified overwrites a hand edit.
      return "medium";
    case "rollout_failed":
      return "high";
    case "rollout_paused":
      // Auto-paused: a failure budget was hit. Paused by a person: on purpose, but it holds the fleet slice.
      return f.auto ? "high" : "low";
    case "agent_silent":
      if (f.silentMs === null) return "low";
      return f.silentMs >= LONG_SILENT_MS ? "high" : "medium";
    case "policy_violation":
      return f.rule === "blocked" || f.rule === "eol" ? "high" : f.rule === "not_allowed" ? "medium" : "low";
    case "command_failed":
      return f.status === "failed" ? "high" : "medium";
    case "automation_failed":
      return "medium";
    case "rendered_check":
      return f.removedApis > 0 || f.conflicts > 0 ? "high" : "medium";
    case "vulnerability":
      // Known exploited is the worst thing in the inbox wherever it runs; likely-exploited ranks by the CVE's own severity.
      if (f.kev) return "high";
      return f.severity === "critical" ? "high" : "medium";
    case "exception_expiring":
      // A heads-up, not a breakage: medium for High and critical findings, low otherwise (production bumps it).
      return f.severity === "critical" || f.severity === "high" ? "medium" : "low";
    case "release_drift":
      // Breaking (a version nobody delivered, a Git edit that moves the chart) is high; edits medium; paused low.
      return f.drift === "breaking" ? "high" : f.drift === "warning" ? "medium" : "low";
    case "unsigned_image":
      // Running in a Require environment without a trusted signature: high (critical in production via the bump); not checked is medium.
      return f.status === "not_checked" ? "medium" : "high";
    case "agent_version_skew":
      // Reports still arrive; fields the other side doesn't know are dropped or missing. Low (medium in production).
      return "low";
  }
}

/** How bad an issue is (see the module comment for the rule). */
export function issueSeverity(f: IssueFacts): IssueSeverity {
  const base = baseSeverity(f);
  return f.kind === "automation_failed" ? base : bump(base, f.production);
}

/**
 * Why a vulnerability issue ranks above the scanner's own severity for the CVE (the inbox ranks by
 * exploitability, the scanner by impact): "KEV" (known exploited), "EPSS 73%" (likely exploited),
 * "production" (touches a production environment). Empty when the issue's priority is no higher than the
 * scanner's severity, and for other kinds. The ranking itself is issueSeverity's.
 */
export function priorityRaisedBy(f: IssueFacts): string[] {
  if (f.kind !== "vulnerability") return [];
  const scanner = f.severity === "unknown" ? "low" : f.severity;
  const base = baseSeverity(f);
  const final = issueSeverity(f);
  const out: string[] = [];
  if (RANK[base] > RANK[scanner]) out.push(f.kev ? "KEV" : f.epss != null ? `EPSS ${Math.round(f.epss * 100)}%` : "likely exploited");
  if (RANK[final] > RANK[base] && RANK[final] > RANK[scanner]) out.push("production");
  return out;
}

/**
 * The triage status in force now: a snooze that has run out is open again.
 * No stored state: open.
 */
export function effectiveStatus(state: { status: IssueStatus; snoozedUntil: Date | string | null } | null | undefined, now: Date): IssueStatus {
  if (!state) return "open";
  if (state.status !== "snoozed") return state.status;
  if (!state.snoozedUntil) return "open";
  return new Date(state.snoozedUntil).getTime() > now.getTime() ? "snoozed" : "open";
}

export type RankableIssue = { key: string; severity: IssueSeverity; status: IssueStatus; clusters: number; firstSeenAt: Date | string };

const STATUS_RANK: Record<IssueStatus, number> = { open: 0, acknowledged: 1, snoozed: 2 };

/**
 * Inbox order: worst severity first; within a severity, open before
 * acknowledged before snoozed (someone is already on it); then the issue that
 * touches more clusters; then the one broken longest; then by key, so the
 * order is stable.
 */
export function compareIssues(a: RankableIssue, b: RankableIssue): number {
  return (
    RANK[b.severity] - RANK[a.severity] ||
    STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
    b.clusters - a.clusters ||
    new Date(a.firstSeenAt).getTime() - new Date(b.firstSeenAt).getTime() ||
    a.key.localeCompare(b.key)
  );
}

export const rankIssues = <T extends RankableIssue>(issues: T[]): T[] => [...issues].sort(compareIssues);

// ---------------------------------------------------------------------------
// Suggested next steps

const isGitOps = (d: Driver) => d === "flux" || d === "argocd";
const isDirect = (d: Driver) => d === "helm" || d === "managed";

export type NextSteps = { steps: string[]; irreversible: string | null };

const GITOPS_DELIVERY = "GitOps clusters (Flux, Argo CD): Charthouse proposes the change on a branch and opens a PR; merging it is the deploy.";
const DIRECT_DELIVERY = "Helm/managed clusters: needs an approved plan; Charthouse then sends a signed, single-use command the cluster's agent verifies before applying (direct apply must be opted into).";
const CRD_ROLLBACK = "helm rollback doesn't revert CRDs: once a CRD change is applied it can't be rolled back by Helm.";

/** One delivery line per kind of driver among the affected clusters. */
function delivery(drivers: Driver[]): string[] {
  const out: string[] = [];
  if (drivers.some(isGitOps)) out.push(GITOPS_DELIVERY);
  if (drivers.some(isDirect)) out.push(DIRECT_DELIVERY);
  return out;
}

/** What to do about an issue, given the drivers of the clusters it touches. */
export function nextSteps(f: IssueFacts, drivers: Driver[]): NextSteps {
  const ds = [...new Set(drivers)];
  switch (f.kind) {
    case "crd_drift":
      if (f.drift === "behind") {
        return {
          steps: [
            "Open the CRD and compare the live spec with the revision the running chart version ships.",
            "Plan a rollout (or re-deliver the current version) so the chart's CRDs are applied; Helm skipped this CRD upgrade.",
            ...delivery(ds),
            ...(ds.some(isDirect) ? ["Applying CRDs through the agent needs the cluster's separate CRD apply opt-in (cluster-scoped rights on customresourcedefinitions)."] : []),
          ],
          irreversible: CRD_ROLLBACK,
        };
      }
      return {
        steps: [
          "Open the CRD and compare the live spec with the chart's revisions: it matches none of them.",
          "Find who edited it (kubectl, another chart, an operator) and decide whether the edit belongs in the chart.",
          "Re-applying the chart's CRD restores it; plan that as a rollout.",
          ...delivery(ds),
        ],
        irreversible: "Re-applying the chart's CRD overwrites the live edits; they can't be recovered afterwards.",
      };
    case "rollout_failed":
      return {
        steps: [
          "Open the rollout and check the failed clusters' release health (crash loops, image pulls).",
          "Fix the cause, then re-deliver the wave, or revert it to the last known good version.",
          ...(ds.some(isGitOps) ? ["GitOps clusters: a revert is proposed as a PR to the last known good version."] : []),
          ...(ds.some(isDirect) ? ["Helm/managed clusters: a revert queues a signed helm rollback for the agent (needs the same approvals)."] : []),
        ],
        irreversible: CRD_ROLLBACK,
      };
    case "rollout_paused":
      return {
        steps: f.auto
          ? ["The failure budget paused this rollout: check the failed clusters before anything else.", "Resume once healthy, revert the wave, or abort the rollout.", ...delivery(ds)]
          : ["Someone paused this rollout. Check its timeline for why.", "Resume it when ready, or abort it so the clusters stop waiting on it."],
        irreversible: null,
      };
    case "agent_silent":
      return {
        steps: [
          f.silentMs === null ? "Install the agent with the cluster's token (Fleet → cluster → agent install)." : "Check the charthouse agent pod in the cluster: logs, restarts, network egress to Charthouse.",
          "If the token was lost or leaked, rotate it from the cluster page and redeploy the agent.",
          ...(ds.some(isGitOps) ? ["GitOps changes still merge without the agent, but Charthouse can't see health or drift until it reports."] : []),
          ...(ds.some(isDirect) ? ["Direct deliveries to this cluster wait: signed commands are only leased by a reporting agent, and queued ones expire after 24 hours."] : []),
        ],
        irreversible: null,
      };
    case "policy_violation":
      return {
        steps: [
          "Open the chart's policy to see the newest version it approves.",
          "Plan a rollout to that version for the affected clusters.",
          ...delivery(ds),
          ...(f.rule === "skew" ? ["Upgrade through intermediate versions if the CRD upgrade path needs it."] : []),
        ],
        irreversible: null,
      };
    case "command_failed":
      return {
        steps: [
          "Open the cluster's command log for the agent's error.",
          f.status === "expired" ? "The agent didn't pick the command up in time: check it's reporting, then re-deliver from the rollout." : "Fix the cause, then re-deliver from the rollout: a new signed command is issued (commands are single use).",
          "Direct drivers have no Git review: re-delivery needs the rollout's approvals as before.",
        ],
        irreversible: CRD_ROLLBACK,
      };
    case "automation_failed":
      return {
        steps:
          f.source === "image_watch"
            ? ["Open the chart's image watches and read the last failure.", "Check the registry's credentials secret (credentialsRef) and the repository path, then check now."]
            : ["Open Settings → Automation and read the source's last error.", "Check the Helm repo URL is reachable from Charthouse, then let the next sync run."],
        irreversible: null,
      };
    case "rendered_check":
      return {
        steps: [
          ...(f.removedApis > 0 ? ["Update the chart's templates to the replacement API versions; the cluster's Kubernetes no longer serves them."] : []),
          ...(f.conflicts > 0 ? ["Another release renders the same object: decide which release owns it and remove it from the other."] : []),
          ...(f.unservedApis > 0 ? ["The agent reports API versions the chart needs aren't served: install the operator or CRDs that serve them."] : []),
          ...(f.missingDependencies > 0 ? ["Roll out the chart that ships the missing CRDs first."] : []),
          "The cluster is held out of the rollout until the check passes; re-plan after fixing.",
        ],
        irreversible: null,
      };
    case "vulnerability":
      return {
        steps: [
          ...(f.fix
            ? [`Plan a rollout of ${f.fix.chart} ${f.fix.version}: it's the smallest imported upgrade without this CVE.`, ...delivery(ds)]
            : ["No imported chart version fixes it yet: import a newer version, or watch the image so a patched tag builds one."]),
          ...(f.inCluster ? ["Some findings come from workloads Charthouse doesn't manage (in-cluster reports): import their chart or patch them at the source."] : []),
          "If the vulnerable code isn't reachable in your setup, mark it not affected with a reason (kept in the audit log).",
          ...(f.production && f.kev ? ["The production vulnerability policy can block new rollouts of affected versions until it's fixed or excepted."] : []),
        ],
        irreversible: f.fix ? CRD_ROLLBACK : null,
      };
    case "exception_expiring":
      return {
        steps: [
          "Fix the finding (the misconfiguration's panel says where the fix lives), and the acceptance closes itself.",
          "Or renew it: the reason is asked again, and High or critical findings in production need a second owner or admin again.",
          "Or revoke it if it's no longer needed: the finding counts as failing again right away.",
          ...(f.production ? ["Once it expires, a production scan policy that holds critical or high misconfigurations holds the next rollout of this chart."] : []),
        ],
        irreversible: null,
      };
    case "release_drift":
      return {
        steps: [
          "Open it on the Drift page and review what moved: delivered vs live, and the timeline.",
          "Restore what Charthouse delivered (a rollout through the usual approvals; it overwrites the hand-made change), accept the live state as the new baseline, or snooze it with a reason.",
          ...delivery(ds),
          ...(f.driftKinds.includes("paused") ? ["Paused or out of sync: resume the HelmRelease, sync the Application, or resolve the stuck Helm operation first; nothing Charthouse delivers lands until then."] : []),
        ],
        irreversible: f.driftKinds.includes("version") ? CRD_ROLLBACK : null,
      };
    case "unsigned_image":
      return {
        steps: [
          f.status === "not_checked"
            ? "Re-check it from the image panel: the scanner couldn't verify it (registry credentials, the scanner, or its trust root)."
            : f.status === "untrusted"
              ? "It's signed, but by nobody the trust policy trusts: add that signer in Settings › Supply chain › Signatures if it should be, or rebuild the image with a trusted signer."
              : "Sign the image (cosign) in its build, or move the release to a signed image.",
          "Until then, new rollouts of it into this environment are blocked; a signature exception (reason, expiry, a second person approves it) lets one digest through.",
          ...delivery(ds),
        ],
        irreversible: null,
      };
    case "agent_version_skew":
      return {
        steps: [
          f.skew === "outdated"
            ? "Bump the agent image in the cluster's GitOps repo (or its manifest) to the hub's release tag (ghcr.io/…/charthouse:vX.Y.Z-agent); Flux image automation can track -agent tags."
            : "The agent is newer than the hub: upgrade Charthouse to that release, or pin the agent image back to the hub's tag.",
          "Agents upgrade by their image only: the token, RBAC and opt-ins stay as they are.",
          ...(ds.some(isDirect) ? ["Helm/managed clusters: let queued signed commands finish (or expire) before restarting the agent."] : []),
        ],
        irreversible: null,
      };
  }
}
