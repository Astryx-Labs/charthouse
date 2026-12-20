import { describe, expect, test } from "bun:test";

import { parseAllDocuments, parse } from "yaml";

import { agentAccess, agentInstallObjects, checkDeployNamespaces, renderAgentInstall, renderAgentValues, type AgentInstallInput } from "./agent-install";

const base: AgentInstallInput = {
  clusterId: "6f1c1d1e-0000-4000-8000-000000000001",
  clusterName: "k8s-prod",
  driver: "flux",
  hubUrl: "https://charthouse.example.com",
  image: "ghcr.io/astryx-labs/charthouse:v0.5.0-agent",
  bootstrapToken: "chboot_abc",
  commandPublicKey: "MCowBQYDK2VwAyEAkey",
  namespaces: [],
  applyCrds: false,
  admissionPolicies: false,
  helmHistory: false,
  migrateStorage: false,
  migrateGroups: [],
  sopsAgeKey: false,
  externalSecrets: false,
};

const docs = (input: AgentInstallInput) => parseAllDocuments(renderAgentInstall(input)).map((d) => d.toJS() as { kind: string; metadata: { name: string; namespace?: string }; rules?: { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames?: string[] }[]; spec?: any; stringData?: Record<string, string> });
const kinds = (input: AgentInstallInput) => docs(input).map((d) => `${d.kind}/${d.metadata.namespace ? `${d.metadata.namespace}/` : ""}${d.metadata.name}`);
const env = (input: AgentInstallInput) => Object.fromEntries((docs(input).find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].env as { name: string; value?: string }[]).map((e) => [e.name, e.value ?? "(ref)"]));

