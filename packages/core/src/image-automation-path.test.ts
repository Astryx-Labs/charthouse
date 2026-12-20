import { describe, expect, test } from "bun:test";

import { commonParent, countImageMarkers, gitRepoKey, imageAutomationCoverage, pathCovers, proposedUpdatePath, repoDir, setUpdatePath, type ImageUpdateAutomationFact } from "./image-automation-path";

const FROM = "clusters/default/apps/billing-api/helmrelease.yaml";
const TO = "charthouse/clusters/k8s-prod/billing-api/helmrelease.yaml";
const REPO = "https://github.com/acme/infrastructure.git";
const auto = (path: string | null, extra: Partial<ImageUpdateAutomationFact> = {}): ImageUpdateAutomationFact => ({
  namespace: "flux-system",
  name: "billing-api",
  path,
  source: { kind: "GitRepository", namespace: "flux-system", name: "flux-system", url: REPO },
  checkoutBranch: "main",
  pushBranch: "main",
  ...extra,
});
const check = (automations: ImageUpdateAutomationFact[] | null, markers = 3) =>
  imageAutomationCoverage({ markers, policies: ["flux-system/billing-api"], from: FROM, to: TO, automations, repoUrls: [REPO], baseBranch: "main", cluster: "k8s-prod" });

describe("path coverage", () => {
  test("normalises ./, slashes and the root", () => {
    expect(repoDir("./clusters/default/")).toBe("clusters/default");
    expect(repoDir("./")).toBe("");
    expect(repoDir(".")).toBe("");
    expect(repoDir(null)).toBe("");
  });

  test("a prefix covers by whole segments; unset or ./ covers everything", () => {
    expect(pathCovers("./clusters/default", FROM)).toBe(true);
    expect(pathCovers("clusters/default/", FROM)).toBe(true);
    expect(pathCovers("./clusters/default", TO)).toBe(false);
    expect(pathCovers("./clusters/def", FROM)).toBe(false);
    expect(pathCovers("./", TO)).toBe(true);
    expect(pathCovers(null, TO)).toBe(true);
    expect(pathCovers("./charthouse", TO)).toBe(true);
  });

  test("common parent is by segments", () => {
    expect(commonParent("./clusters/default/apps/x", "clusters/k8s-prod/x")).toBe("clusters");
    expect(commonParent("clusters/default", "charthouse/clusters/k8s-prod")).toBe("");
    expect(commonParent("clusters/default", "clusters/defaults")).toBe("clusters");
  });

  test("Git URLs compare across https, ssh, scp-like, credentials and .git", () => {
    expect(gitRepoKey("https://github.com/Acme/Infrastructure.git")).toBe("github.com/acme/infrastructure");
    expect(gitRepoKey("ssh://git@github.com/acme/infrastructure")).toBe("github.com/acme/infrastructure");
    expect(gitRepoKey("git@github.com:acme/infrastructure.git")).toBe("github.com/acme/infrastructure");
    expect(gitRepoKey("ssh://git@github.com:22/acme/infrastructure.git")).toBe("github.com/acme/infrastructure");
  });
});

describe("imageAutomationCoverage", () => {
  test("no markers: nothing to check", () => {
    expect(check([auto("./clusters/default")], 0).status).toBe("no-markers");
  });

  test("the automation misses the new place: a warning naming it and its path", () => {
    const r = check([auto("./clusters/default")]);
    expect(r.status).toBe("outside");
    if (r.status !== "outside") return;
    expect(r.warning).toStartWith("Flux image automation flux-system/billing-api updates ./clusters/default; the moved HelmRelease would be outside it");
    expect(r.automations.map((a) => a.name)).toEqual(["billing-api"]);
    expect(r.notes).toEqual([]);
  });

  test("covered when an automation of the old place also covers the new one (root, or a wide path)", () => {
    expect(check([auto(null)]).status).toBe("covered");
    expect(check([auto("./clusters/default"), auto("./", { name: "all" })])).toMatchObject({ status: "covered", automations: ["flux-system/all"] });
  });

  test("only automations of the same repository count; one without a reported repository is assumed to be it", () => {
    const other = auto("./", { source: { kind: "GitRepository", namespace: "flux-system", name: "apps", url: "https://github.com/acme/apps" } });
    expect(check([other]).status).toBe("none");
    expect(check([auto("./clusters/default", { source: undefined })]).status).toBe("outside");
    expect(check([auto("./clusters/default", { source: { kind: "GitRepository", namespace: "flux-system", name: "flux-system", url: null } })]).status).toBe("outside");
  });

  test("nothing reported: an explicit note, not silence", () => {
    const r = check(null);
    expect(r.status).toBe("unknown");
    expect(r.notes[0]).toStartWith("Couldn't check Flux image automation: the agent can't read ImageUpdateAutomations");
  });

  test("reported but none covers the old place: says nothing advances them today", () => {
    expect(check([]).notes[0]).toContain("reports no Flux ImageUpdateAutomation");
    expect(check([auto("./clusters/other")]).notes[0]).toContain("none of k8s-prod's Flux ImageUpdateAutomations covers");
  });

  test("an automation pushing to another branch is noted", () => {
    const r = check([auto(null, { pushBranch: "image-updates" })]);
    expect(r.status).toBe("covered");
    expect(r.notes).toEqual(["Flux image automation flux-system/billing-api pushes its tag updates to image-updates, not main: they reach the cluster only when image-updates is merged into main."]);
  });
});

describe("proposedUpdatePath", () => {
  test("follows the HelmRelease when nothing else under the old path has markers", () => {
    expect(proposedUpdatePath({ current: "./clusters/default/apps/billing-api", to: TO, otherMarkers: false })).toMatchObject({ path: "./charthouse/clusters/k8s-prod/billing-api", how: "repoint" });
  });
  test("widens to the common parent, else the root with a note", () => {
    expect(proposedUpdatePath({ current: "./clusters/default", to: "clusters/k8s-prod/x/helmrelease.yaml", otherMarkers: true })).toMatchObject({ path: "./clusters", how: "widen" });
    const root = proposedUpdatePath({ current: "./clusters/default", to: TO, otherMarkers: true });
    expect(root).toMatchObject({ path: "./", how: "root" });
    expect(root.note).toContain("repository root");
  });
});

describe("setUpdatePath", () => {
  const file = `# header
apiVersion: image.toolkit.fluxcd.io/v1beta2
kind: ImagePolicy
metadata:
  name: web
---
apiVersion: image.toolkit.fluxcd.io/v1beta2
kind: ImageUpdateAutomation
metadata:
  name: web
spec:
  update:
    # where the markers are
    path: ./clusters/default # trailing
    strategy: Setters


---
kind: Other
`;
  test("only that value's text changes", () => {
    const out = setUpdatePath(file, 1, "./charthouse/clusters/k8s-prod/web");
    expect(out).toBe(file.replace("path: ./clusters/default # trailing", "path: ./charthouse/clusters/k8s-prod/web # trailing"));
  });
  test("null without spec.update.path", () => {
    expect(setUpdatePath(file, 0, "./x")).toBeNull();
    expect(setUpdatePath(file, 5, "./x")).toBeNull();
  });
  test("counts marker lines", () => {
    expect(countImageMarkers('image:\n  tag: v1 # {"$imagepolicy": "flux-system:web:tag"}\n')).toBe(1);
    expect(countImageMarkers(null)).toBe(0);
  });
});
