import type { RolloutDetail } from "@charthouse/contracts";

import type { RolloutButton } from "./action-buttons";

/**
 * The actions this viewer may take on a rollout right now (the rollout page and its slide-in panel). Access comes
 * from the API per rollout (viewerAccess: the role on every target cluster, and the approval rules): without it,
 * Approve and Start/Promote stay visible but disabled, with the reason in their tooltip (whom to ask); the other
 * actions are left out.
 */
export function buttonsFor(r: RolloutDetail, viewer: { id: string | null; canManage: boolean }): RolloutButton[] {
  const fallback = { allowed: viewer.canManage, reason: "Your role doesn't allow this here" };
  const approveAccess = r.viewerAccess?.approve ?? fallback;
  const deliverAccess = r.viewerAccess?.deliver ?? fallback;
  return withAccess(allButtons(r, viewer), approveAccess, deliverAccess);
}

function withAccess(buttons: RolloutButton[], approve: { allowed: boolean; reason: string }, deliver: { allowed: boolean; reason: string }): RolloutButton[] {
  const out: RolloutButton[] = [];
  for (const b of buttons) {
    const access = b.action === "approve" || b.action === "acknowledge" ? approve : deliver;
    if (access.allowed) out.push(b);
    else if (b.action === "approve" || (b.action === "advance" && b.variant === "primary")) out.push({ ...b, disabled: true, title: access.reason, confirm: undefined, soloConfirm: undefined });
  }
  return out;
}

