/**
 * The generated agent install: one manifest bundle with exactly the access a
 * cluster's choices need, and nothing to edit by hand. Served by the API at
 * GET /api/agent/install/<clusterId>.yaml?token=… (one-time bootstrap token).
 *
 *   always     Namespace charthouse-agent, ServiceAccount, the read-only
 *              ClusterRole (CRDs, Flux HelmReleases / sources / Kustomizations /
 *              image automation, Argo CD Applications, workloads, events),
 *              the bootstrap Secret (the one-time token), an empty token Secret
 *              the agent may patch (its own long-lived token, nothing else),
 *              and the Deployment with the hub URL and cluster id filled in.
 *   helmHistory    list Secrets cluster-wide (Helm stores releases there),
 *              COLLECT_HELM_SECRETS=true. Direct drivers need it.
 *   direct     a RoleBinding to `admin` in each listed namespace (never
 *              cluster-wide), COMMAND_PUBLIC_KEY, helm state dir.
 *   applyCrds  create/patch CustomResourceDefinitions (cluster-scoped).
 *   admissionPolicies  get/create/patch/delete Sigstore ClusterImagePolicies and
 *              Kyverno ClusterPolicies (cluster-scoped), for signed
 *              apply-admission-policy commands; follows the cluster's
 *              "admission policies" opt-in (direct drivers only).
 *   migrateStorage  patch CRD status and get/list/update the custom resources of
 *              the CRD groups the agent reported (no wildcard).
 *   sopsAgeKey mount the charthouse-sops-age Secret (created in the cluster by
 *              the operator; Charthouse never sees the key).
 *   externalSecrets  get/create/patch ExternalSecrets in the listed namespaces.
 *
 * Pure: the caller supplies the hub URL, image, token and public key.
 */
import { stringify } from "yaml";

import type { SetupDriver } from "./setup-steps";

export const AGENT_NAMESPACE = "charthouse-agent";
export const AGENT_NAME = "charthouse-agent";
/** The Secret the agent writes its long-lived token into (the only object it may change). */
export const AGENT_TOKEN_SECRET = "charthouse-agent-token";
/** The Secret holding the one-time bootstrap token. */
export const AGENT_BOOTSTRAP_SECRET = "charthouse-agent-bootstrap";
export const SOPS_AGE_SECRET = "charthouse-sops-age";

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** A CRD API group (DNS subdomain). */
const GROUP = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$/;

export type AgentInstallInput = {
  clusterId: string;
  clusterName: string;
  driver: SetupDriver;
  /** Where the agent reaches the hub's /api/agent/* (public agent URL, or the in-cluster service address). */
  hubUrl: string;
  /** Full image reference (repository:tag). */
  image: string;
  /** The one-time bootstrap token (null for a values file the person fills from the UI). */
  bootstrapToken: string | null;
  /** The hub's command signing public key (base64 SPKI); null when the hub has none. */
  commandPublicKey: string | null;
  /** Direct drivers: namespaces Charthouse may deploy to. */
  namespaces: readonly string[];
  applyCrds: boolean;
  /** Direct drivers: the cluster's "admission policies" opt-in (apply-admission-policy commands). */
  admissionPolicies: boolean;
  helmHistory: boolean;
  migrateStorage: boolean;
  /** Custom resource groups a storage migration may rewrite (from the agent's CRD report). */
  migrateGroups: readonly string[];
  sopsAgeKey: boolean;
  externalSecrets: boolean;
};

export type AgentAccess = { included: string[]; excluded: string[] };

export const isDirect = (driver: SetupDriver) => driver === "helm" || driver === "managed";

/** Validate namespaces for direct delivery (a RoleBinding each). */
export function checkDeployNamespaces(input: readonly string[]): { namespaces: string[] } | { error: string } {
  const out = [...new Set(input.map((n) => n.trim()).filter(Boolean))].sort();
  if (out.length > 50) return { error: "At most 50 namespaces" };
  for (const n of out) {
    if (!DNS_LABEL.test(n)) return { error: `${n}: a namespace is lowercase letters, digits and dashes (63 at most)` };
    if (n === AGENT_NAMESPACE) return { error: `${n} is the agent's own namespace` };
  }
  return { namespaces: out };
}

