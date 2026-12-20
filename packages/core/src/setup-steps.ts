/**
 * Which setup wizard steps apply, from the organization's delivery choices.
 * The four drivers are equal: each brings exactly the steps it needs.
 *
 *   owner       always
 *   delivery    always: drivers, team size, chart secrets, authoring
 *   git, repo   Flux or Argo CD (delivery is a pull request)
 *   signing     Helm or managed (the agent runs signed commands)
 *   cluster     always (driver-specific fields)
 *   agent       always (the generated install)
 *   existing    always, optional: releases already running, adopt or leave
 *   secrets     only when charts use secrets (SOPS / External Secrets)
 *   publishing  only when charts are authored in Charthouse (OCI registry)
 *
 * A step that doesn't apply is "not needed" (never "skipped") and stays
 * reachable from Settings. An organization ("organization" team size) sees
 * the wizard only up to the delivery choice; after that, Settings › Setup
 * shows the same steps as health checks.
 */
export type SetupDriver = "flux" | "argocd" | "helm" | "managed";
export type TeamSize = "solo" | "team" | "organization";

export const SETUP_STEP_IDS = ["owner", "delivery", "git", "repo", "signing", "cluster", "agent", "existing", "secrets", "publishing"] as const;
export type SetupStep = (typeof SETUP_STEP_IDS)[number];

export type SetupChoices = { drivers: readonly SetupDriver[]; teamSize: TeamSize | null; chartSecrets: boolean; authoring: boolean };

export const GITOPS_DRIVERS: readonly SetupDriver[] = ["flux", "argocd"];
export const DIRECT_DRIVERS: readonly SetupDriver[] = ["helm", "managed"];

export const usesGitops = (drivers: readonly SetupDriver[]) => drivers.some((d) => GITOPS_DRIVERS.includes(d));
export const usesDirect = (drivers: readonly SetupDriver[]) => drivers.some((d) => DIRECT_DRIVERS.includes(d));

/** Never required to finish setup. */
const OPTIONAL = new Set<SetupStep>(["existing"]);

/** Whether a step applies to these choices. Before any driver is chosen, every driver-dependent step is undecided (applies). */
export function stepApplies(step: SetupStep, choices: SetupChoices): boolean {
  const undecided = choices.drivers.length === 0;
  switch (step) {
    case "git":
    case "repo":
      return undecided || usesGitops(choices.drivers);
    case "signing":
      return undecided || usesDirect(choices.drivers);
    case "secrets":
      return choices.chartSecrets;
    case "publishing":
      return choices.authoring;
    default:
      return true;
  }
}

export const stepOptional = (step: SetupStep) => OPTIONAL.has(step);

/** The steps that apply, in wizard order. */
export function applicableSteps(choices: SetupChoices): SetupStep[] {
  return SETUP_STEP_IDS.filter((s) => stepApplies(s, choices));
}

/** Why a step isn't needed, for the rail ("Flux, Argo CD"; "Helm, managed"). Null when it applies. */
export function notNeededBecause(step: SetupStep, choices: SetupChoices): string | null {
  if (stepApplies(step, choices)) return null;
  if (step === "git" || step === "repo") return "Only for Flux or Argo CD";
  if (step === "signing") return "Only for Helm or managed";
  if (step === "secrets") return "Only if charts use secrets";
  if (step === "publishing") return "Only for authored charts";
  return null;
}

export type StepState = "done" | "skipped" | "todo" | "not_needed";

/**
 * Step states and completion. `done` holds what real data says per step; `skipped` the steps skipped on purpose.
 * Complete: every applicable, required step is done or skipped.
 */
export function setupProgressOf(choices: SetupChoices, done: Record<SetupStep, boolean>, skipped: ReadonlySet<string>) {
  const steps = SETUP_STEP_IDS.map((id) => {
    const applies = stepApplies(id, choices);
    const state: StepState = !applies ? "not_needed" : done[id] ? "done" : skipped.has(id) ? "skipped" : "todo";
    return { id, state, applies, optional: stepOptional(id) };
  });
  const complete = steps.every((s) => s.state !== "todo" || s.optional);
  const current = steps.find((s) => s.state === "todo" && !s.optional)?.id ?? steps.find((s) => s.state === "todo")?.id ?? "existing";
  return { steps, complete, current };
}

/** The 3-stage template, offered as an opt-in (environments are otherwise created from the clusters registered). */
export const ENVIRONMENT_TEMPLATE = ["dev", "staging", "prod"] as const;

/** Defaults the choices drive: "just me" with a direct driver offers single-operator mode; an organization hides the wizard. */
export function choiceDefaults(choices: SetupChoices) {
  return {
    offerSingleOperator: choices.teamSize === "solo" && usesDirect(choices.drivers),
    wizardHidden: choices.teamSize === "organization" && choices.drivers.length > 0,
  };
}

/** One line for the delivery step: what comes next with these choices. */
export function nextStepsSentence(choices: SetupChoices): string {
  if (!choices.drivers.length) return "Pick at least one driver. Setup then asks only what it needs.";
  const label: Record<SetupStep, string> = { owner: "owner", delivery: "delivery", git: "Git provider", repo: "repo", signing: "signing key", cluster: "cluster", agent: "agent", existing: "existing releases", secrets: "chart secrets", publishing: "publishing" };
  const next = applicableSteps(choices).filter((s) => s !== "owner" && s !== "delivery").map((s) => label[s]);
  const notNeeded = SETUP_STEP_IDS.filter((s) => !stepApplies(s, choices)).map((s) => label[s]);
  const names = choices.drivers.map((d) => DRIVER_LABEL[d]).join(", ");
  const head = `With ${names}, the next steps are: ${next.join(" → ")}.`;
  if (!notNeeded.length) return head;
  const list = notNeeded.length === 1 ? notNeeded[0]! : `${notNeeded.slice(0, -1).join(", ")} and ${notNeeded.at(-1)}`;
  return `${head} ${list.charAt(0).toUpperCase()}${list.slice(1)} ${notNeeded.length === 1 ? "is" : "are"} not needed now.`;
}

export const DRIVER_LABEL: Record<SetupDriver, string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Agent-managed" };
