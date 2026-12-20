import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { checkFluxHelmRelease, findDocs, fluxGuardFiles, fluxMoveFiles } from "./adoption";
import { adoptedFluxSettings, carriedSpec, chartRefTarget, readOciRepository, renderOciRepository } from "./flux-release";
import { renderDelivery } from "./values";

// Shaped like the prod billing-api release: chartRef → an OCIRepository pinned by semver, Flux settings of its own.
const HR = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: web
  namespace: web
spec:
  interval: 10m
  releaseName: web
  chartRef:
    kind: OCIRepository
    name: web
  timeout: 10m
  maxHistory: 5
  install:
    crds: CreateReplace
    serverSideApply: true
    remediation:
      retries: 0
  upgrade:
    serverSideApply: enabled
    remediation:
      retries: 0
  driftDetection:
    mode: disabled
  suspend: false
  values:
    replicaCount: 3
`;
const OCI = `apiVersion: source.toolkit.fluxcd.io/v1
kind: OCIRepository
metadata:
  name: web
  namespace: web
spec:
  interval: 10m
  url: oci://ghcr.io/acme/charts/web
  ref:
    semver: "0.1.0"
  layerSelector:
    mediaType: application/vnd.cncf.helm.chart.content.v1.tar+gzip
    operation: copy
  secretRef:
    name: ghcr-credentials
