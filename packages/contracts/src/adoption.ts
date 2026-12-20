/**
 * Where running releases come from, and taking them over:
 *
 * - ReleaseOrigin: what the spoke agent reads about a release's delivery
 *   (read-only, metadata only): the chart's source URL, the Flux
 *   Kustomization / Argo CD Application that applies it, and the facts an
 *   adoption needs to be safe (prune guard, deletion finalizer, the Helm
 *   release identity).
 * - imports.hints: what the agents report about charts that aren't imported
 *   yet, so "Import chart" links open a pre-filled import.
 * - adoption: move a release Charthouse didn't deliver under Charthouse
 *   (packages/domain/src/adoption.ts). A rollout of kind "adopt" through the
 *   same approvals as any other.
 *
 * Merged into the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
});

const Driver = z.enum(["flux", "argocd", "helm", "managed"]);
const ManagedBy = z.enum(["helm", "flux", "argocd"]);
const k8sName = z.string().min(1).max(253);

/**
 * How a release is delivered, as the agent sees it (all optional: older agents and RBAC without the Flux source /
 * kustomize read rules send less). URLs only, with any user:password@ stripped; never secrets or values.
 */
export const ReleaseOrigin = z.object({
  /** Where the chart is pulled from: a Helm repository URL (https://…) or an OCI reference (oci://…). */
  chartUrl: z.string().max(2048).nullable(),
  /** The object that applies the HelmRelease / Application, from the owner labels the controllers set. */
  owner: z
    .object({
      kind: z.enum(["Kustomization", "Application"]),
      name: z.string().max(253),
      namespace: z.string().max(253),
      /** Flux: the Kustomization's spec.path (repo-relative). */
      path: z.string().max(1024).nullable(),
      /** Flux: whether that Kustomization prunes (deletes objects that leave its source). */
      prune: z.boolean().nullable(),
      /** Flux: the URL of the GitRepository it applies from. */
      sourceUrl: z.string().max(2048).nullable(),
    })
    .nullable(),
  /** Flux: the live HelmRelease carries kustomize.toolkit.fluxcd.io/prune: disabled (no Kustomization deletes it). */
  pruneDisabled: z.boolean().optional(),
  /** Argo CD: the Application carries the resources finalizer (deleting the Application deletes its workloads). */
  deletesResources: z.boolean().optional(),
  /** The Helm release the controller manages: Flux names it <targetNamespace>-<name> with targetNamespace, or spec.releaseName. */
  helmRelease: z.object({ name: z.string().max(253), namespace: z.string().max(253) }).optional(),
  /** Argo CD: the Application's argocd-image-updater.argoproj.io/* annotations (Image Updater settings: image lists, strategies, secret NAMES). */
  imageUpdater: z.record(z.string().max(253), z.string().max(2048)).optional(),
});
export type ReleaseOrigin = z.infer<typeof ReleaseOrigin>;

/** What the agents report about a chart, for a pre-filled import. */
export const ImportHint = z.object({
  chart: z.string(),
  /** The catalog chart of that name, when there is one. */
  chartId: z.uuid().nullable(),
  /** Versions releases of it run, newest first. */
  versions: z.array(z.string()),
  /** Versions of it already in the catalog. */
  imported: z.array(z.string()),
  /** Where clusters pull it from (Helm repo or oci:// URLs), most used first. */
  chartUrls: z.array(z.string()),
  /** Releases of it in the fleet. */
  releases: z.number().int(),
});
export type ImportHint = z.infer<typeof ImportHint>;

/** One file of an adoption's pull request, before and after (null: the file doesn't exist on that side). */
export const AdoptionFile = z.object({ path: z.string(), before: z.string().nullable(), after: z.string().nullable(), note: z.string() });
export type AdoptionFile = z.infer<typeof AdoptionFile>;

/**
 * Flux: what to do when the ImageUpdateAutomation that advances the HelmRelease's image tags wouldn't cover it
 * after the move. update-path: the move PR also changes that automation's spec.update.path. hand-over: Charthouse
 * owns the image tags from the move on (keep-current), and the markers are removed in its own files.
 */
