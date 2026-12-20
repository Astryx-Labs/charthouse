import "server-only";

import type { AgentInstallSummary, ArgoClusterSettings, ExistingRelease, InstallSettings, SetupStatus } from "@charthouse/contracts";
import { ARGO_DEFAULTS } from "@charthouse/core/argocd";
import { agentAccess, isDirect, renderAgentValues } from "@charthouse/core/agent-install";
import { choiceDefaults, notNeededBecause, setupProgressOf, type SetupChoices, type SetupDriver, type TeamSize } from "@charthouse/core/setup-steps";
import { ORPCError } from "@orpc/client";

/**
 * The setup wizard in mock mode, with state kept in this process (nothing is stored), so the whole flow can be
 * walked without an API: choices, a registered cluster, its install settings, a generated install, and the agent
 * "connecting" a few seconds after the install is generated (6 releases, 87 CRDs, as in the approved mock).
 * MOCK_SIGNING=1 pretends the API has a command-signing key.
 */
type MockCluster = { id: string; name: string; environment: string | null; driver: SetupDriver; repoId: string | null; mintedAt: number | null; settings: InstallSettings; argocd: ArgoClusterSettings | null };

const state = {
  choices: { drivers: [] as SetupDriver[], teamSize: null as TeamSize | null, chartSecrets: false, authoring: false },
  clusters: [] as MockCluster[],
  skipped: new Set<string>(),
  dismissed: false,
  adopted: new Set<string>(),
};

const PUBLIC_KEY = "MCowBQYDK2VwAyEAmockmockmockmockmockmockmockmockmockmockmoc=";
const signing = () => process.env.MOCK_SIGNING === "1";
const CONNECT_AFTER_MS = 8_000;
const reporting = (c: MockCluster) => c.mintedAt !== null && Date.now() - c.mintedAt > CONNECT_AFTER_MS;

const RELEASES: { namespace: string; name: string; chart: string; version: string; inCatalog: boolean; automation: "flux" | null; url: string | null }[] = [
  { namespace: "blog", name: "blog", chart: "blog", version: "0.4.2", inCatalog: true, automation: "flux", url: null },
  { namespace: "storefront", name: "storefront", chart: "storefront", version: "1.8.0", inCatalog: true, automation: "flux", url: null },
  { namespace: "billing-api", name: "billing-api", chart: "billing-api", version: "0.99.58", inCatalog: true, automation: "flux", url: null },
  { namespace: "infrastructure", name: "nginx-ingress", chart: "ingress-nginx", version: "4.11.3", inCatalog: true, automation: null, url: "https://kubernetes.github.io/ingress-nginx" },
  { namespace: "flux-system", name: "external-secrets", chart: "external-secrets", version: "0.10.4", inCatalog: false, automation: null, url: "https://charts.external-secrets.io" },
  { namespace: "kube-system", name: "cilium", chart: "cilium", version: "1.16.5", inCatalog: false, automation: null, url: "https://helm.cilium.io" },
];

const defaultSettings = (id: string, driver: SetupDriver): InstallSettings => ({
  clusterId: id,
  driver,
  fluxSource: { namespace: "flux-system", name: "flux-system" },
  fluxSourceFrom: "default",
  detectedSources: [],
  sopsSecret: null,
  namespaces: [],
  applyCrds: false,
  helmHistory: isDirect(driver),
  migrateStorage: false,
  sopsAgeKey: false,
  inClusterHub: false,
  saved: false,
});

function effectiveChoices(): SetupChoices {
  const c = state.choices;
  return { ...c, drivers: c.drivers.length ? c.drivers : [...new Set(state.clusters.map((x) => x.driver))] };
}

function undelivered(c: MockCluster) {
  if (!reporting(c)) return 0;
  return RELEASES.filter((r) => !state.adopted.has(`${c.id}|${r.namespace}|${r.name}`)).length;
}

