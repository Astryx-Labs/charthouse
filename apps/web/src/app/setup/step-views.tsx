import { renderBootstrap } from "@charthouse/core/bootstrap";
import type { SetupStatus, SetupStepId } from "@charthouse/contracts";
import Link from "next/link";

import { Badge, ErrorNotice } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { SingleOperatorPanel } from "../(app)/settings/members/single-operator";
import { AddRegistry } from "../(app)/settings/registries/forms";
import { AgeKeyForm, StoreForm } from "../(app)/settings/secrets/forms";
import { CreateGithubApp } from "../(app)/settings/gitops/repo-forms";
import { confirmBootstrap, dismissSetup, skipStep } from "./actions";
import { AppIdForm, AutoRefresh, CodeBlock, KeySnippetTabs, OwnerForm } from "./client";
import { primaryBtn, secondaryBtn } from "./styles";
import { AssignRepoForm, BootstrapActions, RegistryCheckButton, RepoCheckButton, SetupClusterForm, SetupRepoForm, SigningKeyGenerator } from "./forms";
import { AsideCard, CheckRow, Code, StepCard, StepHeading, StepLayout } from "./frame";
import { AgentInstallPanel, ClusterSettingsForm, ExistingReleasesForm } from "./install-forms";
import { neighbours, STEPS } from "./steps";

type Status = SetupStatus;
type Cluster = Status["clusters"][number];

const external = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M14 4h6v6" />
    <path d="M20 4 10 14" />
    <path d="M19 14v6H4V5h6" />
  </svg>
);

function ago(iso: string) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** Back / Skip for now / Continue, at the foot of each step. Continue waits for the step's checks; not-needed steps are passed over. */
export function StepNav({ status, active }: { status: Status; active: SetupStepId }) {
  const { prev, next } = neighbours(status, active);
  const step = status.steps.find((s) => s.id === active)!;
  const last = !next;
  return (
    <div className="flex flex-wrap items-center gap-2.5 pt-1">
      {prev && prev !== "owner" ? (
        <Link href={`/setup?step=${prev}`} className={secondaryBtn}>
          Back
        </Link>
      ) : null}
      <div className="flex-1" />
      {active !== "owner" && active !== "delivery" && step.state === "todo" && (
        <form action={skipStep}>
          <input type="hidden" name="step" value={active} />
          {next && <input type="hidden" name="next" value={next} />}
          <button type="submit" className={secondaryBtn}>
            Skip for now
          </button>
        </form>
      )}
      {step.state === "skipped" && (
        <form action={skipStep}>
          <input type="hidden" name="step" value={active} />
          <input type="hidden" name="undo" value="1" />
          <button type="submit" className={secondaryBtn}>
            Undo skip
          </button>
        </form>
      )}
      {last ? (
        <form action={dismissSetup}>
          <button type="submit" className={primaryBtn} disabled={!status.complete}>
            {status.complete ? "Finish setup and open Overview" : "Finish (after the required steps)"}
          </button>
        </form>
      ) : step.state === "todo" && !step.optional ? (
        <span className={`${primaryBtn} pointer-events-none opacity-55`} aria-disabled="true">
          Continue (after the checks pass)
        </span>
      ) : (
        <Link href={`/setup?step=${next}`} className={primaryBtn}>
          Continue
        </Link>
      )}
    </div>
  );
}

function SettingsLink({ id }: { id: SetupStepId }) {
  const meta = STEPS.find((s) => s.id === id)!;
  return (
    <p className="text-xs text-muted">
      Also on its settings page:{" "}
      <Link href={meta.settings.href} className="underline hover:text-fg">
        {meta.settings.label}
      </Link>
    </p>
  );
}

const HOLDS = (
  <AsideCard title="What Charthouse will and won't hold">
    <div className="grid gap-2">
      <div>
        <Badge tone="safe">Stores</Badge> App IDs, repo URLs, secret names (<code className="font-mono text-xs">credentialsRef</code>), age public keys
      </div>
      <div>
        <Badge tone="warning">Never stores</Badge> private keys, tokens, kubeconfigs, plaintext secrets
      </div>
    </div>
  </AsideCard>
);

// ---------------------------------------------------------------------------
// 1 · Owner

export function OwnerStepForm() {
  return (
    <StepLayout
      aside={
        <>
          <AsideCard title="Have these ready">
            <ul className="list-disc space-y-1 pl-4">
              <li>
                <code className="font-mono text-xs">kubectl</code> access to the cluster you&apos;ll connect first
              </li>
              <li>The rest depends on how you deliver (next step): Git org rights for Flux or Argo CD, a secret store for the signing key for Helm or managed</li>
            </ul>
          </AsideCard>
          {HOLDS}
        </>
      }
    >
      <StepHeading title="Set up Charthouse">
        From an empty install to your first cluster reporting. The next step asks how you deliver, and setup then asks only what that needs. Each step ends in a live check. Charthouse never stores credentials: where a key is involved, it tells you exactly where to put it, then checks it can read it.
      </StepHeading>
      <StepCard title="Create the first owner" pill={<Badge>Only while no one has signed up</Badge>}>
        <Code label="Command to find the setup code">{`kubectl -n charthouse logs deploy/charthouse-api | grep "setup code"`}</Code>
        <p className="text-xs text-muted">With several API replicas, each logs its own code at start: any one of them works, whichever replica serves this page.</p>
        <OwnerForm />
      </StepCard>
    </StepLayout>
  );
}

