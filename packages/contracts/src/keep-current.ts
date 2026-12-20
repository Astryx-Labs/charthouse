/**
 * Keep current (packages/domain/src/keep-current.ts, rules in @charthouse/core/keep-current): per chart and
 * environment, plan the rollout when a newer chart version reaches the catalog, under the environment's gates,
 * on every delivery driver. Plus the release state view ("Adopt and keep current") and the hand-over of image
 * tags from Flux image automation / Argo CD Image Updater. Merged into the main contract in ./index.ts.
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
/** Environment names as clusters use them: lowercase letters, digits and dashes. */
const envName = z.string().max(63).regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
const k8sName = z.string().min(1).max(253);

export const KeepMode = z.enum(["off", "propose", "auto"]);
export type KeepMode = z.infer<typeof KeepMode>;
export const KeepFollow = z.enum(["patch", "minor", "any"]);
export type KeepFollow = z.infer<typeof KeepFollow>;

/** Who changes a release's image tags besides Charthouse, as detected from the agent's report. */
export const ImageAutomationInfo = z.object({
  kind: z.enum(["flux", "argocd-image-updater"]),
  /** Flux: the ImagePolicies (ns/name) for images the release runs. */
  policies: z.array(z.string()),
  /** Argo CD Image Updater: its image-list annotation, when set. */
  images: z.string().nullable(),
});
export type ImageAutomationInfo = z.infer<typeof ImageAutomationInfo>;

export const OverrideUpdate = z.object({ path: z.string(), from: z.string(), to: z.string() });
export const PinnedOverride = z.object({ path: z.string(), value: z.string(), oldDefault: z.string().nullable(), newDefault: z.string() });

/** How a keep-current rollout came about, shown on the rollout page. */
export const KeepCurrentOrigin = z.object({
  trigger: z.enum(["source-sync", "publish", "policy", "plan-now"]),
  /** "source sync imported 0.99.63 from ghcr.io/acme/charts". */
  triggerText: z.string(),
  environment: z.string(),
  mode: KeepMode,
  follow: KeepFollow,
  /** auto: approved by the keep-current system actor (no person) and started by auto-advance. */
  decision: z.enum(["propose", "auto"]),
  /** Why it was auto-approved, or why it fell back to propose. */
  reasons: z.array(z.string()),
  /** Clusters in the environment running the chart that this rollout leaves out, and why ("adopt first", outside the follow range). */
  skipped: z.array(z.object({ clusterId: z.uuid(), cluster: z.string(), reason: z.string() })),
  /** Per target: image overrides moved to the new defaults, user-pinned ones left alone, or tags owned by image automation. */
  images: z.array(z.object({ clusterId: z.uuid(), cluster: z.string(), updates: z.array(OverrideUpdate), pinned: z.array(PinnedOverride), automation: z.enum(["flux", "argocd-image-updater"]).nullable() })),
  /** The environment merges keep-current PRs itself once checks pass. */
  autoMerge: z.boolean(),
});
export type KeepCurrentOrigin = z.infer<typeof KeepCurrentOrigin>;

export const KeepCurrentRow = z.object({
  chartId: z.uuid(),
  chart: z.string(),
  environment: z.string(),
  mode: KeepMode,
  follow: KeepFollow,
  /** A policy is stored (false: shown with the defaults, off). */
  saved: z.boolean(),
  updatedBy: z.string().nullable(),
  /** Chart versions releases of it run in this environment, newest first. */
  running: z.array(z.string()),
  /** Running image versions (core/running-version) where they differ from the chart's defaults. */
  runningImages: z.array(z.string()),
  clusters: z.number().int(),
  /** Releases delivered by Charthouse (its own or adopted): keep-current plans for these. */
  delivered: z.number().int(),
  /** Releases delivered by a repo Charthouse doesn't own, or outside Git: adopt first. */
  notDelivered: z.number().int(),
  /** The newest catalog version the follow range allows from what runs; null: current. */
  target: z.string().nullable(),
  /** Clusters (delivered by Charthouse) behind `target`. */
  behind: z.number().int(),
  imageAutomation: z.array(z.object({ cluster: z.string(), kind: z.enum(["flux", "argocd-image-updater"]), owner: z.enum(["automation", "charthouse"]).nullable() })),
  /** A keep-current rollout planned and not finished yet. */
  pending: z.object({ ref: z.string(), version: z.string(), status: z.string() }).nullable(),
  /** One line: why nothing would happen, or what to do first. */
  note: z.string().nullable(),
});
export type KeepCurrentRow = z.infer<typeof KeepCurrentRow>;

export const KeepCurrentEnvironment = z.object({
  name: z.string(),
  /** null: the default rule (1, or 2 for breaking). */
  approvalsRequired: z.number().int().nullable(),
  bakeMinutes: z.number().int(),
  autoMergeKeepCurrent: z.boolean(),
  freeze: z.object({ endsAt: z.string(), reason: z.string() }).nullable(),
  clusters: z.number().int(),
});
export type KeepCurrentEnvironment = z.infer<typeof KeepCurrentEnvironment>;

