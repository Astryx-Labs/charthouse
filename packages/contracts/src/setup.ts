/**
 * Contract for the first-run setup wizard (/setup). Merged into the main
 * contract in ./index.ts. Every procedure needs a signed-in member; changes
 * need an owner or admin. Creating the first owner is not here: it happens
 * before anyone can sign in (POST /api/auth/setup/owner on the API, with the
 * one-time setup code from its log).
 *
 * Nothing here carries a secret: the GitHub App's ID (not a secret) is saved,
 * its private key never leaves the mounted secret file. The one exception is
 * the agent bootstrap token, minted by an owner/admin and returned once (only
 * its hash is stored); it works one time, within an hour.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { ArgoClusterSettings } from "./argocd";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  INVALID_CHART: { status: 422, message: "Invalid input" },
  SOURCE_UNREACHABLE: { status: 502, message: "Could not reach the repository" },
  CONFLICT: { status: 409, message: "Conflict" },
});

const ok = z.object({ ok: z.literal(true) });

export const SetupStepId = z.enum(["owner", "delivery", "git", "repo", "signing", "cluster", "agent", "existing", "secrets", "publishing"]);
export type SetupStepId = z.infer<typeof SetupStepId>;

const SetupDriver = z.enum(["flux", "argocd", "helm", "managed"]);
export const TeamSize = z.enum(["solo", "team", "organization"]);
export type TeamSize = z.infer<typeof TeamSize>;

export const BootstrapState = z.object({
  branch: z.string(),
  prUrl: z.string().nullable(),
  namespaces: z.array(z.string()),
  openedAt: z.string(),
  openedBy: z.string(),
  mergedAt: z.string().nullable(),
  /** repo: the bootstrap file is on the base branch. manual: a person said so. */
  mergedVia: z.enum(["repo", "manual"]).nullable(),
  readyAt: z.string().nullable(),
  readyBy: z.string().nullable(),
});

export const GithubAppStatus = z.object({
  appId: z.string().nullable(),
  /** env: GITHUB_APP_ID on the API (wins). settings: saved for this organization. */
  appIdFrom: z.enum(["env", "settings"]).nullable(),
  slug: z.string().nullable(),
  htmlUrl: z.string().nullable(),
  installUrl: z.string().nullable(),
  key: z.object({ state: z.enum(["missing", "unreadable", "invalid", "ok"]), path: z.string(), message: z.string() }),
  configured: z.boolean(),
});

export const SetupStatus = z.object({
  /** not_needed: the delivery choices don't need this step (notNeeded says why); still reachable from Settings. */
  steps: z.array(z.object({ id: SetupStepId, state: z.enum(["done", "skipped", "todo", "not_needed"]), optional: z.boolean(), notNeeded: z.string().nullable() })),
  /** The first step still to do. */
  current: SetupStepId,
  /** Every required step is done or skipped (or the organization finished the earlier wizard). */
  complete: z.boolean(),
  dismissed: z.boolean(),
  /** How the organization delivers. chosen false: not saved yet, drivers inferred from the registered clusters. */
  choices: z.object({ drivers: z.array(SetupDriver), teamSize: TeamSize.nullable(), chartSecrets: z.boolean(), authoring: z.boolean(), chosen: z.boolean() }),
  /** What the choices drive: offer single-operator mode ("just me" + a direct driver); hide the wizard (an organization). */
  defaults: z.object({ offerSingleOperator: z.boolean(), wizardHidden: z.boolean() }),
  /** The API has a command-signing key (the signing step). */
  signing: z.object({
    enabled: z.boolean(),
    /** The key file's state, re-read when it changes (no restart): ok, dev, missing, unreadable, invalid, or off (not configured). Null: unknown. */
    state: z.enum(["ok", "missing", "unreadable", "invalid", "off", "dev"]).nullable(),
    message: z.string().nullable(),
  }),
  githubApp: GithubAppStatus,
  repos: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      provider: z.enum(["github", "gitlab", "gitea", "local"]),
      url: z.string(),
      baseBranch: z.string(),
      pathPrefix: z.string(),
      auth: z.enum(["app", "token"]),
      credentialsRef: z.string().nullable(),
    }),
  ),
  clusters: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      environment: z.string().nullable(),
      driver: z.enum(["flux", "argocd", "helm", "managed"]),
      repoId: z.uuid().nullable(),
      lastSeenAt: z.iso.datetime().nullable(),
      kubeVersion: z.string().nullable(),
      agentVersion: z.string().nullable(),
      releases: z.number().int(),
      crds: z.number().int(),
      /** Releases the agent reports that Charthouse doesn't deliver (the existing releases step). */
      undelivered: z.number().int(),
      bootstrap: BootstrapState.nullable(),
      /** Argo CD clusters: their Argo CD settings, defaults filled in (null for other drivers). */
      argocd: ArgoClusterSettings.nullable().default(null),
    }),
  ),
  registries: z.number().int(),
  charts: z.number().int(),
  ageKeys: z.number().int(),
  secretStores: z.number().int(),
});
export type SetupStatus = z.infer<typeof SetupStatus>;

