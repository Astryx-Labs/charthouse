import { describe, expect, test } from "bun:test";

import { applicableSteps, choiceDefaults, nextStepsSentence, notNeededBecause, setupProgressOf, SETUP_STEP_IDS, type SetupChoices, type SetupStep } from "./setup-steps";

const choices = (drivers: SetupChoices["drivers"], extra: Partial<SetupChoices> = {}): SetupChoices => ({ drivers, teamSize: "solo", chartSecrets: false, authoring: false, ...extra });
const none = Object.fromEntries(SETUP_STEP_IDS.map((s) => [s, false])) as Record<SetupStep, boolean>;

describe("applicable setup steps per driver set", () => {
  test("Flux only: Git and repo, no signing key", () => {
    expect(applicableSteps(choices(["flux"]))).toEqual(["owner", "delivery", "git", "repo", "cluster", "agent", "existing"]);
  });
  test("Argo CD only: the same as Flux", () => {
    expect(applicableSteps(choices(["argocd"]))).toEqual(applicableSteps(choices(["flux"])));
  });
  test("Helm only: signing key, no Git", () => {
    expect(applicableSteps(choices(["helm"]))).toEqual(["owner", "delivery", "signing", "cluster", "agent", "existing"]);
  });
  test("managed only: the same as Helm", () => {
    expect(applicableSteps(choices(["managed"]))).toEqual(applicableSteps(choices(["helm"])));
  });
  test("all four, with secrets and authoring: every step", () => {
    expect(applicableSteps(choices(["flux", "argocd", "helm", "managed"], { chartSecrets: true, authoring: true }))).toEqual([...SETUP_STEP_IDS]);
  });
  test("nothing chosen yet: driver steps undecided (shown), secrets and publishing not", () => {
    expect(applicableSteps(choices([]))).toEqual(["owner", "delivery", "git", "repo", "signing", "cluster", "agent", "existing"]);
  });
  test("not needed, with the reason", () => {
    expect(notNeededBecause("git", choices(["helm"]))).toBe("Only for Flux or Argo CD");
    expect(notNeededBecause("signing", choices(["flux"]))).toBe("Only for Helm or managed");
    expect(notNeededBecause("publishing", choices(["flux"]))).toBe("Only for authored charts");
    expect(notNeededBecause("cluster", choices(["flux"]))).toBeNull();
  });
});

describe("progress", () => {
  test("Helm only completes without Git or a repo", () => {
    const done = { ...none, owner: true, delivery: true, signing: true, cluster: true, agent: true };
    const p = setupProgressOf(choices(["helm"]), done, new Set());
    expect(p.complete).toBe(true);
    expect(p.steps.find((s) => s.id === "git")!.state).toBe("not_needed");
    expect(p.current).toBe("existing");
  });
  test("Flux needs the repo; skipped counts, existing releases never block", () => {
    const done = { ...none, owner: true, delivery: true, git: true, cluster: true, agent: true };
    expect(setupProgressOf(choices(["flux"]), done, new Set()).current).toBe("repo");
    expect(setupProgressOf(choices(["flux"]), done, new Set()).complete).toBe(false);
    expect(setupProgressOf(choices(["flux"]), done, new Set(["repo"])).complete).toBe(true);
  });
  test("chart secrets and publishing are required only when chosen", () => {
    const done = { ...none, owner: true, delivery: true, signing: true, cluster: true, agent: true };
    expect(setupProgressOf(choices(["helm"], { chartSecrets: true }), done, new Set()).current).toBe("secrets");
    expect(setupProgressOf(choices(["helm"], { authoring: true }), { ...done }, new Set()).current).toBe("publishing");
  });
});

describe("defaults from choices", () => {
  test("just me + a direct driver offers single-operator mode; organization hides the wizard once chosen", () => {
    expect(choiceDefaults(choices(["helm"])).offerSingleOperator).toBe(true);
    expect(choiceDefaults(choices(["flux"])).offerSingleOperator).toBe(false);
    expect(choiceDefaults(choices(["managed"], { teamSize: "team" })).offerSingleOperator).toBe(false);
    expect(choiceDefaults(choices(["flux"], { teamSize: "organization" })).wizardHidden).toBe(true);
    expect(choiceDefaults(choices([], { teamSize: "organization" })).wizardHidden).toBe(false);
  });
  test("the next-steps sentence", () => {
    expect(nextStepsSentence(choices(["flux"]))).toBe("With Flux, the next steps are: Git provider → repo → cluster → agent → existing releases. Signing key, chart secrets and publishing are not needed now.");
    expect(nextStepsSentence(choices(["helm"], { chartSecrets: true, authoring: true }))).toBe("With Helm, the next steps are: signing key → cluster → agent → existing releases → chart secrets → publishing. Git provider and repo are not needed now.");
  });
});