export const KeepCurrentOverview = z.object({
  rows: z.array(KeepCurrentRow),
  environments: z.array(KeepCurrentEnvironment),
  /** Application charts with no release in any environment: shown "not deployed". */
  notDeployed: z.array(z.object({ chartId: z.uuid(), chart: z.string(), latest: z.string().nullable() })),
});
export type KeepCurrentOverview = z.infer<typeof KeepCurrentOverview>;

export const KeepCurrentPlanOutcome = z.object({
  /** The rollout planned; null when nothing was planned (see `message`). */
  ref: z.string().nullable(),
  version: z.string().nullable(),
  decision: z.enum(["propose", "auto"]).nullable(),
  message: z.string(),
  skipped: z.array(z.object({ cluster: z.string(), reason: z.string() })),
});
export type KeepCurrentPlanOutcome = z.infer<typeof KeepCurrentPlanOutcome>;

export const KeepReleaseInput = z.object({ clusterId: z.uuid(), namespace: k8sName, name: k8sName, managedBy: ManagedBy });

export const KeepStepState = z.enum(["done", "next", "waiting", "in-progress", "not-needed", "blocked"]);

/** The release state view: what runs, who changes it, and what keep-current would do. */
export const KeepReleaseState = z.object({
  release: z.object({ clusterId: z.uuid(), cluster: z.string(), driver: Driver, environment: z.string().nullable(), namespace: z.string(), name: z.string(), managedBy: ManagedBy, chart: z.string(), version: z.string() }),
  chart: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  /** The newest published catalog version. */
  latest: z.object({ id: z.uuid(), version: z.string() }).nullable(),
  images: z.object({ version: z.string().nullable(), images: z.array(z.string()), differsFromChartDefaults: z.boolean().nullable(), matchesLatestDefaults: z.boolean().nullable() }).nullable(),
  deliveredBy: z.object({ kind: z.enum(["charthouse", "gitops", "outside"]), rolloutRef: z.string().nullable(), owner: z.string().nullable() }),
  /** current, behind, templates-behind (images already the latest defaults, chart templates not), unknown. */
  status: z.object({ kind: z.enum(["current", "behind", "templates-behind", "unknown"]), text: z.string() }),
  automation: ImageAutomationInfo.nullable(),
  /** Who moves the image tags: image automation, Charthouse (handed over), or nothing recorded. */
  imageOwner: z.enum(["automation", "charthouse"]).nullable(),
  /** ImagePolicies the user may delete once images are handed over (Charthouse never deletes them). */
  handedOverPolicies: z.array(z.string()),
  policy: z.object({ mode: KeepMode, follow: KeepFollow, saved: z.boolean() }).nullable(),
  /** Keep-current or adoption rollouts for this release that aren't finished. */
  pending: z.array(z.object({ ref: z.string(), kind: z.string(), status: z.string(), version: z.string() })),
  steps: z.object({ adopt: KeepStepState, catchUp: KeepStepState, handOver: KeepStepState, keepCurrent: KeepStepState }),
  /** Why the adoption can't happen now (from adoption.plan), when it can't. */
  adoptRefusals: z.array(z.string()),
  notes: z.array(z.string()),
});
export type KeepReleaseState = z.infer<typeof KeepReleaseState>;

export const keepCurrentContract = {
  keepCurrent: {
    /** Every application chart × environment where it runs: policy, what runs, what keep-current would do. */
    list: base.output(KeepCurrentOverview),
    /** The same rows for one chart (the chart page's entry). */
    chart: base.input(z.object({ chartId: z.uuid() })).output(z.array(KeepCurrentRow)),
    /** Save a chart × environment policy (owners/admins). Returns the catch-up offer: clusters behind now. */
    save: base
      .input(z.object({ chartId: z.uuid(), environment: envName, mode: KeepMode, follow: KeepFollow }))
      .output(z.object({ behind: z.number().int(), target: z.string().nullable(), clusters: z.array(z.string()) })),
    /** Plan the catch-up rollout now for a chart × environment (owners/admins), under its saved policy. */
    planNow: base.input(z.object({ chartId: z.uuid(), environment: envName })).output(KeepCurrentPlanOutcome),
    /** The release state view: running now, changed outside Charthouse, and the adopt-and-keep-current steps. */
    release: base.input(KeepReleaseInput).output(KeepReleaseState),
    /**
     * Hand a release's image tags over to Charthouse, or give them back to image automation (owners/admins).
     * Charthouse removes the $imagepolicy markers only in files it owns (the adoption's move PR, or the next
     * keep-current PR) and lists the ImagePolicies the user may delete; it never deletes them itself.
     */
    handOverImages: base.input(KeepReleaseInput.extend({ handOver: z.boolean() })).output(z.object({ ok: z.literal(true), policies: z.array(z.string()) })),
  },
};