export const SetupCheck = z.object({ id: z.string(), label: z.string(), status: z.enum(["passed", "failed", "waiting"]), message: z.string() });

const BootstrapFile = z.object({ path: z.string(), content: z.string(), note: z.string() });

const k8sName = z.string().min(1).max(253);

/** What a cluster's generated agent install includes (names and choices only, never a key or token). */
export const InstallSettings = z.object({
  clusterId: z.uuid(),
  driver: SetupDriver,
  /** Flux: the GitRepository with Charthouse's folder. fluxSourceFrom: saved, found by the agent, or the default flux-system/flux-system. */
  fluxSource: z.object({ namespace: k8sName, name: k8sName }),
  fluxSourceFrom: z.enum(["saved", "agent", "default"]),
  detectedSources: z.array(z.object({ namespace: z.string(), name: z.string(), url: z.string().nullable() })),
  /** Flux: the SOPS decryption Secret (null: none, or sops-age when the organization has age keys). */
  sopsSecret: z.string().nullable(),
  /** Helm / managed: namespaces Charthouse may deploy to (a RoleBinding each). */
  namespaces: z.array(z.string()),
  applyCrds: z.boolean(),
  /** Read Helm release history (release Secrets). Needed by Helm / managed. */
  helmHistory: z.boolean(),
  migrateStorage: z.boolean(),
  /** Helm / managed with SOPS chart secrets: mount the charthouse-sops-age Secret. */
  sopsAgeKey: z.boolean(),
  /** The agent reaches Charthouse on the in-cluster service address. */
  inClusterHub: z.boolean(),
  saved: z.boolean(),
});
export type InstallSettings = z.infer<typeof InstallSettings>;

export const AgentInstallSummary = z.object({
  settings: InstallSettings,
  /** Exactly what the bundle grants, and what it doesn't. */
  access: z.object({ included: z.array(z.string()), excluded: z.array(z.string()) }),
  hubUrl: z.string(),
  image: z.string(),
  commandPublicKey: z.string().nullable(),
  /** COMMAND_PUBLIC_KEY goes into the bundle (direct drivers, or storage migrations). */
  commandKeyIncluded: z.boolean(),
  /** A minted install token is still usable until then (null: none). */
  pendingUntil: z.iso.datetime().nullable(),
});
export type AgentInstallSummary = z.infer<typeof AgentInstallSummary>;

export const ExistingRelease = z.object({
  clusterId: z.uuid(),
  cluster: z.string(),
  driver: SetupDriver,
  namespace: z.string(),
  name: z.string(),
  chart: z.string(),
  version: z.string(),
  managedBy: z.enum(["helm", "flux", "argocd"]),
  /** gitops: your repo applies it; outside: installed outside Git. */
  deliveredBy: z.enum(["gitops", "outside"]),
  /** The cluster's driver can adopt this release's controller. */
  adoptable: z.boolean(),
  /** The chart in the catalog (null: import it first), and whether the running version is imported. */
  chartId: z.uuid().nullable(),
  versionInCatalog: z.boolean(),
  /** The import page, pre-filled with what the agent reports. */
  importHref: z.string(),
  /** Image automation detected (keep-current's detection). */
  automation: z.enum(["flux", "argocd-image-updater"]).nullable(),
});
export type ExistingRelease = z.infer<typeof ExistingRelease>;
const namespaces = z.array(z.string().max(63)).max(20);

