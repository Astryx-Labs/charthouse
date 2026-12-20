import { describe, expect, test } from "bun:test";

import { parse } from "yaml";

import {
  adoptedByCharthouse,
  adoptionApprovals,
  adoptionMethod,
  argoMoveFiles,
  checkArgoApplication,
  checkFluxHelmRelease,
  dropResource,
  findDocs,
  fluxGuardFiles,
  fluxMoveFiles,
  gitRepoKey,
  gitRepoParts,
  identicalFacts,
  inlineValues,
  lineDiff,
  setAnnotation,
  needsPruneGuard,
  sameGitRepo,
  splitDocs,
  stripUrlCredentials,
  withoutDoc,
} from "./adoption";

const HR = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: ingress-nginx
  namespace: ingress-nginx
spec:
  interval: 30m
  chart:
    spec:
      chart: ingress-nginx
      version: 4.12.0
      sourceRef:
        kind: HelmRepository
        name: ingress-nginx
        namespace: flux-system
  values:
    controller:
      replicaCount: 2 # two zones
`;
const REPO = `apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: ingress-nginx
  namespace: flux-system
spec:
  url: https://kubernetes.github.io/ingress-nginx
`;
const FILE = `# ingress\n${REPO}---\n${HR}`;
const release = { name: "ingress-nginx", namespace: "ingress-nginx", chart: "ingress-nginx", version: "4.12.0" };
const found = () => findDocs(new Map([["infra/controllers/ingress.yaml", FILE]]), { kind: "HelmRelease", name: "ingress-nginx", namespace: "ingress-nginx" });

describe("finding and editing documents verbatim", () => {
  test("finds the HelmRelease in a multi-document file and keeps its text as written", () => {
    const docs = found();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.index).toBe(1);
    expect(docs[0]!.text).toContain("replicaCount: 2 # two zones");
  });

  test("namespace must match when the document sets one", () => {
    expect(findDocs(new Map([["a.yaml", HR]]), { kind: "HelmRelease", name: "ingress-nginx", namespace: "other" })).toEqual([]);
  });

  test("removing a document keeps the others byte for byte; the last one deletes the file", () => {
    const rest = withoutDoc(FILE, 1)!;
    expect(rest).toBe(`# ingress\n${REPO}`);
    expect(withoutDoc(HR, 0)).toBeNull();
    // A comment-only header with nothing else left: nothing to keep.
    expect(withoutDoc(`# just a header\n---\n${HR}`, 1)).toBeNull();
    expect(splitDocs(FILE).length).toBe(2);
  });

  test("dropping a file from a directory's kustomization.yaml", () => {
    const k = "apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\nresources:\n  - ./ingress.yaml\n  - cert-manager.yaml\n";
    expect(parse(dropResource(k, "ingress.yaml")!)).toEqual({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: ["cert-manager.yaml"] });
    expect(dropResource(k, "other.yaml")).toBeNull();
  });
});

describe("Flux checks", () => {
  test("a plain HelmRelease on a catalog chart of the same name can be adopted", () => {
    const out = checkFluxHelmRelease({ doc: found()[0]!, release, catalogChart: "ingress-nginx", origin: { chartUrl: null, owner: null, helmRelease: { name: "ingress-nginx", namespace: "ingress-nginx" } } });
    expect(out.refusals).toEqual([]);
    expect(out.notes.join(" ")).toContain("spec.interval");
  });

  test("refuses whatever would make helm-controller reinstall or render differently", () => {
    const doc = (spec: string) => findDocs(new Map([["x.yaml", HR.replace("  interval: 30m\n", `  interval: 30m\n${spec}`)]]), { kind: "HelmRelease", name: "ingress-nginx", namespace: "ingress-nginx" })[0]!;
    const refusals = (spec: string, catalogChart = "ingress-nginx") => checkFluxHelmRelease({ doc: doc(spec), release, catalogChart, origin: null }).refusals;
    expect(refusals("", "nginx")[0]).toContain("uninstalled and reinstalled");
    expect(refusals("  releaseName: nginx\n")[0]).toContain("releaseName");
    expect(refusals("  targetNamespace: web\n")[0]).toContain("targetNamespace");
    expect(refusals("  storageNamespace: flux-system\n")[0]).toContain("storageNamespace");
    expect(refusals("  valuesFrom:\n    - kind: ConfigMap\n      name: x\n")[0]).toContain("valuesFrom");
    expect(refusals("  postRenderers:\n    - kustomize: {}\n")[0]).toContain("postRenderers");
    expect(refusals("  kubeConfig:\n    secretRef:\n      name: remote\n")[0]).toContain("another cluster");
    expect(refusals("  timeout: ${TIMEOUT}\n")[0]).toContain("substitution");
  });

  test("the file must say the version the cluster runs (else something else is applied)", () => {
    const out = checkFluxHelmRelease({ doc: found()[0]!, release: { ...release, version: "4.13.0" }, catalogChart: "ingress-nginx", origin: null });
    expect(out.refusals[0]).toContain("isn't what's applied");
    const range = findDocs(new Map([["x.yaml", HR.replace("version: 4.12.0", 'version: "4.x"')]]), { kind: "HelmRelease", name: "ingress-nginx", namespace: "ingress-nginx" })[0]!;
    expect(checkFluxHelmRelease({ doc: range, release, catalogChart: "ingress-nginx", origin: null }).refusals).toEqual([]);
  });

  test("the Helm release the agent reports must be the one this HelmRelease manages", () => {
    const out = checkFluxHelmRelease({ doc: found()[0]!, release, catalogChart: "ingress-nginx", origin: { chartUrl: null, owner: null, helmRelease: { name: "nginx", namespace: "ingress-nginx" } } });
    expect(out.refusals[0]).toContain("must match");
  });

  test("a namespace set by kustomize can't be moved safely", () => {
    const doc = findDocs(new Map([["x.yaml", HR.replace("  namespace: ingress-nginx\n", "")]]), { kind: "HelmRelease", name: "ingress-nginx", namespace: "ingress-nginx" })[0]!;
    expect(checkFluxHelmRelease({ doc, release, catalogChart: "ingress-nginx", origin: null }).refusals[0]).toContain("no metadata.namespace");
  });
});

