/**
 * The one-time bootstrap pull request for a GitOps cluster (setup wizard,
 * step 4). After it is merged, every chart Charthouse delivers to the cluster
 * arrives in its own PR with nothing else to edit.
 *
 * Flux:
 * - `<prefix>/clusters/<cluster>/kustomization.yaml`: the cluster's index
 *   (flux-index.ts), merged with what the repo already has; empty resources
 *   on a new cluster, plus the namespace files below.
 * - `<prefix>/bootstrap/<cluster>.yaml`: a Flux Kustomization
 *   `charthouse-<cluster>` in flux-system that applies
 *   `./<prefix>/clusters/<cluster>` from the `flux-system` GitRepository, with
 *   prune, and SOPS decryption (secret `sops-age`) when the organization uses
 *   age keys. The person adds it to their Flux root once.
 * - `<prefix>/namespaces/<ns>.yaml`: optional Namespace objects, listed in the
 *   index as `../../namespaces/<ns>.yaml`. They carry the annotation that
 *   stops Flux from ever pruning a namespace (and everything in it).
 *
 * Argo CD (mirrors renderDelivery's conventions in values.ts: Applications in
 * the cluster's Argo CD namespace, default `argocd`, and project; core/argocd):
 * - `<prefix>/bootstrap/<cluster>.yaml`: an app-of-apps Application
 *   `charthouse-<cluster>` that syncs the `*.application.yaml` files in
 *   `<prefix>/clusters/<cluster>` (no kustomization.yaml there: the
 *   directory holds value files too, so it is a filtered directory source),
 *   and with namespaces a second Application for those Namespace objects
 *   (never deleted by Argo CD).
 *
 * Pure: no I/O. The caller reads the existing index and proposes the files.
 */
import { stringify } from "yaml";

import { argoDestination, argoSettings, describeArgoSettings, IN_CLUSTER_SERVER, type ArgoClusterSettings } from "./argocd";
import { FLUX_INDEX_FILE, mergeFluxIndex, namespaceIndexEntry } from "./flux-index";

export type BootstrapDriver = "flux" | "argocd";

export type BootstrapInput = {
  driver: BootstrapDriver;
  /** The Charthouse cluster name (also its folder in the repo). */
  cluster: string;
  /** The repo's path prefix: everything Charthouse writes goes under it. "" for the repo root. */
  prefix: string;
  /** Namespaces releases may install into, created by this PR. */
  namespaces: string[];
  /** Flux: the organization has age keys, so decrypt SOPS documents with the `sops-age` secret (or `sopsSecret`). */
  sops: boolean;
  /** Flux: the decryption Secret's name when the cluster's settings name one (default sops-age). */
  sopsSecret?: string | null;
  /** Flux: the GitRepository holding Charthouse's folder (default flux-system/flux-system). */
  source?: { namespace: string; name: string };
  /** Flux: `<chart>.flux.yaml` files already in the cluster directory, kept in a new index so nothing is pruned. */
  seedEntries?: string[];
  /** Flux: the cluster's current index on the base branch, or null when there is none. */
  existingIndex: string | null;
  /** Argo CD: the repo and branch the Applications sync from. */
  repo: { url: string; branch: string };
  /** Argo CD: the cluster's settings (core/argocd; null: the defaults). */
  argocd?: ArgoClusterSettings | null;
};

export type BootstrapFile = { path: string; content: string; note: string };

export type BootstrapPlan = {
  files: BootstrapFile[];
  /** The Flux Kustomization / Argo CD Application the PR adds. */
  name: string;
  /** The charthouse/… branch the PR comes from. */
  branch: string;
  /** The bootstrap file, repo-relative. */
  bootstrapPath: string;
  /** The line the person adds to their Flux root (or Argo CD root app) once. */
  rootLine: string;
  /** Or: apply the bootstrap file by hand, once, from a checkout of the merged repo. */
  applyCommand: string;
  /** How to see that it's Ready (the agent doesn't report Flux Kustomizations or Argo CD Applications). */
  readyCommand: string;
  title: string;
  body: string;
};

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const PREFIX_SEGMENT = /^[a-z0-9]([-a-z0-9._]{0,61}[a-z0-9])?$/;
/** Namespaces Charthouse must never own (with prune on, owning them could delete them). */
const RESERVED_NAMESPACES = new Set(["default", "kube-system", "kube-public", "kube-node-lease", "flux-system", "argocd"]);

