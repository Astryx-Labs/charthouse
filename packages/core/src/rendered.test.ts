import { describe, expect, test } from "bun:test";

import { chartDependencies, groupVersion, objectIdentity, ownershipConflicts, parseKubeVersion, removedApiFor, removedApis, scanTemplateKinds, unservedApis, type RenderedObject } from "./rendered";

const obj = (apiVersion: string, kind: string, name: string, namespace: string | null = "default"): RenderedObject => ({ apiVersion, kind, name, namespace });

describe("objectIdentity", () => {
  test("namespaced kinds default to the release namespace, cluster-scoped kinds have none", () => {
    expect(objectIdentity({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web" } }, "shop")).toEqual(obj("apps/v1", "Deployment", "web", "shop"));
    expect(objectIdentity({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "web", namespace: "other" } }, "shop")?.namespace).toBe("other");
    expect(objectIdentity({ apiVersion: "rbac.authorization.k8s.io/v1", kind: "ClusterRole", metadata: { name: "r" } }, "shop")?.namespace).toBeNull();
  });
  test("non-objects are null", () => {
    expect(objectIdentity(null, "x")).toBeNull();
    expect(objectIdentity({ kind: "Deployment", metadata: { name: "a" } }, "x")).toBeNull();
    expect(objectIdentity(["a"], "x")).toBeNull();
  });
});

describe("groupVersion / parseKubeVersion", () => {
  test("splits core and grouped apiVersions", () => {
    expect(groupVersion("v1")).toEqual({ group: "", version: "v1" });
    expect(groupVersion("cert-manager.io/v1")).toEqual({ group: "cert-manager.io", version: "v1" });
  });
  test("reads provider version strings", () => {
    expect(parseKubeVersion("v1.29.3-eks-1a2b")).toEqual({ major: 1, minor: 29 });
    expect(parseKubeVersion("1.28+")).toEqual({ major: 1, minor: 28 });
    expect(parseKubeVersion("latest")).toBeNull();
    expect(parseKubeVersion(null)).toBeNull();
  });
});

describe("removedApis", () => {
  const objects = [
    obj("extensions/v1beta1", "Ingress", "web"),
    obj("policy/v1beta1", "PodSecurityPolicy", "psp", null),
    obj("flowcontrol.apiserver.k8s.io/v1beta2", "FlowSchema", "fs", null),
    obj("autoscaling/v2beta2", "HorizontalPodAutoscaler", "hpa"),
    obj("apps/v1", "Deployment", "web"),
  ];
  test("the table knows kind-specific and whole-group removals", () => {
    expect(removedApiFor("extensions/v1beta1", "Ingress")?.removedIn).toBe("1.22");
    expect(removedApiFor("extensions/v1beta1", "Deployment")?.removedIn).toBe("1.16");
    expect(removedApiFor("autoscaling/v2beta2", "HorizontalPodAutoscaler")?.removedIn).toBe("1.26");
    expect(removedApiFor("apps/v1", "Deployment")).toBeNull();
  });
  test("removed on the cluster's version vs. still served there", () => {
    const on125 = removedApis(objects, "v1.25.4");
    expect(on125.map((f) => [f.object.name, f.removed])).toEqual([
      ["web", true],
      ["psp", true],
      ["fs", false],
      ["hpa", false],
    ]);
    expect(removedApis(objects, "v1.29.0").every((f) => f.removed)).toBe(true);
    expect(removedApis(objects, "v1.21.0").some((f) => f.removed)).toBe(false);
    expect(on125.find((f) => f.object.name === "psp")?.replacement).toBeNull();
  });
  test("an unknown version flags but never removes", () => {
    expect(removedApis(objects, null).every((f) => !f.removed)).toBe(true);
  });
});

describe("unservedApis", () => {
  test("judges against the agent's served group/versions", () => {
    const objects = [obj("apps/v1", "Deployment", "a"), obj("cert-manager.io/v1", "Certificate", "c"), obj("v1", "Service", "s")];
    expect(unservedApis(objects, ["v1", "apps/v1"]).map((o) => o.name)).toEqual(["c"]);
  });
  test("nothing reported, nothing said", () => {
    expect(unservedApis([obj("x.io/v1", "X", "x")], null)).toEqual([]);
    expect(unservedApis([obj("x.io/v1", "X", "x")], [])).toEqual([]);
  });
});

describe("ownershipConflicts", () => {
  test("two releases rendering the same kind/namespace/name conflict, whatever the apiVersion", () => {
    const out = ownershipConflicts([
      { release: { namespace: "shop", name: "web" }, objects: [obj("apps/v1", "Deployment", "web", "shop"), obj("v1", "Service", "web", "shop")] },
      { release: { namespace: "shop", name: "web-canary" }, objects: [obj("extensions/v1beta1", "Deployment", "web", "shop"), obj("v1", "Service", "canary", "shop")] },
      { release: { namespace: "other", name: "web" }, objects: [obj("apps/v1", "Deployment", "web", "other")] },
    ]);
    expect(out).toEqual([{ kind: "Deployment", namespace: "shop", name: "web", releases: [{ namespace: "shop", name: "web" }, { namespace: "shop", name: "web-canary" }] }]);
  });
  test("cluster-scoped objects conflict across namespaces", () => {
    const out = ownershipConflicts([
      { release: { namespace: "a", name: "one" }, objects: [obj("rbac.authorization.k8s.io/v1", "ClusterRole", "reader", null)] },
      { release: { namespace: "b", name: "two" }, objects: [obj("rbac.authorization.k8s.io/v1", "ClusterRole", "reader", null)] },
    ]);
    expect(out).toHaveLength(1);
  });
  test("a release never conflicts with itself", () => {
    expect(ownershipConflicts([{ release: { namespace: "a", name: "x" }, objects: [obj("v1", "ConfigMap", "c"), obj("v1", "ConfigMap", "c")] }])).toEqual([]);
  });
});

describe("chartDependencies", () => {
  const catalog = [
    { name: "certificates.cert-manager.io", group: "cert-manager.io", kind: "Certificate", versions: ["v1"], charts: ["cert-manager"] },
    { name: "widgets.acme.io", group: "acme.io", kind: "Widget", versions: ["v1"], charts: ["billing-api"] },
  ];
  test("kinds whose CRDs another chart ships", () => {
    const deps = chartDependencies("billing-api", [obj("cert-manager.io/v1", "Certificate", "a"), obj("cert-manager.io/v1", "Certificate", "b"), obj("acme.io/v1", "Widget", "w"), obj("apps/v1", "Deployment", "d")], catalog);
    expect(deps).toEqual([{ chart: "cert-manager", crd: "certificates.cert-manager.io", apiVersion: "cert-manager.io/v1", kind: "Certificate", objects: 2 }]);
  });
});

describe("scanTemplateKinds", () => {
  test("literal apiVersion/kind pairs, templated ones skipped", () => {
    const text = `apiVersion: cert-manager.io/v1\nkind: Certificate\nmetadata:\n  name: {{ .Release.Name }}\n---\napiVersion: {{ .Values.api }}\nkind: Thing\n---\napiVersion: "apps/v1"\nkind: Deployment\n`;
    expect(scanTemplateKinds(text)).toEqual([
      { apiVersion: "cert-manager.io/v1", kind: "Certificate" },
      { apiVersion: "apps/v1", kind: "Deployment" },
    ]);
  });
});