describe("Flux pull requests", () => {
  const source = { path: "infra/controllers/ingress.yaml", index: 1, content: FILE, kustomization: "resources:\n  - ingress.yaml\n" };

  test("step 1 only adds the prune guard to the HelmRelease where it is", () => {
    const [f] = fluxGuardFiles(source);
    expect(f!.path).toBe("infra/controllers/ingress.yaml");
    const docs = splitDocs(f!.after!).map((d) => parse(d));
    expect(docs[1].metadata.annotations).toEqual({ "kustomize.toolkit.fluxcd.io/prune": "disabled" });
    expect(docs[1].spec).toEqual(parse(HR).spec);
    expect(splitDocs(f!.after!)[0]).toBe(splitDocs(FILE)[0]!);
  });

  test("the move keeps the HelmRelease's text, drops only the guard, and removes it from the old file in the same change", () => {
    const guarded = fluxGuardFiles(source)[0]!.after!;
    const files = fluxMoveFiles({ prefix: "", cluster: "prod", chart: "ingress-nginx", releaseName: "ingress-nginx", source: { ...source, content: guarded }, index: { before: null, after: "resources:\n  - ingress-nginx.flux.yaml\n" } });
    expect(files.map((f) => [f.path, f.before === null ? "add" : f.after === null ? "delete" : "edit"])).toEqual([
      ["clusters/prod/ingress-nginx/helmrelease.yaml", "add"],
      ["clusters/prod/ingress-nginx/kustomization.yaml", "add"],
      ["clusters/prod/ingress-nginx.flux.yaml", "add"],
      ["clusters/prod/kustomization.yaml", "add"],
      ["infra/controllers/ingress.yaml", "edit"],
    ]);
    // Same object: name, namespace, chart and values, comments included; no prune guard on the moved copy.
    expect(files[0]!.after).toBe(HR);
    const ks = parse(files[2]!.after!);
    expect(ks).toMatchObject({ kind: "Kustomization", metadata: { name: "ingress-nginx", namespace: "flux-system" }, spec: { path: "./clusters/prod/ingress-nginx", prune: true } });
    expect(files[4]!.after).toBe(`# ingress\n${REPO}`);
  });

  test("a file that held only the HelmRelease is deleted, and its kustomization entry with it", () => {
    const files = fluxMoveFiles({ prefix: "gitops", cluster: "prod", chart: "ingress-nginx", releaseName: "ingress-nginx", source: { path: "infra/ingress.yaml", index: 0, content: HR, kustomization: "resources:\n  - ingress.yaml\n  - other.yaml\n" }, index: { before: "resources: []\n", after: "resources:\n  - ingress-nginx.flux.yaml\n" } });
    expect(files.find((f) => f.path === "infra/ingress.yaml")!.after).toBeNull();
    expect(parse(files.find((f) => f.path === "infra/kustomization.yaml")!.after!)).toEqual({ resources: ["other.yaml"] });
    expect(files[0]!.path).toBe("gitops/clusters/prod/ingress-nginx/helmrelease.yaml");
    expect(parse(files[2]!.after!).spec.path).toBe("./gitops/clusters/prod/ingress-nginx");
  });

  test("the guard is needed unless the current Kustomization doesn't prune or the guard is already live", () => {
    expect(needsPruneGuard(null)).toBe(true);
    expect(needsPruneGuard({ chartUrl: null, owner: { kind: "Kustomization", name: "apps", namespace: "flux-system", path: "./x", prune: true, sourceUrl: null } })).toBe(true);
    expect(needsPruneGuard({ chartUrl: null, owner: { kind: "Kustomization", name: "apps", namespace: "flux-system", path: "./x", prune: false, sourceUrl: null } })).toBe(false);
    expect(needsPruneGuard({ chartUrl: null, owner: null, pruneDisabled: true })).toBe(false);
  });
});