export function mockSetupStatus(githubApp: SetupStatus["githubApp"], charts: number): SetupStatus {
  const choices = effectiveChoices();
  const reportingClusters = state.clusters.filter(reporting);
  const done = {
    owner: true,
    delivery: choices.drivers.length > 0,
    git: false,
    repo: false,
    signing: signing(),
    cluster: state.clusters.some((c) => isDirect(c.driver) || c.repoId),
    agent: reportingClusters.length > 0,
    existing: reportingClusters.length > 0 && reportingClusters.every((c) => undelivered(c) === 0),
    secrets: false,
    publishing: false,
  };
  const p = setupProgressOf(choices, done, state.skipped);
  return {
    steps: p.steps.map((s) => ({ id: s.id, state: s.state, optional: s.optional, notNeeded: notNeededBecause(s.id, choices) })),
    current: p.current,
    complete: p.complete,
    dismissed: state.dismissed,
    choices: { ...choices, drivers: [...choices.drivers], chosen: state.choices.drivers.length > 0 },
    defaults: choiceDefaults(choices),
    signing: signing() ? { enabled: true, state: "ok", message: "key mock-key" } : { enabled: false, state: "missing", message: "No key at /var/run/secrets/charthouse/command-signing/private-key.pem (mock)" },
    githubApp,
    repos: [],
    clusters: state.clusters.map((c) => ({
      id: c.id,
      name: c.name,
      environment: c.environment,
      driver: c.driver,
      repoId: c.repoId,
      lastSeenAt: reporting(c) ? new Date(c.mintedAt! + CONNECT_AFTER_MS).toISOString() : null,
      kubeVersion: reporting(c) ? "v1.34.5" : null,
      agentVersion: reporting(c) ? "0.5.0" : null,
      releases: reporting(c) ? RELEASES.length : 0,
      crds: reporting(c) ? 87 : 0,
      undelivered: undelivered(c),
      bootstrap: null,
      argocd: c.argocd,
    })),
    registries: 0,
    charts,
    ageKeys: 0,
    secretStores: 0,
  };
}

const find = (id: string) => {
  const c = state.clusters.find((x) => x.id === id);
  if (!c) throw new ORPCError("NOT_FOUND", { status: 404, message: "Cluster not found" });
  return c;
};

function summary(c: MockCluster): AgentInstallSummary {
  const s = c.settings;
  const input = { driver: c.driver, namespaces: s.namespaces, applyCrds: s.applyCrds, admissionPolicies: false, helmHistory: s.helmHistory, migrateStorage: s.migrateStorage, migrateGroups: [], sopsAgeKey: s.sopsAgeKey, externalSecrets: state.choices.chartSecrets, commandPublicKey: signing() ? PUBLIC_KEY : null };
  return {
    settings: s,
    access: agentAccess(input),
    hubUrl: s.inClusterHub ? "http://charthouse-api.charthouse.svc.cluster.local:3001" : "https://charthouse.example.com",
    image: "ghcr.io/astryx-labs/charthouse:v0.5.0-agent",
    commandPublicKey: signing() ? PUBLIC_KEY : null,
    commandKeyIncluded: signing() && (isDirect(c.driver) || s.migrateStorage),
    pendingUntil: c.mintedAt && !reporting(c) ? new Date(c.mintedAt + 3_600_000).toISOString() : null,
  };
}