/** The read-only rules every agent gets. */
export const READ_ONLY_RULES = [
  { apiGroups: ["apiextensions.k8s.io"], resources: ["customresourcedefinitions"], verbs: ["get", "list"] },
  { apiGroups: ["helm.toolkit.fluxcd.io"], resources: ["helmreleases"], verbs: ["get", "list"] },
  { apiGroups: ["argoproj.io"], resources: ["applications"], verbs: ["get", "list"] },
  { apiGroups: ["source.toolkit.fluxcd.io"], resources: ["helmrepositories", "ocirepositories", "gitrepositories"], verbs: ["get", "list"] },
  { apiGroups: ["kustomize.toolkit.fluxcd.io"], resources: ["kustomizations"], verbs: ["get", "list"] },
  { apiGroups: ["image.toolkit.fluxcd.io"], resources: ["imagepolicies", "imageupdateautomations"], verbs: ["get", "list"] },
  { apiGroups: ["apps"], resources: ["deployments", "statefulsets", "daemonsets", "replicasets"], verbs: ["list"] },
  { apiGroups: [""], resources: ["pods", "services", "configmaps", "serviceaccounts", "events"], verbs: ["list"] },
  { apiGroups: ["batch"], resources: ["jobs", "cronjobs"], verbs: ["list"] },
  { apiGroups: ["networking.k8s.io"], resources: ["ingresses"], verbs: ["list"] },
  { apiGroups: ["policy"], resources: ["poddisruptionbudgets"], verbs: ["list"] },
  { apiGroups: ["autoscaling"], resources: ["horizontalpodautoscalers"], verbs: ["list"] },
  { apiGroups: ["aquasecurity.github.io"], resources: ["vulnerabilityreports"], verbs: ["list"] },
];