export const setupContract = {
  setup: {
    status: base.output(SetupStatus),
    /** Skip a step, or take the skip back (owners/admins). */
    skip: base.input(z.object({ step: SetupStepId, skipped: z.boolean() })).output(ok),
    /** Hide the wizard (no more redirects after sign-in), or bring it back (owners/admins). */
    dismiss: base.input(z.object({ dismissed: z.boolean() })).output(ok),
    /** Save this organization's GitHub App ID (owners/admins). Not a secret; GITHUB_APP_ID on the API wins when set. */
    saveGithubAppId: base.input(z.object({ appId: z.string().regex(/^\d{1,12}$/, "Digits only") })).output(ok),
    /**
     * The GitHub App's live checks: App ID saved, key readable and parses, and
     * (with a repo URL) an installation token minted with contents: write, the
     * real write test.
     */
    githubAppChecks: base.input(z.object({ repoUrl: z.string().max(500).optional() }).default({})).output(z.object({ checks: z.array(SetupCheck), status: GithubAppStatus })),
    /**
     * How the organization delivers (at least one driver) and who uses it (owners/admins). Decides which steps apply.
     * environmentTemplate: also create the dev → staging → prod stages (otherwise environments come from clusters).
     */
    saveChoices: base
      .input(z.object({ drivers: z.array(SetupDriver).min(1).max(4), teamSize: TeamSize, chartSecrets: z.boolean().default(false), authoring: z.boolean().default(false), environmentTemplate: z.boolean().default(false) }))
      .output(z.object({ drivers: z.array(SetupDriver), teamSize: TeamSize })),
    /** Register a cluster from setup (owners/admins): Flux / Argo CD connected to the repo, its environment created as a stage when new. */
    registerCluster: base
      .input(z.object({ name: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63), environment: z.string().max(63).optional(), driver: SetupDriver, repoId: z.uuid().optional(), argocd: ArgoClusterSettings.optional() }))
      .output(z.object({ id: z.uuid(), environmentAdded: z.boolean() })),
    /** The cluster's agent install: settings, what it grants and doesn't, hub URL, image, command public key. */
    agentInstall: base.input(z.object({ clusterId: z.uuid() })).output(AgentInstallSummary),
    /** Save what the cluster's agent install includes (owners/admins). Re-apply the bundle afterwards. */
    saveInstallSettings: base
      .input(
        z.object({
          clusterId: z.uuid(),
          fluxSource: z.object({ namespace: k8sName, name: k8sName }).optional(),
          sopsSecret: z.string().max(253).nullable().optional(),
          namespaces: z.array(z.string().max(63)).max(50).optional(),
          applyCrds: z.boolean().optional(),
          helmHistory: z.boolean().optional(),
          migrateStorage: z.boolean().optional(),
          sopsAgeKey: z.boolean().optional(),
          inClusterHub: z.boolean().optional(),
        }),
      )
      .output(InstallSettings),
    /**
     * Mint a one-time bootstrap token and the install for it (owners/admins): the kubectl command (bundle URL with
     * the token), and a values file for charts/charthouse-agent. Shown once; works once, within an hour.
     */
    mintAgentInstall: base
      .input(z.object({ clusterId: z.uuid() }))
      .output(z.object({ token: z.string(), expiresAt: z.iso.datetime(), url: z.string(), applyCommand: z.string(), valuesYaml: z.string(), clusterName: z.string() })),
    /** Releases the agents report that Charthouse doesn't deliver, with what adopting each takes. */
    existingReleases: base
      .input(z.object({ clusterId: z.uuid().optional() }).default({}))
      .output(z.object({ clusters: z.array(z.object({ id: z.uuid(), name: z.string(), driver: SetupDriver, reporting: z.boolean() })), releases: z.array(ExistingRelease) })),
    /** The bootstrap pull request's files for a Flux / Argo CD cluster, merged with the repo's base branch. Writes nothing. */
    bootstrapPreview: base
      .input(z.object({ clusterId: z.uuid(), namespaces }))
      .output(z.object({ files: z.array(BootstrapFile), name: z.string(), branch: z.string(), bootstrapPath: z.string(), rootLine: z.string(), applyCommand: z.string(), readyCommand: z.string() })),
    /** Open (or update) the bootstrap pull request (owners/admins). Never commits to the base branch. */
    bootstrapOpen: base.input(z.object({ clusterId: z.uuid(), namespaces })).output(BootstrapState.extend({ changed: z.boolean(), files: z.array(z.string()) })),
    /** Re-read the base branch: is the bootstrap merged yet? */
    bootstrapRefresh: base.input(z.object({ clusterId: z.uuid() })).output(BootstrapState.nullable()),
    /** A person confirms the PR is merged, or the Kustomization / Application is Ready (owners/admins). */
    bootstrapConfirm: base.input(z.object({ clusterId: z.uuid(), what: z.enum(["merged", "ready"]) })).output(BootstrapState),
  },
};