describe("generated agent install", () => {
  test("Flux: read-only, no Secret access, no writes, no command key", () => {
    const text = renderAgentInstall(base);
    expect(text).not.toContain("CHANGE-ME");
    expect(kinds(base)).toEqual([
      "Namespace/charthouse-agent",
      "ServiceAccount/charthouse-agent/charthouse-agent",
      "ClusterRole/charthouse-agent",
      "ClusterRoleBinding/charthouse-agent",
      "Role/charthouse-agent/charthouse-agent-token",
      "RoleBinding/charthouse-agent/charthouse-agent-token",
      "Secret/charthouse-agent/charthouse-agent-bootstrap",
      "Secret/charthouse-agent/charthouse-agent-token",
      "Deployment/charthouse-agent/charthouse-agent",
    ]);
    const role = docs(base).find((d) => d.kind === "ClusterRole")!;
    // Read-only: no write verbs anywhere, Flux sources, Kustomizations and image automation readable.
    expect(role.rules!.flatMap((r) => r.verbs).every((v) => v === "get" || v === "list")).toBe(true);
    expect(role.rules!.some((r) => r.resources.includes("secrets"))).toBe(false);
    expect(role.rules).toEqual(expect.arrayContaining([expect.objectContaining({ apiGroups: ["source.toolkit.fluxcd.io"] }), expect.objectContaining({ apiGroups: ["kustomize.toolkit.fluxcd.io"] }), expect.objectContaining({ apiGroups: ["image.toolkit.fluxcd.io"], resources: ["imagepolicies", "imageupdateautomations"] })]));
    // The only write: patch its own token Secret, by name.
    expect(docs(base).find((d) => d.kind === "Role")!.rules).toEqual([{ apiGroups: [""], resources: ["secrets"], resourceNames: ["charthouse-agent-token"], verbs: ["patch"] }]);
    expect(env(base)).toMatchObject({ CHARTHOUSE_URL: "https://charthouse.example.com", CHARTHOUSE_CLUSTER_ID: base.clusterId, COLLECT_HELM_SECRETS: "false" });
    expect(env(base).COMMAND_PUBLIC_KEY).toBeUndefined();
    expect(docs(base).find((d) => d.metadata.name === "charthouse-agent-bootstrap")!.stringData).toEqual({ token: "chboot_abc" });
    expect(docs(base).find((d) => d.kind === "Deployment")!.spec.template.spec.containers[0].image).toBe("ghcr.io/astryx-labs/charthouse:v0.5.0-agent");
    expect(agentAccess(base).excluded).toEqual(["Secret access (plain-Helm releases aren't seen)", "Write access", "CRD apply", "You chose Flux, so the agent never writes to the cluster"]);
  });

  test("Helm: per-namespace RoleBindings, Helm history, command key; CRD apply only when chosen", () => {
    const helm = { ...base, driver: "helm" as const, namespaces: ["apps", "billing"], helmHistory: true };
    const k = kinds(helm);
    expect(k).toEqual(expect.arrayContaining(["ClusterRole/charthouse-agent-helm-secrets", "RoleBinding/apps/charthouse-agent-direct", "RoleBinding/billing/charthouse-agent-direct"]));
    expect(k.some((x) => x.includes("-crds"))).toBe(false);
    expect(k.some((x) => x.includes("storage-migration"))).toBe(false);
    expect(docs(helm).find((d) => d.metadata.name === "charthouse-agent-direct" && d.metadata.namespace === "apps")!).toMatchObject({ roleRef: { kind: "ClusterRole", name: "admin" } } as never);
    expect(env(helm)).toMatchObject({ COLLECT_HELM_SECRETS: "true", COMMAND_PUBLIC_KEY: "MCowBQYDK2VwAyEAkey" });
    expect(env(helm).HELM_BIN).toBeUndefined();
    expect(env(helm).SOPS_AGE_KEY_FILE).toBeUndefined();
    expect(renderAgentInstall(helm)).not.toContain("CHANGE-ME");

    const crds = { ...helm, applyCrds: true, sopsAgeKey: true, externalSecrets: true };
    expect(kinds(crds)).toEqual(expect.arrayContaining(["ClusterRole/charthouse-agent-crds", "ClusterRoleBinding/charthouse-agent-crds", "ClusterRole/charthouse-agent-secrets", "RoleBinding/apps/charthouse-agent-secrets"]));
    expect(env(crds).SOPS_AGE_KEY_FILE).toBe("/etc/charthouse/sops-age/age.agekey");
    expect(JSON.stringify(docs(crds).find((d) => d.kind === "Deployment")!.spec.template.spec.volumes)).toContain("charthouse-sops-age");
  });

  test("admission policies: the two policy kinds, cluster-scoped, only with the opt-in on a direct driver", () => {
    const helm = { ...base, driver: "helm" as const, namespaces: ["apps"] };
    expect(kinds(helm).some((k) => k.includes("-admission"))).toBe(false);
    const on = { ...helm, admissionPolicies: true };
    expect(kinds(on)).toEqual(expect.arrayContaining(["ClusterRole/charthouse-agent-admission", "ClusterRoleBinding/charthouse-agent-admission"]));
    expect(docs(on).find((d) => d.kind === "ClusterRole" && d.metadata.name === "charthouse-agent-admission")!.rules).toEqual([
      { apiGroups: ["policy.sigstore.dev"], resources: ["clusterimagepolicies"], verbs: ["get", "create", "patch", "delete"] },
      { apiGroups: ["kyverno.io"], resources: ["clusterpolicies"], verbs: ["get", "create", "patch", "delete"] },
    ]);
    expect(agentAccess(on).included.some((l) => l.startsWith("Apply admission policies"))).toBe(true);
    expect(parse(renderAgentValues(on))).toMatchObject({ admissionPolicies: true });
    // GitOps clusters get admission policies by pull request: never the right, even if set.
    expect(kinds({ ...base, admissionPolicies: true }).some((k) => k.includes("-admission"))).toBe(false);
    expect(parse(renderAgentValues({ ...base, admissionPolicies: true }))).toMatchObject({ admissionPolicies: false });
    // Off keeps the pod template as it was (no agent restart for clusters that don't use it).
    const ann = (i: AgentInstallInput) => (agentInstallObjects(i).find((o) => o.kind === "Deployment") as any).spec.template.metadata.annotations["charthouse.io/install-settings"];
    expect(ann(on)).not.toBe(ann(helm));
  });

  test("storage migration: CRD status and only the reported groups (no wildcard group)", () => {
    const m = { ...base, migrateStorage: true, migrateGroups: ["cert-manager.io", "not a group", "monitoring.coreos.com"] };
    const role = docs(m).find((d) => d.metadata.name === "charthouse-agent-storage-migration" && d.kind === "ClusterRole")!;
    expect(role.rules).toEqual([
      { apiGroups: ["apiextensions.k8s.io"], resources: ["customresourcedefinitions"], verbs: ["get", "list"] },
      { apiGroups: ["apiextensions.k8s.io"], resources: ["customresourcedefinitions/status"], verbs: ["patch"] },
      { apiGroups: ["cert-manager.io", "monitoring.coreos.com"], resources: ["*"], verbs: ["get", "list", "update"] },
    ]);
    expect(env(m).COMMAND_PUBLIC_KEY).toBe("MCowBQYDK2VwAyEAkey");
  });

  test("direct-only objects never appear for GitOps drivers, even if set", () => {
    const odd = { ...base, driver: "argocd" as const, namespaces: ["apps"], applyCrds: true, sopsAgeKey: true };
    expect(kinds(odd).some((k) => k.includes("direct") || k.includes("crds"))).toBe(false);
  });

  test("a changed setting changes the pod template (re-apply rolls the agent)", () => {
    const a = agentInstallObjects(base).find((o) => o.kind === "Deployment") as any;
    const b = agentInstallObjects({ ...base, helmHistory: true }).find((o) => o.kind === "Deployment") as any;
    expect(a.spec.template.metadata.annotations["charthouse.io/install-settings"]).not.toBe(b.spec.template.metadata.annotations["charthouse.io/install-settings"]);
  });

  test("values file for charts/charthouse-agent", () => {
    const v = parse(renderAgentValues({ ...base, driver: "managed", namespaces: ["apps"], helmHistory: true }));
    expect(v).toMatchObject({ hubUrl: base.hubUrl, clusterId: base.clusterId, token: { bootstrap: "chboot_abc" }, image: { repository: "ghcr.io/astryx-labs/charthouse", tag: "v0.5.0" }, helmSecrets: true, direct: { enabled: true, namespaces: ["apps"] }, applyCrds: false, commandPublicKey: "MCowBQYDK2VwAyEAkey" });
  });

  test("namespaces are validated", () => {
    expect(checkDeployNamespaces(["b", "a", "a"])).toEqual({ namespaces: ["a", "b"] });
    expect(checkDeployNamespaces(["Bad_ns"])).toHaveProperty("error");
    expect(checkDeployNamespaces(["charthouse-agent"])).toHaveProperty("error");
  });
});
