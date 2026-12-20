import { describe, expect, test } from "bun:test";

import { blastRadius, type BlastInput, type BlastRelease } from "./blast-radius";

const rel = (cluster: string, environment: string | null, driver: BlastRelease["driver"], version: string, health: BlastRelease["health"] = "healthy"): BlastRelease => ({
  clusterId: `id-${cluster}`,
  cluster,
  environment,
  driver,
  managedBy: "flux",
  namespace: "edge",
  name: "traefik",
  version,
  health,
});

const safe = (name: string, message: string) => ({ name, kind: name.split(".")[0]!, status: "changed" as const, severity: "safe" as const, changes: [{ severity: "safe" as const, path: "spec.x", message }] });

const input: BlastInput = {
  target: "43.0.0",
  releases: [
    rel("dev-use1", "dev", "flux", "42.0.0"),
    rel("dev-euw1", "dev", "argocd", "42.0.0"),
    rel("stg-use1", "staging", "flux", "42.0.0"),
    rel("prod-use2-a", "prod", "flux", "42.0.0", "degraded"),
    rel("prod-euw1-b", "prod", "helm", "42.0.0"),
    rel("prod-apse1-a", "prod", "managed", "33.0.0"),
    rel("prod-euc1-a", "prod", "flux", "43.0.0"),
    rel("lab", null, "flux", "44.0.0-rc.1"),
  ],
  paths: [
    { from: "42.0.0", inCatalog: true, crds: [safe("ingressroutes.traefik.io", "new optional field"), safe("middlewares.traefik.io", "enum value added")], removed: [] },
    {
      from: "33.0.0",
      inCatalog: true,
      crds: [
        {
          name: "middlewares.traefik.io",
          kind: "Middleware",
          status: "changed",
          severity: "warning",
          changes: [
            { severity: "safe", path: "spec.y", message: "field added" },
            { severity: "warning", path: "storage", message: "storage version v1alpha1 → v1" },
          ],
        },
      ],
      removed: [{ name: "tlsstores.traefik.containo.us", kind: "TLSStore" }],
    },
  ],
  targetCrds: ["ingressroutes.traefik.io", "middlewares.traefik.io", "tlsoptions.traefik.io"],
  objects: [
    { clusterId: "id-dev-use1", crd: "ingressroutes.traefik.io", count: 10 },
    { clusterId: "id-prod-euc1-a", crd: "ingressroutes.traefik.io", count: 5 },
    { clusterId: "id-prod-euc1-a", crd: "tlsoptions.traefik.io", count: 2 },
  ],
};

describe("blastRadius", () => {
  const b = blastRadius(input);

  test("releases grouped by environment, least critical first, with move and direct flags", () => {
    expect(b.environments.map((e) => [e.name, e.clusters.map((c) => c.cluster)])).toEqual([
      ["dev", ["dev-euw1", "dev-use1"]],
      ["staging", ["stg-use1"]],
      [null, ["lab"]],
      ["prod", ["prod-apse1-a", "prod-euc1-a", "prod-euw1-b", "prod-use2-a"]],
    ]);
    const prod = b.environments.find((e) => e.name === "prod")!.clusters;
    expect(prod.map((c) => [c.cluster, c.move, c.direct])).toEqual([
      ["prod-apse1-a", "moves", true],
      ["prod-euc1-a", "already", false],
      ["prod-euw1-b", "moves", true],
      ["prod-use2-a", "moves", false],
    ]);
    expect(b.environments.find((e) => e.name === null)!.clusters[0]!.move).toBe("newer");
    expect(b.versions.map((v) => [v.version, v.releases, v.move])).toEqual([
      ["44.0.0-rc.1", 1, "newer"],
      ["43.0.0", 1, "already"],
      ["42.0.0", 5, "moves"],
      ["33.0.0", 1, "moves"],
    ]);
  });

  test("changed CRDs merged across starting versions, worst first", () => {
    expect(b.crds.map((c) => [c.name, c.status, c.severity, c.fromVersions, c.releases, c.storageChange])).toEqual([
      ["middlewares.traefik.io", "changed", "warning", ["42.0.0", "33.0.0"], 6, true],
      ["tlsstores.traefik.containo.us", "removed", "warning", ["33.0.0"], 1, false],
      ["ingressroutes.traefik.io", "changed", "safe", ["42.0.0"], 5, false],
    ]);
    expect(b.crds[0]!.summary).toBe("storage version v1alpha1 → v1");
    expect(b.unchangedCrds).toBe(1);
    expect(b.totals).toMatchObject({ releases: 8, clusters: 8, moving: 6, crdsChanged: 2, crdsTotal: 3, crdsRemoved: 1, worst: "warning", environments: ["dev", "staging", "prod"] });
  });

  test("custom objects: all of the target's CRDs where the chart runs, and those of changed CRDs on moving clusters", () => {
    expect(b.totals.customObjects).toBe(17);
    expect(b.crds.find((c) => c.name === "ingressroutes.traefik.io")!.objects).toBe(10);
    expect(b.crds.find((c) => c.name === "middlewares.traefik.io")!.objects).toBeNull();
    expect(b.totals.affectedObjects).toBe(10);
  });

  test("what can't be rolled back: direct-driver clusters with CRD changes, and storage-version moves", () => {
    expect(b.cantRollBack.map((x) => [x.kind, x.crd, x.clusters.map((c) => c.name)])).toEqual([
      ["direct-crds", null, ["prod-apse1-a", "prod-euw1-b"]],
      ["storage-version", "middlewares.traefik.io", ["prod-apse1-a"]],
    ]);
    expect(b.cantRollBack[0]!.message).toContain("helm rollback");
    expect(b.totals.cantRollBack).toBe(2);
  });

  test("GitOps-only fleets with additive changes have nothing one-way; ungraded versions are flagged", () => {
    const r = blastRadius({ ...input, releases: [rel("a", "dev", "flux", "42.0.0"), rel("b", "dev", "argocd", "40.0.0")] });
    expect(r.cantRollBack.map((x) => x.kind)).toEqual(["not-graded"]);
    expect(r.cantRollBack[0]!.clusters.map((c) => c.name)).toEqual(["b"]);
    expect(r.versions.find((v) => v.version === "40.0.0")!.inCatalog).toBe(false);
  });

  test("no releases", () => {
    const r = blastRadius({ ...input, releases: [], objects: [] });
    expect(r.totals).toMatchObject({ releases: 0, moving: 0, crdsChanged: 0, worst: null, customObjects: null, cantRollBack: 0 });
    expect(r.unchangedCrds).toBe(3);
  });
});