export function OwnerDone({ status }: { status: Status }) {
  return (
    <StepLayout aside={HOLDS}>
      <StepHeading title="Set up Charthouse">From an empty install to your first cluster reporting. Each step ends in a live check.</StepHeading>
      <StepCard title="First owner" pill={<Badge tone="safe">Done</Badge>}>
        <p className="text-muted">The owner and organization exist, and sign-up is closed: everyone else joins by invitation from Settings → Members.</p>
        <SettingsLink id="owner" />
      </StepCard>
      <StepNav status={status} active="owner" />
    </StepLayout>
  );
}

/** A step the delivery choices don't need: say so, and where it lives. */
export function NotNeededStep({ status, id }: { status: Status; id: SetupStepId }) {
  const meta = STEPS.find((s) => s.id === id)!;
  const step = status.steps.find((s) => s.id === id)!;
  return (
    <StepLayout>
      <StepHeading title={meta.title}>{step.notNeeded ?? "Not needed"}: your delivery choices don&apos;t use it, so setup doesn&apos;t ask for it.</StepHeading>
      <StepCard title="Not needed" pill={<Badge>Not needed</Badge>}>
        <p className="text-muted">
          You can still set it up any time from its settings page, or{" "}
          <Link href="/setup?step=delivery" className="underline hover:text-fg">
            change how you deliver
          </Link>
          .
        </p>
        <SettingsLink id={id} />
      </StepCard>
      <StepNav status={status} active={id} />
    </StepLayout>
  );
}

// ---------------------------------------------------------------------------
// 2 · Git provider

const PROVIDERS = [
  { id: "github", label: "GitHub App (recommended)" },
  { id: "gitlab", label: "GitLab" },
  { id: "gitea", label: "Gitea / Forgejo" },
  { id: "token", label: "Token from a secret" },
] as const;
type ProviderChoice = (typeof PROVIDERS)[number]["id"];

function SubStep({ n, state, title, pill, children }: { n: number; state: "done" | "current" | "next"; title: string; pill?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[30px_minmax(0,1fr)] gap-3 border-t border-line/70 py-4 first:border-t-0 first:pt-1">
      <span
        className={`flex size-[26px] items-center justify-center rounded-full border text-xs font-semibold ${state === "done" ? "border-safe/40 bg-safe/10 text-safe" : state === "current" ? "border-accent bg-accent text-on-accent" : "border-line-strong text-muted"}`}
      >
        {state === "done" ? "✓" : n}
      </span>
      <div className="grid min-w-0 gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="font-semibold">{title}</div>
          {pill}
        </div>
        {children}
      </div>
    </div>
  );
}