function allButtons(r: RolloutDetail, viewer: { id: string | null }): RolloutButton[] {
  const out: RolloutButton[] = [];
  const drafter = r.createdBy.id === viewer.id;
  const approved = r.approvals.some((a) => a.userId === viewer.id);
  if (r.status === "planned") {
    if (r.severity === "breaking" && !r.acknowledged) {
      out.push({ action: "acknowledge", label: "Acknowledge breaking changes", variant: "danger", confirm: "These CRD changes break existing objects or clients. Acknowledge that you've reviewed them?" });
    }
    const solo = drafter && r.soloApproval.allowed;
    // Single-operator mode, direct-driver plan: password and the cluster names, in an in-page dialog (SoloApprove).
    const soloConfirm = solo ? r.soloApproval.confirm : null;
    out.push({
      action: "approve",
      label: approved ? "Approved" : soloConfirm ? "Approve as single operator" : solo ? "Approve as solo owner" : "Approve",
      variant: "primary",
      disabled: (drafter && !solo) || approved || (r.severity === "breaking" && !r.acknowledged),
      title: drafter && !solo ? (r.soloApproval.reason ?? "You drafted this plan; someone else approves it") : undefined,
      confirm:
        solo && !soloConfirm
          ? `You're the organization's only member, so your approval of your own plan stands in for all ${r.approvalsRequired} required. It's recorded as a solo-owner approval in the rollout and the audit log. Approve?`
          : undefined,
      ...(soloConfirm ? { soloConfirm } : {}),
    });
  }
  if (r.status === "approved") {
    out.push(
      r.kind === "adopt"
        ? { action: "advance", label: "Start: propose the adoption", variant: "primary", confirm: `Start adopting ${r.targets[0]?.release.name ?? "the release"}? GitOps clusters get a pull request (nothing changes until it's merged, and the release itself doesn't change then either); helm/managed clusters just record ownership.` }
        : r.kind === "remove"
        ? { action: "advance", label: "Start: remove from wave 1", variant: "danger", confirm: `Start removing ${r.chart.name}? Wave 1's clusters lose the release once the PR is merged (GitOps) or right away (helm/managed). It can't be undone.` }
        : { action: "advance", label: "Start: deliver wave 1", variant: "primary" },
    );
  }
  if (r.status === "running") {
    const current = r.targets.filter((t) => t.wave === r.currentWave);
    // The wave gate (core/rollout throughGate): healthy, skipped, or an ownership hold. Held clusters block it on every driver.
    const through = current.every((t) => t.status === "healthy" || t.status === "skipped" || (t.status === "held" && t.deliveryRef === "hold:ownership"));
    const last = r.currentWave >= r.waves.length;
    const stuck = current.filter((t) => t.status === "failed" || (t.status === "held" && t.deliveryRef !== "hold:ownership")).length;
    const skippable = current.filter((t) => t.status === "held" && t.deliveryRef !== "hold:ownership");
    if (stuck) out.push({ action: "redeliver", label: `Re-deliver wave ${r.currentWave} (${stuck})`, title: "Deliver again to clusters that are held or failed" });
    if (skippable.length) {
      const names = skippable.map((t) => t.name).join(", ");
      out.push({
        action: `skip:${r.currentWave}`,
        label: `Skip held clusters in wave ${r.currentWave} (${skippable.length})`,
        variant: "danger",
        title: "Let the wave through without its held clusters: they're never delivered, and the rollout ends done with skipped clusters",
        confirm: {
          title: `Skip ${skippable.length === 1 ? "the held cluster" : `${skippable.length} held clusters`} in wave ${r.currentWave}?`,
          body: `${names} won't get this change: ${skippable.length === 1 ? "it stays" : "they stay"} on what ${skippable.length === 1 ? "it runs" : "they run"} now, and any queued command for ${skippable.length === 1 ? "it" : "them"} is cancelled. The wave can then be promoted without ${skippable.length === 1 ? "it" : "them"}, and the rollout ends "done with skipped clusters". Recorded on the rollout and in the audit log under your name. Re-delivering instead keeps ${skippable.length === 1 ? "it" : "them"} in the rollout.`,
          confirmLabel: `Skip ${skippable.length === 1 ? "it" : "them"}`,
        },
      });
    }
    // Adoption step 1 (the prune guard) delivered: re-delivering proposes the move once the agent reports the guard live.
    else if (r.kind === "adopt" && current.some((t) => t.status === "delivered" && t.deliveryRef?.endsWith("/guard")))
      out.push({ action: "redeliver", label: "Propose the move (step 2)", variant: "primary", title: "Proposes the move once the agent reports the prune guard live; until then it says it's waiting" });
    out.push({ action: "pause", label: "Pause" });
    if (!last) {
      out.push({
        action: "advance",
        label: `Promote to wave ${r.currentWave + 1}`,
        variant: r.kind === "remove" ? "danger" : "primary",
        disabled: !through,
        title: through ? undefined : skippable.length ? `Wave ${r.currentWave} has held clusters: re-deliver or skip them first` : `Wave ${r.currentWave} isn't through its gate yet`,
      });
    }
  }
  if (r.status === "paused") out.push({ action: "resume", label: "Resume", variant: "primary" });
  // Revert a delivered wave to each cluster's last known good version (newest wave first): GitOps clusters by PR, direct ones by agent command.
  // A removal can't be reverted (the rollback plan says why).
  if (r.kind !== "remove" && r.kind !== "adopt" && r.kind !== "rollback" && (r.status === "running" || r.status === "paused" || r.status === "aborted")) {
    for (let n = 1; n <= r.currentWave; n++) {
      const isGitOps = (d: string) => d === "flux" || d === "argocd";
      const gitops = r.targets.filter((t) => t.wave === n && isGitOps(t.driver) && t.status !== "pending");
      const direct = r.targets.filter((t) => t.wave === n && !isGitOps(t.driver) && (t.status === "delivered" || t.status === "healthy" || t.status === "failed"));
      if (!gitops.length && !direct.length) continue;
      const parts = [
        gitops.length ? `its ${gitops.length} GitOps clusters go back to their last known good version in a pull request (merging it deploys the revert)` : "",
        direct.length ? `${direct.length} helm/managed clusters get a signed helm command through their agent right away` : "",
      ].filter(Boolean);
      out.unshift({ action: `revert:${n}`, label: `Revert wave ${n}`, variant: "danger", confirm: `Revert wave ${n}? ${parts.join("; ")}. CRDs are never downgraded.` });
    }
  }
  if (r.status !== "done" && r.status !== "aborted") {
    const stay = r.kind === "remove" ? "clusters the release was already removed from stay that way" : r.kind === "adopt" ? "a move already merged stays merged; the release runs as before either way" : r.kind === "rollback" ? "clusters already rolled back stay rolled back" : "clusters already upgraded stay where they are";
    out.unshift({ action: "abort", label: "Abort", variant: "danger", confirm: `Abort this rollout? No new clusters get the change; ${stay}.` });
  }
  return out;
}