const labels = { "app.kubernetes.io/name": AGENT_NAME, "app.kubernetes.io/managed-by": "charthouse" };
const meta = (name: string, namespace?: string) => ({ name, ...(namespace ? { namespace } : {}), labels });
const subject = [{ kind: "ServiceAccount", name: AGENT_NAME, namespace: AGENT_NAMESPACE }];
const clusterRole = (name: string, rules: unknown[]) => ({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: meta(name), rules });
const clusterBinding = (name: string, role: string) => ({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRoleBinding", metadata: meta(name), roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: role }, subjects: subject });
const roleBinding = (name: string, namespace: string, role: string) => ({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: meta(name, namespace), roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: role }, subjects: subject });

/** Exactly what the bundle grants and doesn't, in words (the page shows both lists). */
export function agentAccess(input: Pick<AgentInstallInput, "driver" | "namespaces" | "applyCrds" | "admissionPolicies" | "helmHistory" | "migrateStorage" | "migrateGroups" | "sopsAgeKey" | "externalSecrets" | "commandPublicKey">): AgentAccess {
  const direct = isDirect(input.driver);
  const included = ["Read-only: CRDs, Flux HelmReleases and sources, Kustomizations, image automation, Argo CD Applications, workloads and events"];
  const excluded: string[] = [];
  if (input.helmHistory) included.push("Read Secrets cluster-wide (Helm keeps release history there; release values are never sent)");
  else excluded.push("Secret access (plain-Helm releases aren't seen)");
  if (direct && input.namespaces.length) included.push(`Deploy (admin) in ${input.namespaces.join(", ")} only`);
  else excluded.push(direct ? "Write access: no namespaces listed yet" : "Write access");
  if (direct && input.applyCrds) included.push("Apply CustomResourceDefinitions (cluster-scoped; still needs the cluster's opt-in)");
  else excluded.push("CRD apply");
  if (direct && input.admissionPolicies) included.push("Apply admission policies: Sigstore ClusterImagePolicies and Kyverno ClusterPolicies (cluster-scoped; Charthouse only sends charthouse-… objects)");
  if (input.migrateStorage) included.push(input.migrateGroups.length ? `Storage-version migrations: CRD status and objects in ${input.migrateGroups.join(", ")}` : "Storage-version migrations: CRD status (object groups added after the agent's first report)");
  if (direct && input.externalSecrets && input.namespaces.length) included.push(`ExternalSecrets in ${input.namespaces.join(", ")}`);
  if (direct && input.sopsAgeKey) included.push(`Mounts the ${SOPS_AGE_SECRET} Secret you create (Charthouse never sees the key)`);
  included.push(`Patch its own token Secret ${AGENT_TOKEN_SECRET} (nothing else in ${AGENT_NAMESPACE})`);
  if (!direct && !input.migrateStorage) excluded.push(`You chose ${input.driver === "flux" ? "Flux" : "Argo CD"}, so the agent never writes to the cluster`);
  return { included, excluded };
}

/** Rules for apply-admission-policy: the two policy kinds Charthouse generates, nothing else. */
export const ADMISSION_POLICY_RULES = [
  { apiGroups: ["policy.sigstore.dev"], resources: ["clusterimagepolicies"], verbs: ["get", "create", "patch", "delete"] },
  { apiGroups: ["kyverno.io"], resources: ["clusterpolicies"], verbs: ["get", "create", "patch", "delete"] },
];

/** Rules for storage-version migrations: CRD status, and the reported custom resource groups only. */
function migrationRules(groups: readonly string[]) {
  const valid = [...new Set(groups.filter((g) => GROUP.test(g)))].sort();
  return [
    { apiGroups: ["apiextensions.k8s.io"], resources: ["customresourcedefinitions"], verbs: ["get", "list"] },
    { apiGroups: ["apiextensions.k8s.io"], resources: ["customresourcedefinitions/status"], verbs: ["patch"] },
    ...(valid.length ? [{ apiGroups: valid, resources: ["*"], verbs: ["get", "list", "update"] }] : []),
  ];
}

/** A short digest of the settings, put on the pod template so a changed install rolls the agent. */
function settingsDigest(input: AgentInstallInput): string {
  // admissionPolicies only when on, so installs that don't use it keep their digest (no needless agent restart).
  const s = JSON.stringify([input.driver, input.hubUrl, input.image, input.commandPublicKey, input.namespaces, input.applyCrds, input.helmHistory, input.migrateStorage, input.migrateGroups, input.sopsAgeKey, input.externalSecrets, ...(input.admissionPolicies ? ["admissionPolicies"] : [])]);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The objects of the bundle, in apply order. */
export function agentInstallObjects(input: AgentInstallInput): Record<string, unknown>[] {
  const direct = isDirect(input.driver);
  const ns = direct ? input.namespaces : [];
  const withKey = !!input.commandPublicKey && (direct || input.migrateStorage);
  const objects: Record<string, unknown>[] = [
    { apiVersion: "v1", kind: "Namespace", metadata: meta(AGENT_NAMESPACE) },
    { apiVersion: "v1", kind: "ServiceAccount", metadata: meta(AGENT_NAME, AGENT_NAMESPACE) },
    clusterRole(AGENT_NAME, READ_ONLY_RULES),
    clusterBinding(AGENT_NAME, AGENT_NAME),
    // Its own token, and nothing else: get is not needed (the Deployment reads it as env), patch only this name.
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "Role", metadata: meta(`${AGENT_NAME}-token`, AGENT_NAMESPACE), rules: [{ apiGroups: [""], resources: ["secrets"], resourceNames: [AGENT_TOKEN_SECRET], verbs: ["patch"] }] },
    { apiVersion: "rbac.authorization.k8s.io/v1", kind: "RoleBinding", metadata: meta(`${AGENT_NAME}-token`, AGENT_NAMESPACE), roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "Role", name: `${AGENT_NAME}-token` }, subjects: subject },
  ];
  if (input.helmHistory) objects.push(clusterRole(`${AGENT_NAME}-helm-secrets`, [{ apiGroups: [""], resources: ["secrets"], verbs: ["list"] }]), clusterBinding(`${AGENT_NAME}-helm-secrets`, `${AGENT_NAME}-helm-secrets`));
  if (direct && input.applyCrds) objects.push(clusterRole(`${AGENT_NAME}-crds`, [{ apiGroups: ["apiextensions.k8s.io"], resources: ["customresourcedefinitions"], verbs: ["get", "list", "create", "patch"] }]), clusterBinding(`${AGENT_NAME}-crds`, `${AGENT_NAME}-crds`));
  if (direct && input.admissionPolicies) objects.push(clusterRole(`${AGENT_NAME}-admission`, ADMISSION_POLICY_RULES), clusterBinding(`${AGENT_NAME}-admission`, `${AGENT_NAME}-admission`));
  if (input.migrateStorage) objects.push(clusterRole(`${AGENT_NAME}-storage-migration`, migrationRules(input.migrateGroups)), clusterBinding(`${AGENT_NAME}-storage-migration`, `${AGENT_NAME}-storage-migration`));
  if (direct && input.externalSecrets && ns.length) objects.push(clusterRole(`${AGENT_NAME}-secrets`, [{ apiGroups: ["external-secrets.io"], resources: ["externalsecrets"], verbs: ["get", "create", "patch"] }]));
  for (const n of ns) {
    objects.push(roleBinding(`${AGENT_NAME}-direct`, n, "admin"));
    if (input.externalSecrets) objects.push(roleBinding(`${AGENT_NAME}-secrets`, n, `${AGENT_NAME}-secrets`));
  }
  objects.push(
    // Re-applying the bundle replaces the bootstrap token and leaves the token Secret's data alone (kubectl apply keeps fields it didn't set).
    { apiVersion: "v1", kind: "Secret", metadata: meta(AGENT_BOOTSTRAP_SECRET, AGENT_NAMESPACE), type: "Opaque", stringData: { token: input.bootstrapToken ?? "" } },
    { apiVersion: "v1", kind: "Secret", metadata: meta(AGENT_TOKEN_SECRET, AGENT_NAMESPACE), type: "Opaque" },
  );
  const env: Record<string, unknown>[] = [
    { name: "CHARTHOUSE_URL", value: input.hubUrl },
    { name: "CHARTHOUSE_CLUSTER_ID", value: input.clusterId },
    { name: "CHARTHOUSE_AGENT_TOKEN", valueFrom: { secretKeyRef: { name: AGENT_TOKEN_SECRET, key: "token", optional: true } } },
    { name: "CHARTHOUSE_BOOTSTRAP_TOKEN", valueFrom: { secretKeyRef: { name: AGENT_BOOTSTRAP_SECRET, key: "token", optional: true } } },
    { name: "CHARTHOUSE_TOKEN_SECRET", value: AGENT_TOKEN_SECRET },
    { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
    { name: "REPORT_INTERVAL_SECONDS", value: "60" },
    { name: "COLLECT_HELM_SECRETS", value: input.helmHistory ? "true" : "false" },
    { name: "HEALTH_PORT", value: "8080" },
    { name: "TMPDIR", value: "/tmp" },
    // The Go GC's soft limit: the container's memory limit.
    { name: "GOMEMLIMIT", valueFrom: { resourceFieldRef: { containerName: "agent", resource: "limits.memory" } } },
  ];
  if (withKey) env.push({ name: "COMMAND_PUBLIC_KEY", value: input.commandPublicKey });
  if (withKey) env.push({ name: "STATE_DIR", value: "/var/lib/charthouse-agent" });
  if (direct && input.sopsAgeKey) env.push({ name: "SOPS_AGE_KEY_FILE", value: "/etc/charthouse/sops-age/age.agekey" });
  const mounts: Record<string, unknown>[] = [{ name: "tmp", mountPath: "/tmp" }];
  const volumes: Record<string, unknown>[] = [{ name: "tmp", emptyDir: { sizeLimit: "256Mi" } }];
  if (withKey) {
    mounts.push({ name: "state", mountPath: "/var/lib/charthouse-agent" });
    volumes.push({ name: "state", emptyDir: { sizeLimit: "1Mi" } });
  }
  if (direct && input.sopsAgeKey) {
    mounts.push({ name: "sops-age", mountPath: "/etc/charthouse/sops-age", readOnly: true });
    // 288 is 0440: group-readable for fsGroup 1001 only.
    volumes.push({ name: "sops-age", secret: { secretName: SOPS_AGE_SECRET, optional: true, defaultMode: 288 } });
  }
  objects.push({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: meta(AGENT_NAME, AGENT_NAMESPACE),
    spec: {
      replicas: 1,
      selector: { matchLabels: { "app.kubernetes.io/name": AGENT_NAME } },
      template: {
        metadata: { labels, annotations: { "charthouse.io/cluster": input.clusterName, "charthouse.io/install-settings": settingsDigest(input) } },
        spec: {
          serviceAccountName: AGENT_NAME,
          automountServiceAccountToken: true,
          securityContext: { runAsNonRoot: true, runAsUser: 1001, fsGroup: 1001, seccompProfile: { type: "RuntimeDefault" } },
          containers: [
            {
              name: "agent",
              image: input.image,
              env,
              ports: [{ name: "probes", containerPort: 8080, protocol: "TCP" }],
              livenessProbe: { httpGet: { path: "/healthz", port: "probes" }, initialDelaySeconds: 5, periodSeconds: 20, timeoutSeconds: 3, failureThreshold: 3 },
              readinessProbe: { httpGet: { path: "/readyz", port: "probes" }, initialDelaySeconds: 10, periodSeconds: 15, timeoutSeconds: 3, failureThreshold: 2 },
              resources: { requests: { cpu: "10m", memory: "32Mi" }, limits: { memory: "192Mi" } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              volumeMounts: mounts,
            },
          ],
          volumes,
        },
      },
    },
  });
  return objects;
}

/** The bundle as one multi-document YAML file, with a header saying what it grants. */
export function renderAgentInstall(input: AgentInstallInput): string {
  const access = agentAccess(input);
  const header = [
    `# Charthouse agent for ${input.clusterName} (${input.driver}), generated by Charthouse.`,
    "# Apply once: kubectl apply -f <this file>. Re-apply after changing the cluster's settings in Charthouse.",
    "# The bootstrap token below works once, within an hour; the agent exchanges it for its own token on first contact.",
    "#",
    "# Included:",
    ...access.included.map((l) => `#   - ${l}`),
    ...(access.excluded.length ? ["# Not included:", ...access.excluded.map((l) => `#   - ${l}`)] : []),
  ].join("\n");
  return `${header}\n${agentInstallObjects(input)
    .map((o) => `---\n${stringify(o, { lineWidth: 0 })}`)
    .join("")}`;
}

/**
 * Values for charts/charthouse-agent with the same choices as the bundle, in that chart's schema (token.bootstrap:
 * the one-time token, valid an hour). The chart builds the image as <repository>:<tag>-agent.
 */
export function renderAgentValues(input: AgentInstallInput): string {
  const direct = isDirect(input.driver);
  const tag = input.image.match(/:([^:/]+)$/)?.[1]?.replace(/-agent$/, "") ?? "";
  const values = {
    hubUrl: input.hubUrl,
    clusterId: input.clusterId,
    token: { bootstrap: input.bootstrapToken ?? "" },
    commandPublicKey: input.commandPublicKey && (direct || input.migrateStorage) ? input.commandPublicKey : "",
    image: { repository: input.image.replace(/:[^:/]+$/, ""), tag },
    direct: { enabled: direct && input.namespaces.length > 0, namespaces: direct ? [...input.namespaces] : [], externalSecrets: direct && input.externalSecrets },
    applyCrds: direct && input.applyCrds,
    admissionPolicies: direct && input.admissionPolicies,
    helmSecrets: input.helmHistory,
    storageMigration: { enabled: input.migrateStorage, groups: [...input.migrateGroups] },
    sopsAgeKey: { existingSecret: SOPS_AGE_SECRET, key: "age.agekey" },
  };
  return `# charts/charthouse-agent values for ${input.clusterName}, generated by Charthouse.\n${stringify(values, { lineWidth: 0 })}`;
}