export function mockSetup(githubApp: SetupStatus["githubApp"], charts: number) {
  return {
    status: async () => mockSetupStatus(githubApp, charts),
    skip: async ({ step, skipped }: { step: string; skipped: boolean }) => {
      if (skipped) state.skipped.add(step);
      else state.skipped.delete(step);
      return { ok: true as const };
    },
    dismiss: async ({ dismissed }: { dismissed: boolean }) => {
      state.dismissed = dismissed;
      return { ok: true as const };
    },
    saveChoices: async (input: { drivers: SetupDriver[]; teamSize: TeamSize; chartSecrets?: boolean; authoring?: boolean }) => {
      state.choices = { drivers: input.drivers, teamSize: input.teamSize, chartSecrets: !!input.chartSecrets, authoring: !!input.authoring };
      return { drivers: input.drivers, teamSize: input.teamSize };
    },
    registerCluster: async (input: { name: string; environment?: string; driver: SetupDriver; repoId?: string; argocd?: ArgoClusterSettings }) => {
      if (state.clusters.some((c) => c.name === input.name)) throw new ORPCError("CONFLICT", { status: 409, message: `A cluster named ${input.name} already exists` });
      const id = `00000000-0000-4000-8000-${(0xc100 + state.clusters.length).toString(16).padStart(12, "0")}`;
      state.clusters.push({ id, name: input.name, environment: input.environment ?? null, driver: input.driver, repoId: input.repoId ?? null, mintedAt: null, settings: defaultSettings(id, input.driver), argocd: input.driver === "argocd" ? (input.argocd ?? structuredClone(ARGO_DEFAULTS)) : null });
      return { id, environmentAdded: !!input.environment };
    },
    agentInstall: async ({ clusterId }: { clusterId: string }) => summary(find(clusterId)),
    saveInstallSettings: async ({ clusterId, ...changes }: { clusterId: string } & Partial<Omit<InstallSettings, "clusterId">>) => {
      const c = find(clusterId);
      const direct = isDirect(c.driver);
      const next = { ...c.settings, ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)), saved: true } as InstallSettings;
      if (!direct) Object.assign(next, { namespaces: [], applyCrds: false, sopsAgeKey: false });
      if (next.namespaces.some((n) => !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(n))) throw new ORPCError("INVALID_CHART", { status: 422, message: "namespaces: lowercase letters, digits and dashes" });
      next.namespaces = [...new Set(next.namespaces)].sort();
      if (next.fluxSourceFrom !== "saved" && changes.fluxSource) next.fluxSourceFrom = "saved";
      c.settings = next;
      return next;
    },
    mintAgentInstall: async ({ clusterId }: { clusterId: string }) => {
      const c = find(clusterId);
      c.mintedAt = Date.now();
      const token = "chboot_mockmockmockmockmockmockmock";
      const s = summary(c);
      const url = `https://charthouse.example.com/api/agent/install/${c.id}.yaml?token=${token}`;
      const valuesYaml = renderAgentValues({
        clusterId: c.id,
        clusterName: c.name,
        driver: c.driver,
        hubUrl: s.hubUrl,
        image: s.image,
        bootstrapToken: token,
        commandPublicKey: s.commandPublicKey,
        namespaces: c.settings.namespaces,
        applyCrds: c.settings.applyCrds,
        admissionPolicies: false,
        helmHistory: c.settings.helmHistory,
        migrateStorage: c.settings.migrateStorage,
        migrateGroups: [],
        sopsAgeKey: c.settings.sopsAgeKey,
        externalSecrets: state.choices.chartSecrets,
      });
      return { token, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), url, applyCommand: `kubectl apply -f "${url}"`, valuesYaml, clusterName: c.name };
    },
    existingReleases: async () => ({
      clusters: state.clusters.map((c) => ({ id: c.id, name: c.name, driver: c.driver, reporting: reporting(c) })),
      releases: state.clusters.filter(reporting).flatMap((c) =>
        RELEASES.filter((r) => !state.adopted.has(`${c.id}|${r.namespace}|${r.name}`)).map(
          (r): ExistingRelease => ({
            clusterId: c.id,
            cluster: c.name,
            driver: c.driver,
            namespace: r.namespace,
            name: r.name,
            chart: r.chart,
            version: r.version,
            managedBy: c.driver === "argocd" ? "argocd" : isDirect(c.driver) ? "helm" : "flux",
            deliveredBy: isDirect(c.driver) ? "outside" : "gitops",
            adoptable: true,
            chartId: r.inCatalog ? "00000000-0000-4000-8000-00000000c0de" : null,
            versionInCatalog: r.inCatalog,
            importHref: `/charts/import?${new URLSearchParams({ chart: r.chart, version: r.version, ...(r.url ? { repo: r.url } : {}) })}`,
            automation: c.driver === "flux" ? r.automation : null,
          }),
        ),
      ),
    }),
    /** Setup's clusters only: an adoption plan "created" (nothing is stored beyond this process). */
    adopt: (input: { clusterId: string; namespace: string; name: string }) => {
      if (!state.clusters.some((c) => c.id === input.clusterId)) return null;
      state.adopted.add(`${input.clusterId}|${input.namespace}|${input.name}`);
      return { ref: `R-${200 + state.adopted.size}` };
    },
    signing: () => (signing() ? { enabled: true, publicKey: PUBLIC_KEY, keyId: "mock-key" } : { enabled: false, publicKey: null, keyId: null }),
  };
}
