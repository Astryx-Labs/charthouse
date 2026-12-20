import type { SetupStatus, SetupStepId } from "@charthouse/contracts";

/** The wizard's steps, with the settings page each one also lives on. Which apply comes from the delivery choices. */
export const STEPS: { id: SetupStepId; title: string; subtitle: string; settings: { href: string; label: string } }[] = [
  { id: "owner", title: "Owner", subtitle: "You, and your organization", settings: { href: "/settings/members", label: "Members" } },
  { id: "delivery", title: "How you deliver", subtitle: "Drivers and who uses it", settings: { href: "/setup?step=delivery", label: "Setup → How you deliver" } },
  { id: "git", title: "Git provider", subtitle: "Flux, Argo CD", settings: { href: "/settings/gitops", label: "GitOps repos" } },
  { id: "repo", title: "GitOps repo", subtitle: "Flux, Argo CD", settings: { href: "/settings/gitops", label: "GitOps repos" } },
  { id: "signing", title: "Signing key", subtitle: "Helm, managed", settings: { href: "/fleet", label: "Clusters → a Helm or managed cluster" } },
  { id: "cluster", title: "First cluster", subtitle: "Driver-specific settings", settings: { href: "/fleet/new", label: "Clusters → Register" } },
  { id: "agent", title: "Agent", subtitle: "One generated install", settings: { href: "/fleet", label: "Clusters" } },
  { id: "existing", title: "Existing releases", subtitle: "Adopt or leave as is", settings: { href: "/fleet", label: "Clusters → a cluster's releases" } },
  { id: "secrets", title: "Chart secrets", subtitle: "SOPS or External Secrets", settings: { href: "/settings/secrets", label: "Secrets" } },
  { id: "publishing", title: "Publishing", subtitle: "OCI registry for authored charts", settings: { href: "/settings/registries", label: "Registries" } },
];

export const stepIndex = (id: SetupStepId) => STEPS.findIndex((s) => s.id === id);

export function isStepId(v: unknown): v is SetupStepId {
  return typeof v === "string" && STEPS.some((s) => s.id === v);
}

/** The steps that apply (not "not needed"), in order. */
export function applicableIds(status: SetupStatus): SetupStepId[] {
  return STEPS.map((s) => s.id).filter((id) => status.steps.find((x) => x.id === id)?.state !== "not_needed");
}

/** The applicable step before / after this one (a not-needed step is skipped over). */
export function neighbours(status: SetupStatus, id: SetupStepId): { prev: SetupStepId | null; next: SetupStepId | null } {
  const ids = applicableIds(status);
  const i = ids.indexOf(id);
  if (i < 0) {
    // On a not-needed step: the nearest applicable ones around it.
    const at = stepIndex(id);
    return { prev: [...ids].reverse().find((x) => stepIndex(x) < at) ?? null, next: ids.find((x) => stepIndex(x) > at) ?? null };
  }
  return { prev: ids[i - 1] ?? null, next: ids[i + 1] ?? null };
}