/** The path prefix, normalized (no leading/trailing slashes), or an error message. */
export function checkPathPrefix(input: string): { prefix: string } | { error: string } {
  const prefix = input.trim().replace(/^\/+|\/+$/g, "");
  if (!prefix) return { prefix: "" };
  const parts = prefix.split("/");
  if (parts.length > 4) return { error: "At most 4 folders deep" };
  for (const p of parts) {
    if (p === "." || p === ".." || p.startsWith(".")) return { error: "No . or .. folders, nothing hidden" };
    if (!PREFIX_SEGMENT.test(p)) return { error: `"${p}": lowercase letters, digits, dots, dashes and underscores` };
  }
  return { prefix };
}

/** Namespace names as typed (comma or space separated), validated; reserved ones refused. */
export function parseNamespaces(input: string | string[]): { namespaces: string[] } | { error: string } {
  const list = (Array.isArray(input) ? input : input.split(/[\s,]+/)).map((n) => n.trim()).filter(Boolean);
  const out = [...new Set(list)].sort();
  if (out.length > 20) return { error: "At most 20 namespaces" };
  for (const n of out) {
    if (!DNS_LABEL.test(n)) return { error: `${n}: a namespace is lowercase letters, digits and dashes (63 at most)` };
    if (RESERVED_NAMESPACES.has(n)) return { error: `${n} is a system namespace: Charthouse won't own it` };
  }
  return { namespaces: out };
}

const y = (doc: unknown) => stringify(doc, { lineWidth: 0 });

