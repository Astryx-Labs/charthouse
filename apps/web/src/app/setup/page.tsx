import type { SetupStatus } from "@charthouse/contracts";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ErrorNotice } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getNeedsOwner, getSession, getViewer } from "@/lib/session";
import { getThemeMode } from "@/lib/theme";

import { dismissSetup } from "./actions";
import { SetupFrame, type RailStep } from "./frame";
import { DeliveryForm } from "./delivery-form";
import { AgentStep, ClusterStep, ExistingStep, GitStep, NotNeededStep, OwnerDone, OwnerStepForm, PublishingStep, RepoStep, SecretsStep, SigningStep } from "./step-views";
import { applicableIds, isStepId, STEPS } from "./steps";

export const metadata: Metadata = { title: "Setup" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ step?: string; provider?: string; repo?: string; cluster?: string }> };

/**
 * The first-run setup wizard. With no user at all it shows only the first-owner form (the setup code from the
 * API's log); after that it needs a signed-in owner or admin. Step states come from real data (setup.status); which
 * steps apply comes from "How you deliver" (the rest say "not needed").
 */
export default async function SetupPage({ searchParams }: Props) {
  const [theme, sp] = await Promise.all([getThemeMode(), searchParams]);

  if (await getNeedsOwner()) {
    const steps: RailStep[] = STEPS.map((s) => ({ id: s.id, state: "todo" }));
    return (
      <SetupFrame theme={theme} stepLabel="Step 1 · about 15 minutes in all" steps={steps} active="owner" linkable={false}>
        <OwnerStepForm />
      </SetupFrame>
    );
  }

  const session = await getSession();
  if (!session) redirect("/sign-in?next=/setup");
  const viewer = await getViewer();
  const rail = (status: SetupStatus | null): RailStep[] =>
    STEPS.map((s) => {
      const st = status?.steps.find((x) => x.id === s.id);
      return { id: s.id, state: st?.state ?? (s.id === "owner" ? "done" : "todo"), note: status ? noteFor(status, s.id) : undefined };
    });

  if (!session.organizationId || !viewer.canManage) {
    return (
      <SetupFrame theme={theme} stepLabel="Setup" steps={rail(null)} active="owner" linkable={false}>
        <div className="max-w-2xl space-y-3">
          <h1 className="text-2xl font-semibold">Setup is for owners and admins</h1>
          <p className="text-muted">{session.organizationId ? "Ask an owner or admin of your organization to finish setting up Charthouse." : "You're signed in but not a member of an organization yet. Ask an admin to invite you."}</p>
          <Link href="/" className="underline">
            Back to Charthouse
          </Link>
        </div>
      </SetupFrame>
    );
  }

  let status: SetupStatus | null = null;
  let error: string | null = null;
  try {
    status = await api().setup.status();
  } catch (err) {
    error = errorMessage(err);
  }
  if (!status) {
    return (
      <SetupFrame theme={theme} stepLabel="Setup" steps={rail(null)} active="owner" linkable={false}>
        <ErrorNotice>{error}</ErrorNotice>
      </SetupFrame>
    );
  }

  // Pin the step in the URL, so polling and form results don't jump ahead when a step completes. An organization
  // (team size) that chose how it delivers gets Settings › Setup health checks instead of the wizard.
  if (!isStepId(sp.step)) redirect(status.defaults.wizardHidden ? "/settings/setup" : `/setup?step=${status.current}`);
  const active = sp.step;
  const provider = sp.provider === "gitlab" || sp.provider === "gitea" || sp.provider === "token" ? sp.provider : sp.provider === "github" ? "github" : defaultProvider(status);
  const repoProvider = sp.provider === "gitlab" || sp.provider === "gitea" || sp.provider === "local" ? sp.provider : "github";
  const footer = (
    <form action={dismissSetup} className="mt-2">
      <input type="hidden" name="dismissed" value={status.dismissed ? "0" : "1"} />
      <button type="submit" className="text-xs text-muted underline hover:text-fg">
        {status.dismissed ? "Show setup again after sign-in" : "Hide setup (don't open it after sign-in)"}
      </button>
    </form>
  );
  const applicable = applicableIds(status);
  const notNeeded = status.steps.find((s) => s.id === active)?.state === "not_needed";
  const label = notNeeded ? "Not needed" : `Step ${applicable.indexOf(active) + 1} of ${applicable.length}`;
  return (
    <SetupFrame theme={theme} stepLabel={label} steps={rail(status)} active={active} linkable footer={footer}>
      {notNeeded ? (
        <NotNeededStep status={status} id={active} />
      ) : (
        <>
          {active === "owner" && <OwnerDone status={status} />}
          {active === "delivery" && <DeliveryForm initial={status.choices} hasEnvironments={status.clusters.some((c) => !!c.environment)} />}
          {active === "git" && <GitStep status={status} provider={provider} repoUrl={sp.repo} isOwner={viewer.isOwner} />}
          {active === "repo" && <RepoStep status={status} provider={repoProvider} />}
          {active === "signing" && <SigningStep status={status} isOwner={viewer.isOwner} />}
          {active === "cluster" && <ClusterStep status={status} clusterId={sp.cluster} />}
          {active === "agent" && <AgentStep status={status} clusterId={sp.cluster} />}
          {active === "existing" && <ExistingStep status={status} />}
          {active === "secrets" && <SecretsStep status={status} />}
          {active === "publishing" && <PublishingStep status={status} />}
        </>
      )}
    </SetupFrame>
  );
}

