import { describe, expect, test } from "bun:test";

import { classifyDrift, crdSpecDigest } from "./drift";

const spec = {
  group: "example.com",
  names: { kind: "Widget", plural: "widgets" },
  scope: "Namespaced",
  versions: [{ name: "v1", served: true, storage: true }],
};

describe("crdSpecDigest", () => {
  test("key order doesn't matter", () => {
    const reordered = { versions: spec.versions, scope: "Namespaced", names: { plural: "widgets", kind: "Widget" }, group: "example.com" };
    expect(crdSpecDigest(reordered)).toBe(crdSpecDigest(spec));
  });

  test("an injected caBundle and a defaulted conversion don't count", () => {
    const withWebhook = (caBundle?: string) => ({
      ...spec,
      conversion: { strategy: "Webhook", webhook: { conversionReviewVersions: ["v1"], clientConfig: { service: { name: "w", namespace: "ns" }, ...(caBundle ? { caBundle } : {}) } } },
    });
    expect(crdSpecDigest(withWebhook("LS0tLS1CRUdJTi..."))).toBe(crdSpecDigest(withWebhook()));
    expect(crdSpecDigest({ ...spec, conversion: { strategy: "None" } })).toBe(crdSpecDigest(spec));
  });

  test("a real change does count", () => {
    expect(crdSpecDigest({ ...spec, scope: "Cluster" })).not.toBe(crdSpecDigest(spec));
  });
});

describe("classifyDrift", () => {
  const revs = [{ digest: "new" }, { digest: "mid" }, { digest: "old" }];
  test("in sync, behind, ahead, modified, untracked", () => {
    expect(classifyDrift("mid", revs, 1)).toBe("in_sync");
    expect(classifyDrift("old", revs, 1)).toBe("behind");
    expect(classifyDrift("new", revs, 1)).toBe("ahead");
    expect(classifyDrift("hand-edited", revs, 1)).toBe("modified");
    expect(classifyDrift("mid", revs, null)).toBe("untracked");
  });
});