export function renderBootstrap(input: BootstrapInput): BootstrapPlan {
  if (!DNS_LABEL.test(input.cluster)) throw new Error(`Not a cluster name: ${JSON.stringify(input.cluster)}`);
  const checked = checkPathPrefix(input.prefix);
  if ("error" in checked) throw new Error(`Path prefix: ${checked.error}`);
  const ns = parseNamespaces(input.namespaces);
  if ("error" in ns) throw new Error(ns.error);
  const prefix = checked.prefix;
  const at = (p: string) => (prefix ? `${prefix}/${p}` : p);
  const name = `charthouse-${input.cluster}`;
  const clusterDir = at(`clusters/${input.cluster}`);
  const bootstrapPath = at(`bootstrap/${input.cluster}.yaml`);
  const files: BootstrapFile[] = [];

  const pruneGuard: Record<string, string> = input.driver === "flux" ? { "kustomize.toolkit.fluxcd.io/prune": "disabled" } : { "argocd.argoproj.io/sync-options": "Delete=false" };
  const namespaceFiles = ns.namespaces.map((n) => ({
    path: at(`namespaces/${n}.yaml`),
    content: y({ apiVersion: "v1", kind: "Namespace", metadata: { name: n, labels: { "app.kubernetes.io/managed-by": "charthouse" }, annotations: pruneGuard } }),
    note: `Namespace ${n}: releases install into it, they never create namespaces themselves. Never pruned.`,
  }));

  const sopsSecret = input.sopsSecret ?? (input.sops ? "sops-age" : null);
  if (input.driver === "flux") {
    files.push({
      path: `${clusterDir}/${FLUX_INDEX_FILE}`,
      content: mergeFluxIndex(input.existingIndex, [...(input.existingIndex === null ? (input.seedEntries ?? []) : []), ...ns.namespaces.map(namespaceIndexEntry)]),
      note: input.existingIndex === null ? "The index, kept by Charthouse: each delivered chart adds its <chart>.flux.yaml here" : "The index, merged with what the repo already lists",
    });
    files.push({
      path: bootstrapPath,
      content: y({
        apiVersion: "kustomize.toolkit.fluxcd.io/v1",
        kind: "Kustomization",
        metadata: { name, namespace: "flux-system" },
        spec: {
          interval: "10m",
          path: `./${clusterDir}`,
          prune: true,
          sourceRef: { kind: "GitRepository", name: input.source?.name ?? "flux-system", ...(input.source && input.source.namespace !== "flux-system" ? { namespace: input.source.namespace } : {}) },
          ...(sopsSecret ? { decryption: { provider: "sops", secretRef: { name: sopsSecret } } } : {}),
        },
      }),
      note: `Flux Kustomization ${name}: applies ./${clusterDir}${sopsSecret ? `, decrypting SOPS documents with the ${sopsSecret} secret` : ""}`,
    });
    files.push(...namespaceFiles);
    return {
      files,
      name,
      branch: `charthouse/bootstrap-${input.cluster}`,
      bootstrapPath,
      rootLine: `  - ../../${bootstrapPath}   # in clusters/<flux-cluster>/kustomization.yaml`,
      applyCommand: `kubectl apply -f ${bootstrapPath}`,
      readyCommand: `kubectl -n flux-system get kustomization ${name}`,
      title: `Bootstrap Charthouse on ${input.cluster}`,
      body: [
        `One-time setup so Charthouse can deliver to ${input.cluster} through Flux.`,
        "",
        `- \`${clusterDir}/${FLUX_INDEX_FILE}\`: the index of everything Charthouse delivers to ${input.cluster}`,
        `- \`${bootstrapPath}\`: the Flux Kustomization \`${name}\` that applies it`,
        ...namespaceFiles.map((f) => `- \`${f.path}\`: a Namespace releases may install into (never pruned)`),
        "",
        `After merging, include \`${bootstrapPath}\` in your Flux root once (or \`kubectl apply -f\` it). Each chart then arrives in its own PR.`,
      ].join("\n"),
    };
  }

  // Applications live with Argo CD (its namespace, in the cluster it runs in: kubernetes.default.svc for the
  // app-of-apps); the Namespace objects go to the cluster's destination, as releases do.
  const argo = argoSettings(input.argocd);
  const apps: Record<string, unknown>[] = [
    {
      apiVersion: "argoproj.io/v1alpha1",
      kind: "Application",
      metadata: { name, namespace: argo.namespace },
      spec: {
        project: argo.project,
        source: { repoURL: input.repo.url, targetRevision: input.repo.branch, path: clusterDir, directory: { include: "*.application.yaml" } },
        destination: { server: IN_CLUSTER_SERVER, namespace: argo.namespace },
        syncPolicy: { automated: { prune: true, selfHeal: true } },
      },
    },
  ];
  if (namespaceFiles.length) {
    const include = ns.namespaces.length === 1 ? `${ns.namespaces[0]}.yaml` : `{${ns.namespaces.map((n) => `${n}.yaml`).join(",")}}`;
    const { namespace: _ns, ...destination } = argoDestination(argo, "");
    apps.push({
      apiVersion: "argoproj.io/v1alpha1",
      kind: "Application",
      metadata: { name: `${name}-namespaces`, namespace: argo.namespace },
      spec: {
        project: argo.project,
        source: { repoURL: input.repo.url, targetRevision: input.repo.branch, path: at("namespaces"), directory: { include } },
        destination,
        syncPolicy: { automated: { prune: false } },
      },
    });
  }
  files.push({
    path: bootstrapPath,
    content: apps.map(y).join("---\n"),
    note: `Argo CD Application ${name}: syncs the *.application.yaml files in ${clusterDir}${namespaceFiles.length ? `, plus ${name}-namespaces for the Namespace objects` : ""}`,
  });
  files.push(...namespaceFiles);
  return {
    files,
    name,
    branch: `charthouse/bootstrap-${input.cluster}`,
    bootstrapPath,
    rootLine: `  - ../../${bootstrapPath}   # in the kustomization your root Argo CD Application syncs`,
    applyCommand: `kubectl -n ${argo.namespace} apply -f ${bootstrapPath}`,
    readyCommand: `kubectl -n ${argo.namespace} get application ${name}`,
    title: `Bootstrap Charthouse on ${input.cluster}`,
    body: [
      `One-time setup so Charthouse can deliver to ${input.cluster} through Argo CD.`,
      "",
      `- \`${bootstrapPath}\`: the Application \`${name}\` that syncs every \`*.application.yaml\` Charthouse writes to \`${clusterDir}\``,
      ...namespaceFiles.map((f) => `- \`${f.path}\`: a Namespace releases may install into (never deleted by Argo CD)`),
      "",
      `Argo CD settings: ${describeArgoSettings(argo)}.`,
      "",
      `After merging, apply \`${bootstrapPath}\` once in the cluster Argo CD runs in (or add it to your root app-of-apps). Each chart then arrives in its own PR.`,
    ].join("\n"),
  };
}
