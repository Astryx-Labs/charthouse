import { describe, expect, test } from "bun:test";

import { describeObjectDiff, diffObjects, formatPath } from "./object-diff";

const deployment = (over: { image?: string; sidecar?: string; replicas?: number; chart?: string; checksum?: string; apiVersion?: string; env?: Record<string, string> } = {}) => ({
  apiVersion: over.apiVersion ?? "apps/v1",
  kind: "Deployment",
  metadata: { name: "web", labels: { app: "web", "helm.sh/chart": over.chart ?? "web-1.0.0", "app.kubernetes.io/version": over.chart ?? "1.0.0" } },
  spec: {
    replicas: over.replicas ?? 1,
    template: {
      metadata: { annotations: { "checksum/config": over.checksum ?? "aaa" } },
      spec: {
        containers: [
          ...(over.sidecar ? [{ name: "proxy", image: over.sidecar }] : []),
          { name: "app", image: over.image ?? "web:1", env: Object.entries(over.env ?? { MODE: "a" }).map(([name, value]) => ({ name, value })) },
        ],
      },
    },
  },
});

describe("diffObjects", () => {
  test("containers match by name: a sidecar inserted first isn't an image change of app", () => {
    const d = diffObjects([deployment()], [deployment({ sidecar: "envoy:1", image: "web:2" })], "shop");
    expect(d.changed).toBe(1);
    expect(d.objects[0]!.changes).toEqual([
      { path: "spec.template.spec.containers[app].image", kind: "changed", before: "web:1", after: "web:2" },
      { path: "spec.template.spec.containers[proxy]", kind: "added", after: { name: "proxy", image: "envoy:1" } },
    ]);
  });

  test("env entries match by name too", () => {
    const d = diffObjects([deployment({ env: { MODE: "a", KEEP: "x" } })], [deployment({ env: { KEEP: "x", MODE: "b" } })], "shop");
    expect(d.objects[0]!.changes.map((c) => c.path)).toEqual(["spec.template.spec.containers[app].env[MODE].value"]);
  });

  test("chart/version labels and checksum annotations are metadata only", () => {
    const d = diffObjects([deployment()], [deployment({ chart: "web-1.1.0", checksum: "bbb" })], "shop");
    expect(d).toMatchObject({ changed: 0, metadataOnly: 1, unchanged: 0 });
    expect(d.objects[0]).toMatchObject({ status: "changed", changes: [], metadataOnly: 3 });
    const real = diffObjects([deployment()], [deployment({ chart: "web-1.1.0", replicas: 3 })], "shop");
    expect(real.objects[0]).toMatchObject({ changesTotal: 1, metadataOnly: 2 });
  });

  test("an apiVersion move in the same group is one object, flagged", () => {
    const hpa = (apiVersion: string) => ({ apiVersion, kind: "HorizontalPodAutoscaler", metadata: { name: "web" }, spec: { maxReplicas: 3 } });
    const d = diffObjects([hpa("autoscaling/v2beta2")], [hpa("autoscaling/v2")], "shop");
    expect(d).toMatchObject({ changed: 1, added: 0, removed: 0 });
    expect(d.objects[0]).toMatchObject({ apiVersion: "autoscaling/v2", previousApiVersion: "autoscaling/v2beta2", changes: [] });
    // A different group is a different object.
    const moved = diffObjects([deployment({ apiVersion: "extensions/v1beta1" })], [deployment()], "shop");
    expect(moved).toMatchObject({ added: 1, removed: 1 });
  });

  test("Secret values never appear, only which keys changed", () => {
    const secret = (data: Record<string, string>, stringData?: Record<string, string>) => ({ apiVersion: "v1", kind: "Secret", metadata: { name: "creds" }, data, ...(stringData ? { stringData } : {}) });
    const d = diffObjects([secret({ password: "b2xk", user: "dQ==" })], [secret({ password: "bmV3", token: "dA==" }, { extra: "plain" })], "shop");
    const changes = d.objects[0]!.changes;
    expect(changes).toEqual([
      { path: "data.password", kind: "changed", secret: true },
      { path: "data.token", kind: "added", secret: true },
      { path: "data.user", kind: "removed", secret: true },
      { path: "stringData.extra", kind: "added", secret: true },
    ]);
    expect(JSON.stringify(d)).not.toContain("bmV3");
    expect(JSON.stringify(d)).not.toContain("plain");
  });

  test("added, removed, unchanged; namespaces default to the release's", () => {
    const cm = (name: string, ns?: string) => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name, ...(ns ? { namespace: ns } : {}) }, data: { a: "1" } });
    const d = diffObjects([cm("keep"), cm("old")], [cm("keep", "shop"), cm("new")], "shop");
    expect(d).toMatchObject({ added: 1, removed: 1, unchanged: 1, changed: 0 });
    expect(d.objects.map((o) => [o.status, o.name])).toEqual([
      ["removed", "old"],
      ["added", "new"],
    ]);
    expect(describeObjectDiff(d)).toBe("1 added, 1 removed");
  });

  test("caps objects, changes per object and long values; totals stay exact", () => {
    const many = (n: number, v: string) => Array.from({ length: n }, (_, i) => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: `c${i}` }, data: Object.fromEntries(Array.from({ length: 5 }, (_, j) => [`k${j}`, v])) }));
    const d = diffObjects(many(10, "a"), many(10, "b".repeat(500)), "ns", { maxObjects: 3, maxChangesPerObject: 2, maxValueChars: 10 });
    expect(d.changed).toBe(10);
    expect(d.objectsTotal).toBe(10);
    expect(d.objects).toHaveLength(3);
    expect(d.objects[0]!.changes).toHaveLength(2);
    expect(d.objects[0]!.changesTotal).toBe(5);
    expect(String(d.objects[0]!.changes[0]!.after)).toContain("(500 chars)");
  });
});

test("formatPath quotes keys that aren't identifiers", () => {
  expect(formatPath(["metadata", "labels", "helm.sh/chart"])).toBe('metadata.labels["helm.sh/chart"]');
  expect(formatPath(["spec", "containers", "[app]", "image"])).toBe("spec.containers[app].image");
});