function defaultProvider(status: SetupStatus): "github" | "gitlab" | "gitea" | "token" {
  if (status.githubApp.appId) return "github";
  const r = status.repos.find((x) => x.auth === "token" && x.credentialsRef);
  if (r?.provider === "gitlab" || r?.provider === "gitea") return r.provider;
  return r ? "token" : "github";
}

const DRIVER_NAMES = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Agent-managed" } as const;

/** The rail's second line, from real data. */
function noteFor(status: SetupStatus, id: RailStep["id"]): string | undefined {
  const st = status.steps.find((s) => s.id === id)!;
  if (st.state === "skipped") return "Skipped for now";
  if (st.state === "not_needed") return undefined;
  switch (id) {
    case "owner":
      return "Owner created";
    case "delivery":
      return st.state === "done" ? status.choices.drivers.map((d) => DRIVER_NAMES[d]).join(", ") : undefined;
    case "git": {
      if (st.state === "done") return status.githubApp.configured ? "GitHub App ready" : "Token from a secret";
      const app = status.githubApp;
      const n = [!!app.appId, app.key.state === "ok"].filter(Boolean).length;
      return n ? `GitHub App · ${n} of 3 done` : undefined;
    }
    case "repo":
      return st.state === "done" ? status.repos.map((r) => r.name).join(", ") : undefined;
    case "signing":
      return st.state === "done" ? "Key loaded" : undefined;
    case "cluster": {
      const c = status.clusters[0];
      return c ? `${c.name} · ${DRIVER_NAMES[c.driver]}` : undefined;
    }
    case "agent": {
      const n = status.clusters.filter((c) => c.lastSeenAt).length;
      return n ? `${n} reporting` : undefined;
    }
    case "existing": {
      const n = status.clusters.reduce((x, c) => x + c.undelivered, 0);
      return st.state === "done" ? "Nothing to adopt" : n ? `${n} not delivered by Charthouse` : "Optional";
    }
    case "secrets":
      return st.state === "done" ? `${status.ageKeys} age key${status.ageKeys === 1 ? "" : "s"}, ${status.secretStores} store${status.secretStores === 1 ? "" : "s"}` : undefined;
    case "publishing":
      return st.state === "done" ? `${status.registries} registr${status.registries === 1 ? "y" : "ies"}` : undefined;
  }
}
