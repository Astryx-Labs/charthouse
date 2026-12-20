import { describe, expect, test } from "bun:test";

import { filterInventory, fixRoute, inventoryKey, inventoryTotals, parseInventoryFilter, pinnedByDigest, shortDigest, sortInventory, type InventoryRow } from "./image-inventory";

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;

describe("pinnedByDigest", () => {
  test("a digest in the reference pins it, with or without a tag", () => {
    expect(pinnedByDigest(`ghcr.io/acme/web@${D1}`)).toBe(true);
    expect(pinnedByDigest(`ghcr.io/acme/web:1.2@${D1}`)).toBe(true);
  });
  test("tags alone, malformed digests and other algorithms don't", () => {
    expect(pinnedByDigest("ghcr.io/acme/web:1.2")).toBe(false);
    expect(pinnedByDigest("nginx")).toBe(false);
    expect(pinnedByDigest("ghcr.io/acme/web@sha256:abc")).toBe(false);
    expect(pinnedByDigest(`ghcr.io/acme/web@sha512:${"a".repeat(64)}`)).toBe(false);
  });
});

test("inventoryKey: the digest that runs, else the reference", () => {
  expect(inventoryKey({ digest: D1, image: "a:1" })).toBe(D1);
  expect(inventoryKey({ digest: null, image: "a:1" })).toBe("a:1");
});

test("shortDigest", () => {
  expect(shortDigest(D1)).toBe("aaaaaaaaaaaa");
  expect(shortDigest(null)).toBeNull();
});

describe("fixRoute", () => {
  const base = { chart: "web", version: "1.0.0", chartId: "c1", chartVersionId: "v1", repository: "ghcr.io/acme/web", digest: D1 };
  test("chart not in the catalog", () => {
    expect(fixRoute({ ...base, chartId: null, chartVersionId: null, defaults: null })).toEqual({ kind: "chart-not-imported", chart: "web" });
  });
  test("version not imported", () => {
    expect(fixRoute({ ...base, chartVersionId: null, defaults: null })).toEqual({ kind: "version-not-imported", chart: "web", chartId: "c1", version: "1.0.0" });
  });
  test("defaults unknown", () => {
    expect(fixRoute({ ...base, defaults: null }).kind).toBe("unknown");
    expect(fixRoute({ ...base, defaults: [] }).kind).toBe("unknown");
  });
  test("same digest as a default: the chart's own image", () => {
    expect(fixRoute({ ...base, defaults: [{ repository: "ghcr.io/acme/web", digest: D1 }] }).kind).toBe("chart-default");
  });
  test("default's repository with no resolved digest counts as the chart's image", () => {
    expect(fixRoute({ ...base, defaults: [{ repository: "ghcr.io/acme/web", digest: null }] }).kind).toBe("chart-default");
  });
  test("another tag of the default repository, or another image: values override", () => {
    expect(fixRoute({ ...base, defaults: [{ repository: "ghcr.io/acme/web", digest: D2 }] })).toMatchObject({ kind: "values-override", sameRepository: true });
    expect(fixRoute({ ...base, repository: "ghcr.io/me/web-fips", defaults: [{ repository: "ghcr.io/acme/web", digest: D2 }] })).toMatchObject({ kind: "values-override", sameRepository: false });
  });
});

const row = (p: Partial<InventoryRow>): InventoryRow => ({
  display: "x",
  repository: null,
  digest: null,
  signed: null,
  pinned: false,
  counts: { kev: 0, critical: 0, high: 0, medium: 0, low: 0 },
  criticalWithFix: 0,
  uses: [],
  ...p,
});
const use = (name: string, clusterId = "k1", chart = name) => ({ name, namespace: name, cluster: "prod", chart, clusterId });

describe("totals, filters and order", () => {
  const rows = [
    row({ display: "ghcr.io/acme/web:1", digest: D1, signed: false, pinned: true, criticalWithFix: 2, counts: { kev: 1, critical: 2, high: 0, medium: 0, low: 0 }, uses: [use("web"), use("web", "k2")] }),
    row({ display: "quay.io/cilium/cilium:1.18", signed: true, uses: [use("cilium")] }),
    row({ display: "busybox:1.36", signed: null, criticalWithFix: 1, counts: { kev: 0, critical: 1, high: 3, medium: 0, low: 0 }, uses: [use("api", "k1", "web")] }),
  ];
  test("tiles", () => {
    expect(inventoryTotals(rows)).toEqual({ images: 3, unsigned: 1, signatureUnknown: 1, verified: 0, untrusted: 0, criticalWithFix: 2, criticalWithFixCharts: 1, exploited: 1, tagOnly: 2, releases: 4, clusters: 2 });
    expect(inventoryTotals([])).toMatchObject({ images: 0, releases: 0, clusters: 0 });
  });
  test("chips", () => {
    expect(filterInventory(rows, "unsigned").map((r) => r.display)).toEqual(["ghcr.io/acme/web:1"]);
    expect(filterInventory(rows, "critical-fix")).toHaveLength(2);
    expect(filterInventory(rows, "tag-only").map((r) => r.display)).toEqual(["quay.io/cilium/cilium:1.18", "busybox:1.36"]);
    expect(filterInventory(rows, "all")).toHaveLength(3);
  });
  test("search matches image, digest and where it runs", () => {
    expect(filterInventory(rows, "all", "CILIUM")).toHaveLength(1);
    expect(filterInventory(rows, "all", "aaaaaa")).toHaveLength(1);
    expect(filterInventory(rows, "all", "api")).toHaveLength(1);
    expect(filterInventory(rows, "unsigned", "cilium")).toHaveLength(0);
  });
  test("parseInventoryFilter falls back to all", () => {
    expect(parseInventoryFilter("tag-only")).toBe("tag-only");
    expect(parseInventoryFilter("nope")).toBe("all");
    expect(parseInventoryFilter(undefined)).toBe("all");
  });
  test("exploited first, then critical with a fix", () => {
    expect(sortInventory(rows).map((r) => r.display)).toEqual(["ghcr.io/acme/web:1", "busybox:1.36", "quay.io/cilium/cilium:1.18"]);
  });
});