export async function GitStep({ status, provider, repoUrl, isOwner }: { status: Status; provider: ProviderChoice; repoUrl?: string; isOwner: boolean }) {
  const app = status.githubApp;
  let checks: Awaited<ReturnType<ReturnType<typeof api>["setup"]["githubAppChecks"]>> | null = null;
  let error: string | null = null;
  if (provider === "github") {
    try {
      checks = await api().setup.githubAppChecks({ repoUrl });
    } catch (err) {
      error = errorMessage(err);
    }
  }
  const allPassed = checks?.checks.every((c) => c.status === "passed") ?? false;
  const keyOk = app.key.state === "ok";
  return (
    <StepLayout
      aside={
        <>
          <AsideCard title="Why an App, not a personal token">
            <ul className="list-disc space-y-1 pl-4">
              <li>Tokens last an hour and cover only the repos you install it on</li>
              <li>PRs come from the App, not from a person</li>
              <li>Nothing to rotate when someone leaves</li>
            </ul>
          </AsideCard>
          <AsideCard title="Not on GitHub?">
            GitLab and Gitea use a project or bot token, kept in a secret named by <code className="font-mono text-xs">credentialsRef</code>. The same live checks run: read the repo, see the base branch, confirm a branch can be pushed.
          </AsideCard>
        </>
      }
    >
      <StepHeading title="How should Charthouse reach your Git repos?">Rollouts for Flux and Argo CD clusters are pull requests. Charthouse needs write access to open them, and never pushes to your base branch.</StepHeading>
      <div role="group" aria-label="Git provider" className="inline-flex max-w-full flex-wrap self-start overflow-hidden rounded-lg border border-line-strong">
        {PROVIDERS.map((p) => (
          <Link
            key={p.id}
            href={`/setup?step=git&provider=${p.id}`}
            aria-pressed={p.id === provider}
            className={`min-h-9 border-r border-line-strong px-3.5 py-2 last:border-r-0 ${p.id === provider ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg"}`}
          >
            {p.label}
          </Link>
        ))}
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {provider === "github" ? (
        <section aria-label="GitHub App steps" className="rounded-xl border border-line bg-panel px-4 py-4 sm:px-5">
          <SubStep n={1} state={app.appId ? "done" : "current"} title="Create the App">
            {app.appId ? (
              <div className="text-muted">
                App ID <span className="font-mono text-fg">{app.appId}</span>
                {app.slug && (
                  <>
                    {" "}
                    (<span className="font-mono text-fg">{app.slug}</span>)
                  </>
                )}
                {app.appIdFrom === "env" ? ", from GITHUB_APP_ID on the API." : ", saved for this organization."} Contents and Pull requests read/write, Metadata read, no webhook.
              </div>
            ) : (
              <p className="text-muted">Created on GitHub from Charthouse&apos;s manifest: Contents and Pull requests read/write, Metadata read, no webhook. GitHub shows the private key once, on the next page.</p>
            )}
            {!app.appId && (isOwner ? <CreateGithubApp returnTo="setup" /> : <p className="text-sm text-warn">Only an owner can create the App.</p>)}
            {app.appIdFrom !== "env" && (
              <details className="text-sm" open={!app.appId && !isOwner}>
                <summary className="cursor-pointer text-muted hover:text-fg">{app.appId ? "Use a different App ID" : "Already have an App? Save its ID"}</summary>
                <div className="mt-2">
                  <AppIdForm current={app.appId} />
                </div>
              </details>
            )}
          </SubStep>
          <SubStep n={2} state={keyOk ? "done" : app.appId ? "current" : "next"} title="Put the private key in your secret store" pill={<Badge tone={keyOk ? "safe" : "warning"}>{keyOk ? "Readable" : "Shown once, at creation"}</Badge>}>
            <p className="text-muted">
              Mount it at <code className="font-mono text-xs">{app.key.path || "/var/run/secrets/charthouse/github-app/private-key.pem"}</code>. The API reads it there on first use and again whenever it changes: no restart. Charthouse never stores it.
            </p>
            <KeySnippetTabs file={`${app.slug ?? "charthouse"}.private-key.pem`} />
          </SubStep>
          <SubStep n={3} state={checks?.checks.find((c) => c.id === "mint")?.status === "passed" ? "done" : keyOk ? "current" : "next"} title="Install the App on your GitOps repo">
            <p className="text-muted">Pick &quot;Only select repositories&quot; and choose the repo Flux or Argo CD watches. Nothing else.</p>
            {app.installUrl ? (
              <a href={app.installUrl} target="_blank" rel="noreferrer" className={`${secondaryBtn} justify-self-start`}>
                Install on GitHub {external}
              </a>
            ) : (
              <p className="text-xs text-muted">Open the App on GitHub (Settings → Developer settings → GitHub Apps) and choose Install App.</p>
            )}
          </SubStep>
          <SubStep n={4} state={allPassed ? "done" : "next"} title="Live checks">
            <form method="get" action="/setup" className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="step" value="git" />
              <input type="hidden" name="provider" value="github" />
              <label className="min-w-0 flex-1 space-y-1">
                <span className="block text-xs text-muted">Repo to test the token mint on</span>
                <input name="repo" defaultValue={repoUrl ?? ""} placeholder="https://github.com/acme/infrastructure" className="w-full rounded-md border border-line bg-ink px-3 py-2 font-mono text-xs" />
              </label>
              <button type="submit" className={secondaryBtn}>
                Check now
              </button>
            </form>
            <div role="list" aria-label="Checks">
              {(checks?.checks ?? []).map((c) => (
                <CheckRow key={c.id} status={c.status} label={c.label} message={c.message} pill={c.status === "waiting" ? (c.id === "mint" && !app.configured ? "After the key" : "Checking every 5 s") : undefined} />
              ))}
            </div>
            <p className="text-xs text-muted">The mint is the real write test: GitHub refuses it when the installation can&apos;t push.</p>
            {!allPassed && <AutoRefresh ms={5000} />}
          </SubStep>
        </section>
      ) : (
        <TokenProvider provider={provider} />
      )}
      <SettingsLink id="git" />
      <StepNav status={status} active="git" />
    </StepLayout>
  );
}

