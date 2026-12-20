import { describe, expect, test } from "bun:test";

import { primaryImages, runningImageVersion, tagVersionCore, versionOfTags, type RunningImageInput } from "./running-version";

const D = `sha256:${"a".repeat(64)}`;
const img = (ref: string, extra: Partial<RunningImageInput> = {}): RunningImageInput => {
  const [path, tag] = ref.split(":") as [string, string | undefined];
  const [registry, ...rest] = path.split("/");
  return { registry: registry!, repository: rest.join("/"), tag: tag ?? null, digest: D, init: false, image: ref, ...extra };
};
const vp = (tag: string) => img(`ghcr.io/acme/billing-api:${tag}`);
const defaults = (tags: string[], appVersion: string | null = null) => ({ images: tags.map((tag) => ({ registry: "ghcr.io", repository: "acme/billing-api", tag })), appVersion });

describe("tagVersionCore / versionOfTags", () => {
  test("a version tag with a suffix keeps its version", () => {
    expect(tagVersionCore("v0.99.61-api")).toBe("v0.99.61");
    expect(tagVersionCore("1.2.3")).toBe("1.2.3");
    expect(tagVersionCore("latest")).toBeNull();
  });

  test("same tag: that tag; same version with suffixes: the version; else mixed", () => {
    expect(versionOfTags(["v1.0.0-rc1"])).toEqual({ version: "v1.0.0-rc1", mixed: false });
    expect(versionOfTags(["v0.99.61", "v0.99.61-api"])).toEqual({ version: "v0.99.61", mixed: false });
    expect(versionOfTags(["v0.99.61", "v0.99.60-api"])).toEqual({ version: null, mixed: true });
    expect(versionOfTags(["main", "latest"])).toEqual({ version: null, mixed: true });
    expect(versionOfTags([])).toEqual({ version: null, mixed: false });
  });
});

describe("primaryImages", () => {
  test("images whose repository the chart ships, not sidecars or init containers", () => {
    const running = [vp("v0.99.61"), img("docker.io/library/redis:7.2"), img("ghcr.io/acme/billing-api:v0.99.61-migrate", { init: true })];
    const p = primaryImages(running, new Set(["ghcr.io/acme/billing-api"]));
    expect(p.matchedDefaults).toBe(true);
    expect(p.images.map((i) => i.tag)).toEqual(["v0.99.61"]);
  });

  test("no repository matches: every non-init image", () => {
    const p = primaryImages([img("docker.io/library/redis:7.2"), img("docker.io/library/busybox:1", { init: true })], new Set(["ghcr.io/x/y"]));
    expect(p).toEqual({ images: [img("docker.io/library/redis:7.2")], matchedDefaults: false });
  });
});

describe("runningImageVersion", () => {
  test("billing-api: chart 0.99.58 running images v0.99.61 set by values, already the latest chart's defaults", () => {
    const v = runningImageVersion([vp("v0.99.61"), vp("v0.99.61-api")], defaults(["v0.99.58", "v0.99.58-api"]), defaults(["v0.99.61", "v0.99.61-api"]));
    expect(v).toEqual({
      version: "v0.99.61",
      mixed: false,
      images: ["ghcr.io/acme/billing-api:v0.99.61", "ghcr.io/acme/billing-api:v0.99.61-api"],
      digestOnly: false,
      differsFromChartDefaults: true,
      matchesLatestDefaults: true,
    });
  });

  test("running the chart's own defaults", () => {
    const v = runningImageVersion([vp("v0.99.58")], defaults(["v0.99.58"]))!;
    expect(v.differsFromChartDefaults).toBe(false);
    expect(v.matchesLatestDefaults).toBeNull();
  });

  test("mixed tags: no version, every image listed", () => {
    const v = runningImageVersion([vp("v0.99.61"), vp("v0.99.59-api")], defaults(["v0.99.58"]))!;
    expect(v.version).toBeNull();
    expect(v.mixed).toBe(true);
    expect(v.images).toHaveLength(2);
    expect(v.differsFromChartDefaults).toBe(true);
  });

  test("digest-only references: no version to read, not a difference Charthouse can see", () => {
    const v = runningImageVersion([img("ghcr.io/acme/billing-api", { tag: null })], defaults(["v0.99.58"]))!;
    expect(v.version).toBeNull();
    expect(v.digestOnly).toBe(true);
    expect(v.mixed).toBe(false);
    expect(v.images).toEqual([`ghcr.io/acme/billing-api@${D.slice(0, 19)}`]);
    expect(v.differsFromChartDefaults).toBeNull();
  });

  test("a rebuild from another repository (values replaced the image) differs from the defaults", () => {
    const v = runningImageVersion([img("registry.internal/fips/billing-api:v0.99.58")], defaults(["v0.99.58"]))!;
    expect(v.version).toBe("v0.99.58");
    expect(v.differsFromChartDefaults).toBe(true);
  });

  test("default images unknown (not scanned): compared to appVersion, else unknown", () => {
    expect(runningImageVersion([vp("v0.99.61")], { images: [], appVersion: "0.99.58" })!.differsFromChartDefaults).toBe(true);
    expect(runningImageVersion([vp("v0.99.58-api")], { images: [], appVersion: "v0.99.58" })!.differsFromChartDefaults).toBe(false);
    expect(runningImageVersion([vp("v0.99.61")], { images: [], appVersion: null })!.differsFromChartDefaults).toBeNull();
    expect(runningImageVersion([vp("v0.99.61")], null)!.differsFromChartDefaults).toBeNull();
  });

  test("no images reported: nothing to show", () => {
    expect(runningImageVersion([], defaults(["v1"]))).toBeNull();
  });
});