describe("Argo CD", () => {
  const APP = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: cilium
  namespace: argocd
spec:
  destination:
    server: https://kubernetes.default.svc
    namespace: kube-system
  source:
    chart: cilium
    repoURL: https://helm.cilium.io
    targetRevision: 1.16.5
    helm:
      valuesObject:
        kubeProxyReplacement: true
`;
  const doc = (text: string) => findDocs(new Map([["apps/cilium.yaml", text]]), { kind: "Application", name: "cilium", namespace: "argocd" })[0]!;

  test("refuses the resources finalizer or a different chart name", () => {
    expect(checkArgoApplication({ doc: doc(APP), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null }).refusals).toEqual([]);
    expect(checkArgoApplication({ doc: doc(APP.replace("  namespace: argocd\n", "  namespace: argocd\n  finalizers:\n    - resources-finalizer.argocd.argoproj.io\n")), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null }).refusals[0]).toContain("finalizer");
    expect(checkArgoApplication({ doc: doc(APP), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: { chartUrl: null, owner: null, deletesResources: true } }).refusals[0]).toContain("finalizer");
    expect(checkArgoApplication({ doc: doc(APP), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium-oss", origin: null }).refusals[0]).toContain("exactly the same name");
  });

  test("a helm.releaseName of its own is kept (Charthouse plans on the Helm release); a file that disagrees with the live release is refused", () => {
    const renamed = doc(APP.replace("    helm:\n", "    helm:\n      releaseName: cni\n"));
    const ok = checkArgoApplication({ doc: renamed, release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null, liveRelease: { name: "cni", namespace: "kube-system" } });
    expect(ok.refusals).toEqual([]);
    expect(ok.notes.join(" ")).toContain("Helm release (kube-system/cni)");
    const stale = checkArgoApplication({ doc: renamed, release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null, liveRelease: { name: "cilium", namespace: "kube-system" } });
    expect(stale.refusals[0]).toContain("renders kube-system/cni");
    expect(checkArgoApplication({ doc: doc(APP.replace("    namespace: kube-system\n", "")), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null }).refusals[0]).toContain("destination.namespace");
  });

  test("an ApplicationSet-generated Application is refused with the generator to edit", () => {
    const r = checkArgoApplication({ doc: doc(APP), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null, applicationSet: "cluster-addons" });
    expect(r.refusals[0]).toContain("generated by the ApplicationSet cluster-addons");
    expect(r.refusals[0]).toContain("Edit the generator");
    const owned = APP.replace("  namespace: argocd\n", "  namespace: argocd\n  ownerReferences:\n    - apiVersion: argoproj.io/v1alpha1\n      kind: ApplicationSet\n      name: addons\n");
    expect(checkArgoApplication({ doc: doc(owned), release: { name: "cilium", chart: "cilium" }, catalogChart: "cilium", origin: null }).refusals[0]).toContain("ApplicationSet addons");
  });

  test("the move copies the Application as it is", () => {
    const files = argoMoveFiles({ prefix: "", cluster: "prod", chart: "cilium", source: { path: "apps/cilium.yaml", index: 0, content: APP, kustomization: null } });
    expect(files).toEqual([
      { path: "clusters/prod/cilium.application.yaml", before: null, after: APP, note: expect.any(String) },
      { path: "apps/cilium.yaml", before: APP, after: null, note: expect.any(String) },
    ]);
    expect(inlineValues("argocd", APP)).toEqual({ kubeProxyReplacement: true });
  });
});

describe("helpers", () => {
  test("approvals: never fewer than one; method per driver", () => {
    expect(adoptionApprovals()).toBe(1);
    expect(adoptionApprovals(0)).toBe(1);
    expect(adoptionApprovals(2)).toBe(2);
    expect(adoptionMethod("flux")).toBe("pull-request");
    expect(adoptionMethod("managed")).toBe("record");
  });

  test("Git URLs compare across https, ssh and scp style", () => {
    expect(gitRepoKey("https://github.com/Acme/Infrastructure.git")).toBe("github.com/acme/infrastructure");
    expect(sameGitRepo("ssh://git@github.com/acme/infrastructure", "https://github.com/acme/infrastructure")).toBe(true);
    expect(sameGitRepo("git@github.com:acme/infrastructure.git", "https://github.com/acme/infrastructure/")).toBe(true);
    expect(sameGitRepo("https://github.com/acme/other", "https://github.com/acme/infrastructure")).toBe(false);
    expect(sameGitRepo(null, "https://github.com/acme/infrastructure")).toBeNull();
    expect(stripUrlCredentials("https://user:token@charts.example.com/x?y=1")).toBe("https://charts.example.com/x");
  });

  test("Git URL normalisation: case, .git, trailing slashes, credentials, ports, query and fragment", () => {
    const want = "github.com/acme/infrastructure";
    for (const url of [
      "https://github.com/acme/infrastructure",
      "https://GitHub.com/Acme/Infrastructure.git",
      "https://github.com/acme/infrastructure.git/",
      "https://github.com/acme/infrastructure///",
      "https://x-access-token:ghs_secret@github.com/acme/infrastructure.git",
      "https://user@github.com:443/acme/infrastructure",
      "ssh://git@github.com:22/acme/infrastructure.git",
      "git@github.com:acme/infrastructure.git",
      "https://github.com/acme/infrastructure.git?ref=main#readme",
      "  https://github.com/acme//infrastructure  ",
    ]) {
      expect(gitRepoKey(url)).toBe(want);
    }
    expect(gitRepoKey("")).toBeNull();
    expect(gitRepoKey(null)).toBeNull();
    expect(gitRepoParts("https://GitLab.example.com/Group/Sub/Project.git")).toEqual({ host: "gitlab.example.com", path: "group/sub/project" });
    expect(gitRepoParts("git@github.com:billing-api/infrastructure.git")).toEqual({ host: "github.com", path: "billing-api/infrastructure" });
    expect(gitRepoParts("https://github.com/")).toBeNull();
    expect(gitRepoParts("https://github.com")).toBeNull();
    // A renamed repository is a different URL: only the forge can say they're the same.
    expect(sameGitRepo("https://github.com/billing-api/infrastructure.git", "https://github.com/acme/infrastructure")).toBe(false);
  });

  test("adopted once Charthouse's own object applies it", () => {
    const owner = (name: string, kind: "Kustomization" | "Application" = "Kustomization") => ({ chartUrl: null, owner: { kind, name, namespace: kind === "Kustomization" ? "flux-system" : "argocd", path: null, prune: true, sourceUrl: null } });
    expect(adoptedByCharthouse({ driver: "flux", cluster: "prod", releaseName: "ingress-nginx", origin: owner("ingress-nginx") })).toBe(true);
    expect(adoptedByCharthouse({ driver: "flux", cluster: "prod", releaseName: "ingress-nginx", origin: owner("infra-controllers") })).toBe(false);
    expect(adoptedByCharthouse({ driver: "argocd", cluster: "prod", releaseName: "cilium", origin: owner("charthouse-prod", "Application") })).toBe(true);
  });

  test("what stays identical, and a line diff", () => {
    expect(identicalFacts({ managedBy: "flux", ...release })[0]).toBe("HelmRelease name and namespace: ingress-nginx/ingress-nginx");
    expect(lineDiff("a\nb\nc\n", "a\nc\nd\n")).toEqual([
      { kind: " ", text: "a" },
      { kind: "-", text: "b" },
      { kind: " ", text: "c" },
      { kind: "+", text: "d" },
    ]);
    expect(inlineValues("flux", HR)).toEqual({ controller: { replicaCount: 2 } });
  });
});

describe("guard edits keep the file's text", () => {
  test("a long quoted string is not re-folded when the prune guard is added", () => {
    const text = [
      "apiVersion: source.toolkit.fluxcd.io/v1",
      "kind: OCIRepository",
      "metadata:",
      "  name: billing-api",
      "  namespace: billing-api",
      "spec:",
      "  verify:",
      "    provider: cosign",
      "    matchOIDCIdentity:",
      '      - issuer: "^https://token\\\\.actions\\\\.githubusercontent\\\\.com$"',
      '        subject: "^https://github\\\\.com/acme/billing-api/\\\\.github/workflows/release\\\\.yml@refs/(tags/v.*|heads/main)$"',
      "",
    ].join("\n");
    const out = setAnnotation(text, "kustomize.toolkit.fluxcd.io/prune", "disabled");
    const subject = text.split("\n").find((l) => l.includes("subject:"))!;
    expect(out).toContain(subject);
    expect(out).toContain("kustomize.toolkit.fluxcd.io/prune: disabled");
  });
});