export const AdoptionImageChoice = z.enum(["update-path", "hand-over"]);
export type AdoptionImageChoice = z.infer<typeof AdoptionImageChoice>;

export const AdoptionInput = z.object({ clusterId: z.uuid(), namespace: k8sName, name: k8sName, managedBy: ManagedBy, images: AdoptionImageChoice.optional() });
export type AdoptionInput = z.infer<typeof AdoptionInput>;

/** Flux: the moved HelmRelease would leave the path of the ImageUpdateAutomation that advances its image tags. */
export const AdoptionImageAutomation = z.object({
  /** "Flux image automation <ns/name> updates ./…; the moved HelmRelease would be outside it …" */
  warning: z.string(),
  /** The automation (ns/name). */
  automation: z.string(),
  /** Choice (a): change its spec.update.path in the move PR, when its file is found once in the repo Charthouse writes to. */
  updatePath: z.discriminatedUnion("available", [
    z.object({ available: z.literal(true), file: z.string(), from: z.string(), to: z.string(), how: z.enum(["repoint", "widen", "root"]), note: z.string() }),
    z.object({ available: z.literal(false), reason: z.string() }),
  ]),
  /** Choice (b): hand the image tags to Charthouse; the ImagePolicies the markers name (the user may delete them later). */
  handOver: z.object({ policies: z.array(z.string()) }),
  /** The choice this plan shows (default: update-path when available). */
  choice: AdoptionImageChoice,
});
export type AdoptionImageAutomation = z.infer<typeof AdoptionImageAutomation>;

export const AdoptionPlan = z.object({
  release: z.object({ clusterId: z.uuid(), cluster: z.string(), driver: Driver, namespace: z.string(), name: z.string(), managedBy: ManagedBy, chart: z.string(), version: z.string() }),
  /** The catalog chart and version the release runs (null when not imported). */
  chart: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  version: z.object({ id: z.uuid(), version: z.string() }).nullable(),
  /** How it's adopted: a pull request (flux, argocd) or recording ownership only (helm, managed). */
  method: z.enum(["pull-request", "record"]),
  /** Flux only: 2 when the PR that moves the HelmRelease must wait for a first PR that adds the prune guard to it. */
  steps: z.number().int().min(1).max(2),
  /** Why it can't be adopted (empty: it can). */
  refusals: z.array(z.string()),
  /** What stays the same, word for word: release name, namespace, chart name, values. */
  identical: z.array(z.string()),
  notes: z.array(z.string()),
  /** The GitOps repo the PR goes to. */
  repo: z.object({ name: z.string(), baseBranch: z.string() }).nullable(),
  /** Where the release's object is defined now (repo path), when found. */
  source: z.object({ path: z.string(), kind: z.string(), name: z.string() }).nullable(),
  /** The change the first PR proposes (step 1 when there are two). */
  files: z.array(AdoptionFile),
  /** Two steps: the second PR (the move), as it would look once step 1 is merged. */
  moveFiles: z.array(AdoptionFile),
  approvalsRequired: z.number().int(),
  /** Lifecycle policies that refuse it now (freezes). */
  blockedBy: z.array(z.string()),
  /** Flux: set when image automation would stop advancing the moved HelmRelease's tags, with the two ways out. */
  imageAutomation: AdoptionImageAutomation.nullable().default(null),
});
export type AdoptionPlan = z.infer<typeof AdoptionPlan>;

export const adoptionContract = {
  imports: {
    /** What the agents report about these charts (by name): versions running, source URLs, what's imported. */
    hints: base.input(z.object({ charts: z.array(z.string().min(1).max(253)).min(1).max(50) })).output(z.array(ImportHint)),
  },
  adoption: {
    /** Whether and how a running release can be adopted, with the PR it would open. Nothing is stored or proposed. */
    plan: base.input(AdoptionInput).output(AdoptionPlan),
    /** Store the adoption as a rollout (kind adopt; owners/admins): same approvals, freezes and locks as any rollout. */
    create: base.input(AdoptionInput).output(z.object({ ref: z.string() })),
  },
};