function TokenProvider({ provider }: { provider: Exclude<ProviderChoice, "github"> }) {
  const ref = provider === "token" ? "charthouse-gitops-github" : `charthouse-gitops-${provider}`;
  const what =
    provider === "gitlab"
      ? "A project (or group) access token with the api scope and the Developer role. Self-managed hosts go in GITOPS_GITLAB_API_HOSTS on the API; gitlab.com is always allowed."
      : provider === "gitea"
        ? "A Gitea or Forgejo access token with write:repository, from a bot user with write access to the repo. The host goes in GITOPS_GITEA_API_HOSTS on the API."
        : "A fine-grained GitHub token with Contents and Pull requests read/write on the GitOps repo only, for when an App isn't an option.";
  return (
    <section className="grid gap-4 rounded-xl border border-line bg-panel px-4 py-4 sm:px-5">
      <div className="grid gap-1.5">
        <div className="font-semibold">1. Create the token</div>
        <p className="text-muted">{what}</p>
      </div>
      <div className="grid gap-1.5">
        <div className="font-semibold">2. Put it in a secret the API mounts</div>
        <CodeBlock
          label="token secret"
          text={`kubectl -n charthouse create secret generic ${ref} --from-file=token=./token.txt\nrm ./token.txt\n\n# deploy/charthouse/api.yaml, projected volume: one entry per credentialsRef\n- secret:\n    name: ${ref}\n    items: [{ key: token, path: gitops/${ref}/token }]`}
        />
        <p className="text-xs text-muted">
          The API reads <code className="font-mono">/var/run/secrets/charthouse/gitops/{ref}/token</code> when it needs it. Charthouse stores only the name, <code className="font-mono">{ref}</code>.
        </p>
      </div>
      <div className="grid gap-1.5">
        <div className="font-semibold">3. Connect the repo with that secret name</div>
        <p className="text-muted">The next step connects the repo with credentialsRef {ref} and runs the live checks: read the repo, see the base branch, confirm a branch can be pushed.</p>
        <Link href={`/setup?step=repo&provider=${provider === "token" ? "github" : provider}`} className={`${primaryBtn} justify-self-start`}>
          Connect the repo
        </Link>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// 3 · GitOps repo

export async function RepoStep({ status, provider }: { status: Status; provider: "github" | "gitlab" | "gitea" | "local" }) {
  const config = await api().gitops.config().catch(() => ({ githubApp: false, localRepos: false }));
  return (
    <StepLayout
      aside={
        <>
          <AsideCard title="The path prefix">
            Everything Charthouse writes goes under it: per-cluster folders, the bootstrap files, namespaces and shared chart files. The default, <code className="font-mono text-xs">charthouse</code>, keeps it apart from what you already have.
          </AsideCard>
          <AsideCard title="Pull requests only">Charthouse pushes charthouse/… branches and opens pull requests. Merging is the deploy; it never commits to the base branch.</AsideCard>
        </>
      }
    >
      <StepHeading title="Connect your GitOps repo">The repo your Flux or Argo CD watches. Charthouse proposes every change there as a pull request.</StepHeading>
      {status.repos.length > 0 && (
        <StepCard title={`Connected (${status.repos.length})`}>
          <div className="grid gap-2">
            {status.repos.map((r) => (
              <div key={r.id} className="flex flex-wrap items-start justify-between gap-3 border-t border-line/70 pt-2 first:border-t-0 first:pt-0">
                <div className="min-w-0">
                  <div className="font-medium">{r.name}</div>
                  <div className="font-mono text-xs break-all text-muted">{r.url}</div>
                  <div className="text-xs text-muted">
                    {r.baseBranch} · writes under <code className="font-mono">{r.pathPrefix ? `${r.pathPrefix}/` : "the repo root"}</code> · {r.auth === "app" ? "GitHub App" : r.provider === "local" ? "local" : `secret ${r.credentialsRef}`}
                  </div>
                </div>
                <RepoCheckButton id={r.id} />
              </div>
            ))}
          </div>
        </StepCard>
      )}
      <StepCard title={status.repos.length ? "Connect another repo" : "Connect a repo"}>
        <SetupRepoForm provider={provider} githubApp={config.githubApp} localEnabled={config.localRepos} />
      </StepCard>
      <SettingsLink id="repo" />
      <StepNav status={status} active="repo" />
    </StepLayout>
  );
}

// ---------------------------------------------------------------------------
// Signing key (Helm / managed)

const KEY_STATE: Record<NonNullable<Status["signing"]["state"]>, string> = { ok: "Loaded", dev: "Dev key", missing: "Missing", unreadable: "Unreadable", invalid: "Not an Ed25519 key", off: "Not configured" };

export async function SigningStep({ status, isOwner }: { status: Status; isOwner: boolean }) {
  const [signing, solo] = await Promise.all([
    api().commands.signing().catch(() => ({ enabled: false, publicKey: null, keyId: null })),
    status.defaults.offerSingleOperator ? api().commands.singleOperator().catch(() => null) : Promise.resolve(null),
  ]);
  const st = status.signing;
  const label = st.state ? KEY_STATE[st.state] : signing.enabled ? "Loaded" : "Missing";
  return (
    <StepLayout
      aside={
        <>
          <AsideCard title="Why a signing key">
            With Helm or managed delivery no Git review stands behind a change, so the agent runs only commands Charthouse signed: it checks the signature, the cluster, the expiry and that each command is used once.
          </AsideCard>
          {HOLDS}
        </>
      }
    >
      <StepHeading title="The command-signing key">An Ed25519 key on the API signs every command for Helm and managed clusters. The private half stays in your secret store; agents get the public half in their install.</StepHeading>
      <StepCard title="Signing key" pill={<Badge tone={signing.enabled ? "safe" : "warning"}>{label}</Badge>}>
        <div role="list" aria-label="Signing checks">
          <CheckRow
            status={signing.enabled ? "passed" : st.state === "unreadable" || st.state === "invalid" ? "failed" : "waiting"}
            pill={signing.enabled ? label : "Checking every 5 s"}
            label="Command-signing key on the API (COMMAND_SIGNING_KEY_FILE)"
            message={st.message ?? (signing.enabled ? `Key ${signing.keyId}` : "Without it, direct deliveries are held.")}
          />
        </div>
        {!signing.enabled && <p className="text-sm text-muted">The API re-reads the key file when it appears or changes: no restart. This check updates on its own once the secret is mounted.</p>}
        {signing.publicKey && (
          <div className="grid gap-1.5">
            <span className="text-sm font-medium">Public key (COMMAND_PUBLIC_KEY)</span>
            <CodeBlock label="command public key" text={signing.publicKey} />
            <span className="text-xs text-muted">Filled into each Helm or managed cluster&apos;s generated agent install. When the key changes, generate the install again.</span>
          </div>
        )}
        {!signing.enabled && <SigningKeyGenerator />}
        {!signing.enabled && <AutoRefresh ms={5000} />}
      </StepCard>
      {solo && (
        <StepCard title="Just you? Single-operator mode" pill={<Badge>Offered for &quot;Just me&quot;</Badge>}>
          <SingleOperatorPanel mode={solo} isOwner={isOwner} />
          <p className="text-xs text-muted">
            Also on{" "}
            <Link href="/settings/members" className="underline hover:text-fg">
              Settings → Members
            </Link>
            .
          </p>
        </StepCard>
      )}
      <SettingsLink id="signing" />
      <StepNav status={status} active="signing" />
    </StepLayout>
  );
}

// ---------------------------------------------------------------------------
// First cluster: register, then the driver-specific settings

const DRIVER_LABEL: Record<Cluster["driver"], string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm · direct", managed: "Agent-managed · direct" };

function ClusterPicker({ status, current, step }: { status: Status; current: string | undefined; step: "cluster" | "agent" | "existing" }) {
  if (status.clusters.length < 2) return null;
  return (
    <div className="flex flex-wrap gap-1.5" aria-label="Clusters">
      {status.clusters.map((x) => (
        <Link key={x.id} href={`/setup?step=${step}&cluster=${x.id}`} aria-current={x.id === current ? "true" : undefined} className={`rounded-md border px-2.5 py-1 font-mono text-xs ${x.id === current ? "border-accent bg-hover" : "border-line hover:bg-hover"}`}>
          {x.name}
          {step === "agent" && x.lastSeenAt ? " · reporting" : ""}
        </Link>
      ))}
    </div>
  );
}

export async function ClusterStep({ status, clusterId }: { status: Status; clusterId?: string }) {
  const c = status.clusters.find((x) => x.id === clusterId) ?? status.clusters[0];
  const repos = status.repos.map((r) => ({ id: r.id, name: r.name, pathPrefix: r.pathPrefix }));
  const settings = c ? await api().setup.agentInstall({ clusterId: c.id }).catch(() => null) : null;
  const drivers = status.choices.drivers.length ? status.choices.drivers : (["flux", "argocd", "helm", "managed"] as const);
  const direct = c && (c.driver === "helm" || c.driver === "managed");
  return (
    <StepLayout
      aside={
        <>
          {drivers.some((d) => d === "helm" || d === "managed") && (
            <AsideCard title="Helm and managed">
              <p>No Git review stands behind a direct driver, so Charthouse&apos;s approvals are the only gate. Besides the signing key:</p>
              <ul className="mt-1.5 list-disc space-y-1 pl-4">
                <li>Explicit opt-in for the cluster, on its page (audited)</li>
                <li>Agent rights only in the namespaces you list here, plus a separate yes for CRDs</li>
              </ul>
            </AsideCard>
          )}
          {drivers.includes("flux") && (!c || c.driver === "flux") && (
            <AsideCard title="Already running Flux for these apps?">A release Flux already runs from your repo stays there. The existing releases step lets you adopt it, or leave it; delivering it again would create a second HelmRelease, so Charthouse holds it and offers to adopt it instead.</AsideCard>
          )}
        </>
      }
    >
      <StepHeading title="Connect your first cluster">Name it, pick its driver, and say what Charthouse may do there. The agent install in the next step is generated from exactly these settings.</StepHeading>
      <ClusterPicker status={status} current={c?.id} step="cluster" />
      {!c ? (
        <StepCard title="Cluster">
          <SetupClusterForm repos={repos} drivers={[...drivers]} />
        </StepCard>
      ) : (
        <>
          <StepCard title={c.name} pill={<Badge tone={direct ? "warning" : "info"}>{DRIVER_LABEL[c.driver]}</Badge>}>
            <p className="text-muted">
              Registered{c.environment ? ` in ${c.environment}` : ""}.{" "}
              <Link href={`/fleet/${c.id}`} className="underline hover:text-fg">
                Open the cluster page
              </Link>
            </p>
            {(c.driver === "flux" || c.driver === "argocd") && !c.repoId && (
              <div className="grid gap-2">
                <p className="text-warn">Not connected to a GitOps repo yet.</p>
                {repos.length ? (
                  <AssignRepoForm clusterId={c.id} repos={repos} />
                ) : (
                  <Link href="/setup?step=repo" className="underline">
                    Connect a repo first
                  </Link>
                )}
              </div>
            )}
            {settings && <ClusterSettingsForm settings={settings.settings} chartSecrets={status.choices.chartSecrets} argocd={c.argocd} />}
          </StepCard>
          {(c.driver === "flux" || c.driver === "argocd") && c.repoId ? <BootstrapCard status={status} cluster={c} /> : null}
          {direct && <DirectDriverCard cluster={c} signingEnabled={status.signing.enabled} />}
          <details className="rounded-xl border border-line bg-panel px-4 py-3 sm:px-5">
            <summary className="cursor-pointer font-medium">Register another cluster</summary>
            <div className="mt-4">
              <SetupClusterForm repos={repos} drivers={[...drivers]} />
            </div>
          </details>
        </>
      )}
      <SettingsLink id="cluster" />
      <StepNav status={status} active="cluster" />
    </StepLayout>
  );
}

async function BootstrapCard({ status, cluster }: { status: Status; cluster: Cluster }) {
  const repo = status.repos.find((r) => r.id === cluster.repoId)!;
  const driver = cluster.driver as "flux" | "argocd";
  let state = cluster.bootstrap;
  // Waiting for the merge: look at the base branch (every writer can read it).
  if (state && !state.mergedAt) state = (await api().setup.bootstrapRefresh({ clusterId: cluster.id }).catch(() => state)) ?? state;
  let plan: ReturnType<typeof renderBootstrap> | null = null;
  try {
    plan = renderBootstrap({ driver, cluster: cluster.name, prefix: repo.pathPrefix, namespaces: state?.namespaces ?? [], sops: status.ageKeys > 0, existingIndex: null, repo: { url: repo.url, branch: repo.baseBranch }, argocd: cluster.argocd });
  } catch {
    plan = null;
  }
  const at = repo.pathPrefix ? `${repo.pathPrefix}/` : "";
  const rows: [string, string][] =
    driver === "flux"
      ? [
          [`${at}clusters/${cluster.name}/kustomization.yaml`, "the index, kept by Charthouse"],
          [`${at}bootstrap/${cluster.name}.yaml`, `Flux Kustomization charthouse-${cluster.name}, path ./${at}clusters/${cluster.name}`],
          [`${at}namespaces/<ns>.yaml`, "optional: namespaces releases may install into"],
        ]
      : [
          [`${at}bootstrap/${cluster.name}.yaml`, `Application charthouse-${cluster.name}: syncs ${at}clusters/${cluster.name}/*.application.yaml`],
          [`${at}namespaces/<ns>.yaml`, "optional: namespaces releases may install into"],
        ];
  const width = Math.max(...rows.map(([p]) => p.length)) + 3;
  const listing = rows.map(([p, c]) => `${p.padEnd(width)}# ${c}`).join("\n");
  const merged = !!state?.mergedAt;
  const ready = !!state?.readyAt;
  return (
    <StepCard title={driver === "flux" ? "Bootstrap Flux once" : "Bootstrap Argo CD once"} pill={<Badge>One PR, then nothing to edit per chart</Badge>}>
      <p className="text-muted">
        Charthouse opens one pull request with {driver === "flux" ? "an index of everything it delivers to " : "an Application that picks up everything it delivers to "}
        {cluster.name}
        {driver === "flux" ? " and the Flux Kustomization that applies it" : ""}. After you merge it, each new chart arrives in its own PR with nothing else to edit.
      </p>
      <Code>{listing}</Code>
      <BootstrapActions clusterId={cluster.id} initialNamespaces={(state?.namespaces ?? []).join(", ")} opened={!!state} />
      {plan && (
        <>
          <p className="text-muted">{driver === "flux" ? "Your Flux root must include the bootstrap file once. Add this line to it, or apply the file by hand one time:" : "Apply the bootstrap file once, or add it to your root app-of-apps:"}</p>
          <CodeBlock label={driver === "flux" ? "Flux root line" : "Root app-of-apps line"} text={plan.rootLine} />
          <CodeBlock label="Apply once" text={plan.applyCommand} />
        </>
      )}
      {state?.prUrl && (
        <a href={state.prUrl} target="_blank" rel="noreferrer" className={`${secondaryBtn} justify-self-start`}>
          Bootstrap PR opened · view {external}
        </a>
      )}
      <div role="list" aria-label="Bootstrap checks">
        <CheckRow status={state ? "passed" : "pending"} pill={state ? "Done" : "Next"} label={state ? <>Branch <code className="font-mono text-xs">{state.branch}</code> pushed{state.prUrl ? ", PR opened" : ""}</> : "Open the bootstrap pull request"} />
        <CheckRow
          status={merged ? "passed" : state ? "waiting" : "pending"}
          pill={merged ? (state?.mergedVia === "manual" ? "You said so" : "Seen on the base branch") : state ? "Waiting for you" : "After the PR"}
          label="PR merged"
          message={!merged && state ? "Checked on the base branch every 10 s." : undefined}
        />
        <CheckRow status={ready ? "passed" : merged ? "waiting" : "pending"} pill={ready ? `Confirmed by ${state?.readyBy}` : merged ? "Confirm when Ready" : "After merge"} label={<>{driver === "flux" ? "Flux Kustomization" : "Application"} <code className="font-mono text-xs">charthouse-{cluster.name}</code> Ready</>} message={merged && !ready ? "The agent doesn't report Flux Kustomizations or Argo CD Applications yet: check it, then confirm." : undefined} />
      </div>
      {state && !merged && (
        <form action={confirmBootstrap} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="clusterId" value={cluster.id} />
          <input type="hidden" name="what" value="merged" />
          <button type="submit" className={secondaryBtn}>
            I merged it
          </button>
          <AutoRefresh ms={10_000} />
        </form>
      )}
      {merged && !ready && plan && (
        <div className="grid gap-2">
          <CodeBlock label="Check it's Ready" text={plan.readyCommand} />
          <form action={confirmBootstrap}>
            <input type="hidden" name="clusterId" value={cluster.id} />
            <input type="hidden" name="what" value="ready" />
            <button type="submit" className={secondaryBtn}>
              It&apos;s Ready
            </button>
          </form>
        </div>
      )}
    </StepCard>
  );
}

function DirectDriverCard({ cluster, signingEnabled }: { cluster: Cluster; signingEnabled: boolean }) {
  return (
    <StepCard title="Direct delivery: opt in on the cluster page" pill={<Badge tone="warning">Direct · opt-in</Badge>}>
      <p className="text-muted">
        With {cluster.driver === "helm" ? "Helm" : "agent-managed delivery"}, the agent in {cluster.name} applies changes itself, from commands Charthouse signs. No Git review stands behind them, so Charthouse&apos;s RBAC and approvals are the only gate. Nothing is applied until you opt the cluster in on its page, and CRDs need a separate opt-in.
        {cluster.driver === "managed" && " Agent-managed delivers like Helm today, with the agent reporting workload health after each change."}
      </p>
      <div role="list" aria-label="Direct delivery checks">
        <CheckRow status={signingEnabled ? "passed" : "failed"} pill={signingEnabled ? "Loaded" : "Missing"} label="Command-signing key on the API" message={signingEnabled ? undefined : "Set up in the signing key step; direct commands stay queued without it."} />
        <CheckRow status="pending" pill="On the cluster page" label="Explicit opt-in for this cluster (audited)" message="The agent's rights come from the generated install: only the namespaces listed above." />
      </div>
      <Link href={`/fleet/${cluster.id}`} className={`${secondaryBtn} justify-self-start`}>
        Open {cluster.name} to opt in
      </Link>
    </StepCard>
  );
}

// ---------------------------------------------------------------------------
// Agent: one generated install

export async function AgentStep({ status, clusterId }: { status: Status; clusterId?: string }) {
  const c = status.clusters.find((x) => x.id === clusterId) ?? status.clusters.find((x) => !x.lastSeenAt) ?? status.clusters[0];
  let summary: Awaited<ReturnType<ReturnType<typeof api>["setup"]["agentInstall"]>> | null = null;
  let error: string | null = null;
  if (c) {
    try {
      summary = await api().setup.agentInstall({ clusterId: c.id });
    } catch (err) {
      error = errorMessage(err);
    }
  }
  return (
    <StepLayout
      aside={
        <AsideCard title="Outbound only">
          The agent connects out to Charthouse, never receives inbound traffic, and never sends release values. It writes to the cluster only where this install says so (direct drivers, or storage migrations you opted into).
        </AsideCard>
      }
    >
      <StepHeading title="Install the agent">Charthouse generates one install for the agent with exactly the access your choices need. Nothing to edit by hand.</StepHeading>
      {!c ? (
        <StepCard title="No cluster yet">
          <Link href="/setup?step=cluster" className={`${primaryBtn} justify-self-start`}>
            Register a cluster first
          </Link>
        </StepCard>
      ) : (
        <>
          <ClusterPicker status={status} current={c.id} step="agent" />
          {error && <ErrorNotice>{error}</ErrorNotice>}
          <StepCard title={`Agent on ${c.name}`} pill={<Badge tone={c.lastSeenAt ? "safe" : "muted"}>{c.lastSeenAt ? "Reporting" : "Not reporting yet"}</Badge>}>
            {summary && <AgentInstallPanel clusterId={c.id} clusterName={c.name} summary={summary} reporting={!!c.lastSeenAt} />}
            <div role="list" aria-label="Agent checks">
              <CheckRow status={c.lastSeenAt ? "passed" : "waiting"} pill={c.lastSeenAt ? ago(c.lastSeenAt) : "Waiting for the agent"} label="First report received" message={c.lastSeenAt ? undefined : "Checked every 5 s."} />
              <CheckRow
                status={c.lastSeenAt ? "passed" : "pending"}
                pill={c.lastSeenAt ? "Connected" : "After the first report"}
                label={c.lastSeenAt ? `Kubernetes ${c.kubeVersion ?? "?"} · ${c.releases} release${c.releases === 1 ? "" : "s"} · ${c.crds} CRD${c.crds === 1 ? "" : "s"}` : "Kubernetes version, releases and CRDs"}
              />
              {(c.driver === "flux" || c.driver === "argocd") && (
                <CheckRow status={c.bootstrap?.readyAt ? "passed" : "pending"} pill={c.bootstrap?.readyAt ? "Confirmed" : "In the cluster step"} label={<>{c.driver === "flux" ? "Flux Kustomization" : "Application"} <code className="font-mono text-xs">charthouse-{c.name}</code> Ready</>} />
              )}
            </div>
            {!c.lastSeenAt && <AutoRefresh ms={5000} />}
          </StepCard>
        </>
      )}
      <SettingsLink id="agent" />
      <StepNav status={status} active="agent" />
    </StepLayout>
  );
}

// ---------------------------------------------------------------------------
// Existing releases

export async function ExistingStep({ status }: { status: Status }) {
  let data: Awaited<ReturnType<ReturnType<typeof api>["setup"]["existingReleases"]>> | null = null;
  let error: string | null = null;
  try {
    data = await api().setup.existingReleases({});
  } catch (err) {
    error = errorMessage(err);
  }
  const reporting = data?.clusters.filter((c) => c.reporting) ?? [];
  const names = reporting.map((c) => c.name).join(", ");
  return (
    <StepLayout aside={<AsideCard title="Optional">Nothing here is required to finish setup. Charthouse shows every release either way; adopt the ones you want it to upgrade and remove. You can do this any time from the cluster page.</AsideCard>}>
      <StepHeading title="Releases already running">
        {data && data.releases.length
          ? `The agent found ${data.releases.length} release${data.releases.length === 1 ? "" : "s"} on ${names} that Charthouse doesn't deliver yet. Adopt the ones you want Charthouse to upgrade and remove.`
          : "Releases the agent finds that Charthouse doesn't deliver yet show up here."}
      </StepHeading>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {data && !reporting.length && (
        <StepCard title="Waiting for the agent">
          <p className="text-muted">No agent has reported yet. Once it does, its releases appear here.</p>
          <Link href="/setup?step=agent" className={`${secondaryBtn} justify-self-start`}>
            Install the agent
          </Link>
          <AutoRefresh ms={10_000} />
        </StepCard>
      )}
      {data && reporting.length > 0 && !data.releases.length && (
        <StepCard title="Nothing to adopt" pill={<Badge tone="safe">All delivered by Charthouse</Badge>}>
          <p className="text-muted">Every release the agent reports is already delivered by Charthouse, or there are none yet.</p>
        </StepCard>
      )}
      {data && data.releases.length > 0 && (
        <StepCard>
          <ExistingReleasesForm releases={data.releases} />
        </StepCard>
      )}
      <StepNav status={status} active="existing" />
    </StepLayout>
  );
}

// ---------------------------------------------------------------------------
// Chart secrets (only if used)

export async function SecretsStep({ status }: { status: Status }) {
  const [keys, stores] = await Promise.all([api().secrets.ageKeys().catch(() => []), api().secrets.stores().catch(() => [])]);
  const clusters = status.clusters.map((c) => ({ id: c.id, name: c.name }));
  return (
    <StepLayout aside={HOLDS}>
      <StepHeading title="Chart secrets">How chart secrets reach your clusters. By reference only: Charthouse keeps age public keys and store names, never a private key or a plaintext secret.</StepHeading>
      <StepCard title="SOPS: age public keys" pill={<Badge>{keys.length} registered</Badge>}>
        <p className="text-muted">Public keys only. Chart secrets are encrypted in your browser to these keys and decrypted in the cluster (Flux, KSOPS or the agent). Charthouse refuses private keys.</p>
        {keys.length > 0 && (
          <ul className="grid gap-1 text-sm">
            {keys.map((k) => (
              <li key={k.id}>
                <span className="font-medium">{k.name}</span> <span className="text-muted">· {k.scopeLabel} ·</span> <code className="font-mono text-xs break-all">{k.recipient}</code>
              </li>
            ))}
          </ul>
        )}
        <AgeKeyForm clusters={clusters} />
      </StepCard>
      <StepCard title="External Secrets: the store to reference" pill={<Badge>{stores.length} set</Badge>}>
        <p className="text-muted">Charthouse writes ExternalSecret references, never values, and never creates the store.</p>
        {stores.length > 0 && (
          <ul className="grid gap-1 text-sm">
            {stores.map((s) => (
              <li key={s.id}>
                <code className="font-mono text-xs">
                  {s.kind}/{s.nameTemplate}
                </code>{" "}
                <span className="text-muted">
                  · {s.scopeLabel} · {s.provider}
                </span>
              </li>
            ))}
          </ul>
        )}
        <StoreForm clusters={clusters} />
      </StepCard>
      <SettingsLink id="secrets" />
      <AutoRefresh ms={15_000} />
      <StepNav status={status} active="secrets" />
    </StepLayout>
  );
}

// ---------------------------------------------------------------------------
// Publishing (only for authored charts)

export async function PublishingStep({ status }: { status: Status }) {
  const registries = await api().registries.list().catch(() => []);
  return (
    <StepLayout aside={HOLDS}>
      <StepHeading title="Publishing">Where charts authored in Charthouse are published for clusters to pull. Push credentials stay in a secret named by credentialsRef; published tags are never overwritten.</StepHeading>
      <StepCard title="Registries" pill={<Badge>By reference only</Badge>}>
        {registries.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] border-collapse text-left">
              <thead className="text-muted">
                <tr>
                  <th className="py-1.5 font-medium">Registry</th>
                  <th className="py-1.5 font-medium">credentialsRef</th>
                  <th className="py-1.5 font-medium">Check</th>
                </tr>
              </thead>
              <tbody>
                {registries.map((r) => (
                  <tr key={r.id} className="border-t border-line/70 align-top">
                    <td className="py-2 font-mono text-xs">{r.url}</td>
                    <td className="py-2 font-mono text-xs">{r.credentialsRef ?? <span className="text-muted">anonymous</span>}</td>
                    <td className="py-2">
                      <RegistryCheckButton id={r.id} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-muted">No registries yet. Charts authored in Charthouse need one before clusters can install them.</p>
        )}
        <details open={!registries.length}>
          <summary className="cursor-pointer font-medium">Add a registry</summary>
          <div className="mt-3">
            <AddRegistry />
          </div>
        </details>
      </StepCard>
      <SettingsLink id="publishing" />
      <AutoRefresh ms={15_000} />
      <StepNav status={status} active="publishing" />
    </StepLayout>
  );
}
