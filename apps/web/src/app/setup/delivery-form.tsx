"use client";

import { nextStepsSentence, usesDirect, usesGitops, type SetupDriver, type TeamSize } from "@charthouse/core/setup-steps";
import { useActionState, useState } from "react";

import { saveChoices, type ActionState } from "./actions";
import { AsideCard, StepLayout } from "./frame";
import { primaryBtn } from "./styles";

const DRIVERS: { id: SetupDriver; label: string; what: string; needs: string }[] = [
  { id: "flux", label: "Flux", what: "Charthouse opens pull requests to your GitOps repo; Flux applies them.", needs: "Needs: Git provider, repo, read-only agent." },
  { id: "argocd", label: "Argo CD", what: "Pull requests to your repo; Argo CD syncs Applications.", needs: "Needs: Git provider, repo, Argo CD project and destination, read-only agent." },
  { id: "helm", label: "Helm (direct)", what: "The agent runs signed helm commands in the cluster. No Git needed.", needs: "Needs: signing key, per-cluster opt-in, agent with namespace access." },
  {
    id: "managed",
    label: "Agent-managed",
    what: "Delivers like Helm today (signed helm commands run by the agent), with the agent reporting workload health after each change.",
    needs: "Needs: the same as Helm.",
  },
];

const TEAMS: { id: TeamSize; label: string; what: (direct: boolean) => string }[] = [
  { id: "solo", label: "Just me", what: (direct) => (direct ? "Sensible approvals for one person; for Helm or managed, single-operator mode (you approve your own plans after re-entering your password)." : "Sensible approvals for one person.") },
  { id: "team", label: "A team", what: () => "Invite people next; approvals per environment." },
  { id: "organization", label: "An organization", what: () => "SSO, roles per team, scoped tokens; setup moves to Settings with health checks." },
];

/** "Have these ready", for what was picked. */
function ReadyList({ drivers, chartSecrets, authoring }: { drivers: SetupDriver[]; chartSecrets: boolean; authoring: boolean }) {
  const items: string[] = ["kubectl access to the cluster you'll connect first (to apply the generated agent install)"];
  if (usesGitops(drivers)) items.push("Owner rights on the Git org or account that holds your GitOps repo");
  if (drivers.includes("argocd")) items.push("The Argo CD namespace and AppProject Charthouse should use");
  if (usesDirect(drivers)) items.push("Write access to a secret store for the command-signing key (Helm, managed)", "The namespaces Charthouse may deploy to");
  if (chartSecrets) items.push("Your age public key or External Secrets store name (never a private key)");
  if (authoring) items.push("An OCI registry and a secret with its push credentials");
  return (
    <ul className="list-disc space-y-1 pl-4">
      {items.map((i) => (
        <li key={i}>{i}</li>
      ))}
    </ul>
  );
}

/** Step 2: the drivers (multi-select), team size, and what charts need. The rest of setup asks only what these need. */
export function DeliveryForm({ initial, hasEnvironments }: { initial: { drivers: SetupDriver[]; teamSize: TeamSize | null; chartSecrets: boolean; authoring: boolean }; hasEnvironments: boolean }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(saveChoices, { error: null });
  const [drivers, setDrivers] = useState<SetupDriver[]>(initial.drivers.length ? initial.drivers : ["flux"]);
  const [team, setTeam] = useState<TeamSize>(initial.teamSize ?? "solo");
  const [chartSecrets, setChartSecrets] = useState(initial.chartSecrets);
  const [authoring, setAuthoring] = useState(initial.authoring);
  const toggle = (d: SetupDriver) => setDrivers((xs) => (xs.includes(d) ? xs.filter((x) => x !== d) : [...xs, d]));
  const direct = usesDirect(drivers);
  const sentence = nextStepsSentence({ drivers, teamSize: team, chartSecrets, authoring });
  const card = "grid cursor-pointer content-start gap-1.5 rounded-lg border border-line bg-panel p-3.5 has-checked:border-accent has-checked:bg-hover";
  return (
    <StepLayout
      aside={
        <>
          <AsideCard title="Have these ready">
            <ReadyList drivers={drivers} chartSecrets={chartSecrets} authoring={authoring} />
          </AsideCard>
          <AsideCard title="All four drivers are equal">Everything before delivery (catalog, CRD diff, rollout plan, approvals) works the same for each. Only the last step differs, and you can use several.</AsideCard>
        </>
      }
    >
      <div>
        <h1 className="text-2xl font-semibold">How will you deliver charts?</h1>
        <p className="mt-1.5 max-w-2xl leading-relaxed text-muted">Pick every way you use. Setup only asks what these need; the rest is marked &quot;not needed&quot; and you can add it later in Settings.</p>
      </div>
      <form action={action} className="grid gap-5">
        <fieldset>
          <legend className="mb-2 text-[11px] font-medium tracking-wider text-muted uppercase">Delivery drivers</legend>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {DRIVERS.map((d) => (
              <label key={d.id} className={card}>
                <span className="flex items-center gap-2">
                  <input type="checkbox" name="driver" value={d.id} checked={drivers.includes(d.id)} onChange={() => toggle(d.id)} />
                  <b>{d.label}</b>
                </span>
                <span className="text-sm text-fg-2">{d.what}</span>
                <span className="text-xs text-muted">{d.needs}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="mb-2 text-[11px] font-medium tracking-wider text-muted uppercase">Who will use it?</legend>
          <div className="grid gap-2.5 sm:grid-cols-3">
            {TEAMS.map((t) => (
              <label key={t.id} className={card}>
                <span className="flex items-center gap-2">
                  <input type="radio" name="teamSize" value={t.id} checked={team === t.id} onChange={() => setTeam(t.id)} />
                  <b>{t.label}</b>
                </span>
                <span className="text-sm text-muted">{t.what(direct)}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset className="grid gap-2">
          <legend className="mb-2 text-[11px] font-medium tracking-wider text-muted uppercase">Your charts</legend>
          <label className="flex items-start gap-2">
            <input type="checkbox" name="chartSecrets" checked={chartSecrets} onChange={(e) => setChartSecrets(e.target.checked)} className="mt-1" />
            <span>
              Charts need secrets <span className="text-muted">(SOPS or External Secrets): adds the chart secrets step</span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" name="authoring" checked={authoring} onChange={(e) => setAuthoring(e.target.checked)} className="mt-1" />
            <span>
              We&apos;ll author charts in Charthouse <span className="text-muted">(published to an OCI registry): adds the publishing step</span>
            </span>
          </label>
          {!hasEnvironments && (
            <label className="flex items-start gap-2">
              <input type="checkbox" name="environmentTemplate" className="mt-1" />
              <span>
                Start with dev → staging → prod <span className="text-muted">(otherwise environments are created from the clusters you register)</span>
              </span>
            </label>
          )}
        </fieldset>
        <div role="status" className="rounded-lg border border-info/40 bg-info/5 px-3.5 py-3 text-sm">
          {team === "organization" && drivers.length ? `${sentence} With an organization, setup continues in Settings › Setup as health checks.` : sentence}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex-1" />
          {state.error && <span className="text-sm text-break">{state.error}</span>}
          <button type="submit" disabled={pending || !drivers.length} className={primaryBtn}>
            {pending ? "Saving…" : "Continue"}
          </button>
        </div>
      </form>
    </StepLayout>
  );
}
