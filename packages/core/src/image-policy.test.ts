import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

import { applyYamlEdits, decideChange, parseValuesPath, pickTag, policyProblem, valuesEdits, valuesWriteProblem, type ImagePolicy } from "./image-policy";

const D1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111";
const D2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222";

describe("pickTag", () => {
  const tags = ["latest", "main", "0.9.0", "1.0.0", "1.2.0", "1.10.0", "1.11.0-rc.1", "2.0.0", "sha-abc123"];

  test("semver: the highest tag in the range, prereleases excluded", () => {
    const pick = pickTag(tags, { kind: "semver", range: ">=1.0.0 <2" });
    expect(pick.tag).toBe("1.10.0");
    expect(pick.reason).toContain("highest");
  });

  test("semver: prereleases only when the range asks for them", () => {
    expect(pickTag(tags, { kind: "semver", range: ">=1.11.0-rc.0 <2" }).tag).toBe("1.11.0-rc.1");
    expect(pickTag(["1.0.0", "1.1.0-rc.1"], { kind: "semver", range: "^1" }).tag).toBe("1.0.0");
  });

  test("semver: v-prefixed tags count, and the plain tag wins a tie", () => {
    expect(pickTag(["v1.2.0", "v1.3.0"], { kind: "semver", range: "^1" }).tag).toBe("v1.3.0");
    expect(pickTag(["v1.3.0", "1.3.0"], { kind: "semver", range: "^1" }).tag).toBe("1.3.0");
    expect(pickTag(["1.3.0", "v1.3.0"], { kind: "semver", range: "^1" }).tag).toBe("1.3.0");
  });

  test("semver: nothing matching says why", () => {
    const pick = pickTag(tags, { kind: "semver", range: ">=3" });
    expect(pick.tag).toBeNull();
    expect(pick.reason).toContain("no tag satisfies >=3");
  });

  test("track: the tag itself, if it exists", () => {
    expect(pickTag(tags, { kind: "track", tag: "main" }).tag).toBe("main");
    expect(pickTag(tags, { kind: "track", tag: "develop" }).tag).toBeNull();
  });
});

describe("policyProblem", () => {
  test("accepts ranges and tags, refuses junk", () => {
    expect(policyProblem({ kind: "semver", range: ">=1.0.0 <2" })).toBeNull();
    expect(policyProblem({ kind: "semver", range: ">>1" })).toContain("Not a SemVer range");
    expect(policyProblem({ kind: "track", tag: "latest" })).toBeNull();
    expect(policyProblem({ kind: "track", tag: "no spaces" })).toContain("Not an image tag");
  });
});

describe("decideChange", () => {
  const semver: ImagePolicy = { kind: "semver", range: "^1" };
  const track: ImagePolicy = { kind: "track", tag: "main" };

  test("the first check builds", () => {
    expect(decideChange(semver, { tag: null, digest: null }, { tag: "1.0.0", digest: D1 }).changed).toBe(true);
  });

  test("same tag and digest: up to date", () => {
    const d = decideChange(track, { tag: "main", digest: D1 }, { tag: "main", digest: D1 });
    expect(d).toEqual({ changed: false, reason: "up to date: main@111111111111" });
  });

  test("track: a new digest behind the tag is a change", () => {
    const d = decideChange(track, { tag: "main", digest: D1 }, { tag: "main", digest: D2 });
    expect(d.changed).toBe(true);
    expect(d.reason).toBe("main moved: 111111111111 → 222222222222");
  });

  test("semver: a newer tag is a change, an older one isn't", () => {
    expect(decideChange(semver, { tag: "1.0.0", digest: D1 }, { tag: "1.1.0", digest: D2 }).changed).toBe(true);
    const older = decideChange(semver, { tag: "1.1.0", digest: D2 }, { tag: "1.0.0", digest: D1 });
    expect(older.changed).toBe(false);
    expect(older.reason).toContain("older than the last built 1.1.0");
  });

  test("a new tag on the same digest is the same image", () => {
    expect(decideChange(semver, { tag: "1.0.0", digest: D1 }, { tag: "1.0.1", digest: D1 }).changed).toBe(false);
  });
});