`;
const release = { name: "web", namespace: "web", chart: "web", version: "0.1.0" };
const files = (m: Record<string, string>) => new Map<string, string | null>(Object.entries(m));

describe("flux release settings", () => {
  test("carried spec: Flux settings as they are, Helm's CRD handling never, identity fields only when they're the default", () => {
    const out = carriedSpec(parse(HR));
    expect(out.carried).toEqual({
      interval: "10m",
      timeout: "10m",
      install: { serverSideApply: true, remediation: { retries: 0 } },
      upgrade: { serverSideApply: "enabled", remediation: { retries: 0 } },
      driftDetection: { mode: "disabled" },
      maxHistory: 5,
      releaseName: "web",
    });
    expect(out.crdPolicy).toEqual(["spec.install.crds (CreateReplace)"]);
    expect(out.dropped).toEqual(["suspend"]);
    expect(carriedSpec({ metadata: { name: "web", namespace: "web" }, spec: { releaseName: "other", dependsOn: [{ name: "db" }], serviceAccountName: "flux" } }).carried).toEqual({ dependsOn: [{ name: "db" }], serviceAccountName: "flux" });
  });

  test("chartRef target: OCIRepository only, namespace defaults to the HelmRelease's", () => {
    expect(chartRefTarget(parse(HR))).toEqual({ name: "web", namespace: "web" });
    expect(chartRefTarget({ metadata: { namespace: "web" }, spec: { chartRef: { kind: "OCIRepository", name: "src", namespace: "flux-system" } } })).toEqual({ name: "src", namespace: "flux-system" });
    expect(chartRefTarget({ metadata: { namespace: "web" }, spec: { chartRef: { kind: "HelmChart", name: "x" } } })).toMatchObject({ refusal: expect.stringContaining("HelmChart") });
    expect(chartRefTarget({ spec: {} })).toBeNull();
  });

  test("OCIRepository: semver or tag (prefix kept), refused when pinned by digest, filtered, unpinned or another version", () => {
    const semver = readOciRepository(parse(OCI), "0.1.0");
    expect(semver).toEqual({ oci: { name: "web", namespace: "web", refKind: "semver", tagPrefix: "", spec: expect.objectContaining({ url: "oci://ghcr.io/acme/charts/web", secretRef: { name: "ghcr-credentials" } }) } });
    const withRef = (ref: string) => parse(OCI.replace('    semver: "0.1.0"', ref));
    expect(readOciRepository(withRef("    tag: v2.7.3-fips.1"), "2.7.3-fips.1")).toMatchObject({ oci: { refKind: "tag", tagPrefix: "v" } });
    expect(readOciRepository(withRef("    tag: 2.7.3-fips.1"), "2.7.3-fips.1")).toMatchObject({ oci: { refKind: "tag", tagPrefix: "" } });
    const refused = (ref: string, version = "0.1.0") => ("refusals" in readOciRepository(withRef(ref), version) ? (readOciRepository(withRef(ref), version) as { refusals: string[] }).refusals.join(" ") : "");
    expect(refused('    semver: "0.1.0"\n    digest: sha256:abc')).toContain("pins the chart by digest");
    expect(refused("    tag: latest")).toContain('pulls the tag "latest"');
    expect(refused('    semver: "0.2.0"')).toContain("asks for 0.2.0, but the cluster runs 0.1.0");
    expect(refused('    semver: ">=0.1.0"\n    semverFilter: ".*-rc.*"')).toContain("semverFilter");
    expect(refused("    {}")).toContain("no ref.tag or ref.semver");
    // A range is fine: Charthouse pins exact versions from the first upgrade.
    expect(readOciRepository(withRef('    semver: ">=0.1.0"'), "0.1.0")).toMatchObject({ oci: { refKind: "semver" } });
  });

  test("render: the OCIRepository as adopted, ref moved to the new version", () => {
    const oci = (readOciRepository(parse(OCI), "0.1.0") as { oci: Parameters<typeof renderOciRepository>[0] }).oci;
    expect(renderOciRepository(oci, "0.2.0")).toEqual({
      apiVersion: "source.toolkit.fluxcd.io/v1",
      kind: "OCIRepository",
      metadata: { name: "web", namespace: "web" },
      spec: { interval: "10m", url: "oci://ghcr.io/acme/charts/web", layerSelector: { mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip", operation: "copy" }, secretRef: { name: "ghcr-credentials" }, ref: { semver: "0.2.0" } },
    });
    expect(renderOciRepository({ ...oci, refKind: "tag", tagPrefix: "v" }, "0.2.0").spec).toMatchObject({ ref: { tag: "v0.2.0" } });
  });

  test("adopted settings: chartRef with its OCIRepository; chart form; unreadable is null", () => {
    expect(adoptedFluxSettings(HR, OCI, "0.1.0")).toMatchObject({ chartForm: "chartRef", ociRepository: { name: "web", refKind: "semver" }, carriedSpec: { maxHistory: 5 } });
    expect(adoptedFluxSettings(HR, null, "0.1.0")).toBeNull();
    expect(adoptedFluxSettings("kind: HelmRelease\nmetadata: {name: web, namespace: web}\nspec:\n  chart: {spec: {chart: web}}\n  timeout: 5m\n", null, "0.1.0")).toEqual({ chartForm: "chart", ociRepository: null, carriedSpec: { timeout: "5m" } });
  });

  test("renderDelivery, chartRef: overlay holds the OCIRepository and a chartRef HelmRelease (same chart name from the artifact), no shared release base", () => {
    const settings = adoptedFluxSettings(HR, OCI, "0.1.0")!;
    const out = renderDelivery({
      driver: "flux",
      cluster: { id: "c1", name: "prod", environment: "prod", labels: {} },
      chart: { name: "web", version: "0.2.0", repoUrl: "oci://ghcr.io/acme/charts/web" },
      release: { name: "web", namespace: "web" },
      layers: [],
      overrides: { replicaCount: 3 },
      flux: settings,
    });
    const at = (p: string) => out.find((f) => f.path === p);
    expect(out.some((f) => f.path.startsWith("apps/web/0.2.0/release/"))).toBe(false);
    expect(parse(at("clusters/prod/web/kustomization.yaml")!.content).resources).toEqual(["ocirepository.yaml", "helmrelease.yaml"]);
    expect(parse(at("clusters/prod/web/ocirepository.yaml")!.content).spec.ref).toEqual({ semver: "0.2.0" });
    const hr = parse(at("clusters/prod/web/helmrelease.yaml")!.content);
    expect(hr.metadata).toEqual({ name: "web", namespace: "web" });
    expect(hr.spec.chart).toBeUndefined();
    expect(hr.spec.chartRef).toEqual({ kind: "OCIRepository", name: "web" });
    expect(hr.spec).toMatchObject({ interval: "10m", timeout: "10m", maxHistory: 5, releaseName: "web", driftDetection: { mode: "disabled" }, install: { crds: "Skip", serverSideApply: true, remediation: { retries: 0 } }, upgrade: { crds: "Skip", serverSideApply: "enabled" } });
    expect(parse(at("clusters/prod/web/values-patch.yaml")!.content).spec).toEqual({ values: { replicaCount: 3 } });
  });

  test("renderDelivery, chart form with carried fields: the shared base stays, the overlay patch carries them (CRD handling stays Skip)", () => {
    const out = renderDelivery({
      driver: "flux",
      cluster: { id: "c1", name: "prod", environment: "prod", labels: {} },
      chart: { name: "web", version: "0.2.0", repoUrl: "https://charts.example.com" },
      release: { name: "web", namespace: "web" },
      layers: [],
      overrides: {},
      flux: { chartForm: "chart", ociRepository: null, carriedSpec: { timeout: "15m", install: { remediation: { retries: 3 } } } },
    });
    expect(out.some((f) => f.path === "apps/web/0.2.0/release/helmrelease.yaml")).toBe(true);
    expect(parse(out.find((f) => f.path === "clusters/prod/web/values-patch.yaml")!.content).spec).toEqual({ timeout: "15m", install: { remediation: { retries: 3 }, crds: "Skip" }, values: {} });
    // No settings: exactly as before.
    const plain = renderDelivery({ driver: "flux", cluster: { id: "c1", name: "prod", environment: "prod", labels: {} }, chart: { name: "web", version: "0.2.0", repoUrl: "https://charts.example.com" }, release: { name: "web", namespace: "web" }, layers: [], overrides: {} });
    expect(parse(plain.find((f) => f.path === "clusters/prod/web/values-patch.yaml")!.content).spec).toEqual({ values: {} });
    expect(parse(plain.find((f) => f.path === "clusters/prod/web/kustomization.yaml")!.content).resources).toEqual(["../../../apps/web/0.2.0/release"]);
  });

  test("adoption check: chartRef is no longer refused; its OCIRepository must be found, single and its own", () => {
    const repo = files({ "apps/web/helmrelease.yaml": HR, "apps/web/ocirepository.yaml": OCI });
    const doc = findDocs(repo, { kind: "HelmRelease", name: "web", namespace: "web" })[0]!;
    const ociDoc = findDocs(repo, { kind: "OCIRepository", name: "web", namespace: "web" })[0]!;
    const ok = checkFluxHelmRelease({ doc, release, catalogChart: "web", origin: null, oci: { doc: ociDoc, docs: 1, users: 1, searched: "apps/web" } });
    expect(ok.refusals).toEqual([]);
    expect(ok.notes.join(" ")).toContain("Carried into Charthouse's HelmRelease on every upgrade, as they are: spec.interval, spec.timeout, spec.install, spec.upgrade, spec.driftDetection, spec.maxHistory, spec.releaseName.");
    expect(ok.notes.join(" ")).toContain("Not carried: spec.install.crds (CreateReplace)");
    expect(ok.notes.join(" ")).toContain("moves with the HelmRelease");
    expect(ok.notes.join(" ")).not.toContain("so its first upgrade drops them: spec.interval");
    expect(checkFluxHelmRelease({ doc, release, catalogChart: "web", origin: null, oci: { doc: null, docs: 0, users: 1, searched: "apps/web" } }).refusals.join(" ")).toContain("isn't under apps/web");
    expect(checkFluxHelmRelease({ doc, release, catalogChart: "web", origin: null, oci: { doc: ociDoc, docs: 1, users: 2, searched: "apps/web" } }).refusals.join(" ")).toContain("is shared");
    // Still refused: the risky ones.
    const risky = findDocs(files({ "a.yaml": HR.replace("  releaseName: web\n", "  releaseName: other\n") }), { kind: "HelmRelease", name: "web", namespace: "web" })[0]!;
    expect(checkFluxHelmRelease({ doc: risky, release, catalogChart: "web", origin: null, oci: { doc: ociDoc, docs: 1, users: 1, searched: "." } }).refusals.join(" ")).toContain('spec.releaseName is "other"');
  });

  test("guard and move: the OCIRepository is guarded, moved and removed with the HelmRelease (same file or its own)", () => {
    const own = { path: "apps/web/helmrelease.yaml", index: 0, content: HR, kustomization: "resources:\n  - sa.yaml\n  - ocirepository.yaml\n  - helmrelease.yaml\n" };
    const oci = { path: "apps/web/ocirepository.yaml", index: 0, content: OCI, kustomization: own.kustomization };
    const guard = fluxGuardFiles(own, oci);
    expect(guard.map((f) => f.path)).toEqual(["apps/web/helmrelease.yaml", "apps/web/ocirepository.yaml"]);
    expect(guard.every((f) => f.after!.includes("kustomize.toolkit.fluxcd.io/prune: disabled"))).toBe(true);
    const after = new Map(guard.map((f) => [f.path, f.after!]));
    const move = fluxMoveFiles({ prefix: "", cluster: "prod", chart: "web", releaseName: "web", source: { ...own, content: after.get(own.path)! }, oci: { ...oci, content: after.get(oci.path)! }, index: { before: null, after: "resources: []\n" } });
    const by = new Map(move.map((f) => [f.path, f]));
    expect(by.get("clusters/prod/web/ocirepository.yaml")!.after).toBe(OCI);
    expect(by.get("clusters/prod/web/helmrelease.yaml")!.after).toBe(HR);
    expect(parse(by.get("clusters/prod/web/kustomization.yaml")!.after!).resources).toEqual(["ocirepository.yaml", "helmrelease.yaml"]);
    expect(by.get("apps/web/helmrelease.yaml")!.after).toBeNull();
    expect(by.get("apps/web/ocirepository.yaml")!.after).toBeNull();
    expect(parse(by.get("apps/web/kustomization.yaml")!.after!).resources).toEqual(["sa.yaml"]);

    // One file with both: one edit, both documents gone.
    const both = { path: "apps/web/release.yaml", index: 1, content: `${OCI}---\n${HR}`, kustomization: null };
    const g2 = fluxGuardFiles(both, { ...both, index: 0 });
    expect(g2).toHaveLength(1);
    expect(g2[0]!.after!.match(/prune: disabled/g)).toHaveLength(2);
    const m2 = fluxMoveFiles({ prefix: "", cluster: "prod", chart: "web", releaseName: "web", source: { ...both, content: g2[0]!.after! }, oci: { ...both, index: 0 }, index: { before: null, after: "resources: []\n" } });
    expect(m2.find((f) => f.path === "apps/web/release.yaml")).toMatchObject({ after: null, note: "Deleted: it held only the HelmRelease and OCIRepository" });
    expect(m2.find((f) => f.path === "clusters/prod/web/ocirepository.yaml")!.after).not.toContain("prune");
  });
});