describe("values edits", () => {
  test("paths", () => {
    expect(parseValuesPath("image.tag")).toEqual(["image", "tag"]);
    expect(parseValuesPath("a..b")).toBeNull();
    expect(parseValuesPath("")).toBeNull();
    expect(valuesWriteProblem({ tagPath: "image.tag", digestPath: null, mode: "split" })).toContain("digest path");
    expect(valuesWriteProblem({ tagPath: "image.tag", digestPath: "image.tag", mode: "split" })).toContain("must differ");
    expect(valuesWriteProblem({ tagPath: "image.tag", digestPath: "image.digest", mode: "split" })).toBeNull();
  });

  test("inline writes tag@digest into the tag path", () => {
    expect(valuesEdits({ tagPath: "image.tag", digestPath: "image.digest", mode: "inline" }, "1.2.0", D1)).toEqual([{ path: ["image", "tag"], value: `1.2.0@${D1}` }]);
  });

  test("split writes tag and digest separately", () => {
    expect(valuesEdits({ tagPath: "image.tag", digestPath: "image.digest", mode: "split" }, "1.2.0", D1)).toEqual([
      { path: ["image", "tag"], value: "1.2.0" },
      { path: ["image", "digest"], value: D1 },
    ]);
  });

  const values = `# Default values for billing-api.
replicaCount: 2

image:
  repository: ghcr.io/acme/billing-api # where it lives
  # The tag Charthouse keeps current.
  tag: "1.0.0" # pinned
  pullPolicy: IfNotPresent

service:
  port: 8080
`;

  test("keeps comments, order and quoting when changing a value in place", () => {
    const out = applyYamlEdits(values, [{ path: ["image", "tag"], value: "1.10" }]);
    expect(out.yaml).toBe(values.replace('tag: "1.0.0" # pinned', 'tag: "1.10" # pinned'));
    expect(out.applied).toEqual([{ path: "image.tag", before: "1.0.0", after: "1.10" }]);
    expect(parse(out.yaml).image.tag).toBe("1.10");
  });

  test("a plain scalar that would read back as a number stays a string", () => {
    const out = applyYamlEdits("image:\n  tag: latest\n", [{ path: ["image", "tag"], value: "1.10" }]);
    expect(parse(out.yaml).image.tag).toBe("1.10");
  });

  test("adds missing keys and parents", () => {
    const out = applyYamlEdits(values, [{ path: ["image", "digest"], value: D1 }]);
    expect(parse(out.yaml).image).toEqual({ repository: "ghcr.io/acme/billing-api", tag: "1.0.0", pullPolicy: "IfNotPresent", digest: D1 });
    expect(out.yaml).toContain("# The tag Charthouse keeps current.");
    expect(parse(applyYamlEdits("", [{ path: ["image", "tag"], value: "1.0.0" }]).yaml)).toEqual({ image: { tag: "1.0.0" } });
    expect(parse(applyYamlEdits("image:\n", [{ path: ["image", "tag"], value: "1.0.0" }]).yaml)).toEqual({ image: { tag: "1.0.0" } });
  });

  test("refuses to overwrite a map or write under a scalar", () => {
    expect(() => applyYamlEdits(values, [{ path: ["image"], value: "x" }])).toThrow("map or list");
    expect(() => applyYamlEdits(values, [{ path: ["replicaCount", "tag"], value: "x" }])).toThrow("not a map");
    expect(() => applyYamlEdits("a: [", [{ path: ["a"], value: "x" }])).toThrow("Not valid YAML");
  });

  test("Chart.yaml appVersion", () => {
    const chart = "apiVersion: v2\nname: billing-api\nversion: 0.3.0\n# app\nappVersion: \"1.0.0\"\n";
    expect(applyYamlEdits(chart, [{ path: ["appVersion"], value: "1.2.0" }]).yaml).toBe(chart.replace('"1.0.0"', '"1.2.0"'));
  });
});
