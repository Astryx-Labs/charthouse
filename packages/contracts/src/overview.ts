/**
 * The Overview: fleet posture across security and chart health
 * (packages/domain/src/overview.ts).
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { IssueKind, IssueSeverity } from "./issues";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
});

const Driver = z.enum(["flux", "argocd", "helm", "managed"]);
const Score = z.number().int().nullable();
const Counts = z.object({ critical: z.number().int(), high: z.number().int(), medium: z.number().int(), low: z.number().int() });
const Link = z.object({ label: z.string(), href: z.string() });
const PostureArea = z.enum(["security", "drift", "currency", "configuration", "delivery"]);
const MatrixCell = z.object({ status: z.enum(["ok", "warn", "bad", "none"]), label: z.string(), flags: z.array(z.string()) });

export const PostureOverview = z.object({
  generatedAt: z.iso.datetime(),
  environment: z.string().nullable(),
  /** Environments, most critical first. */
  environments: z.array(z.string()),
  days: z.number().int(),
  clusters: z.number().int(),
  /** Charts running somewhere in scope. */
  charts: z.number().int(),
  /** 0–100 each; null when there's nothing to measure. drag: the lowest area. */
  posture: z.object({ overall: Score, label: z.string(), security: Score, drift: Score, currency: Score, configuration: Score, delivery: Score, drag: PostureArea.nullable() }),
  categories: z.object({
    vulnerabilities: z.object({ total: z.number().int(), bySeverity: Counts, exploited: z.number().int(), criticalWithFix: z.number().int(), unsignedImages: z.number().int() }),
    drift: z.object({ clusters: z.number().int(), modifiedClusters: z.number().int(), crdsBehind: z.number().int(), crdsModified: z.number().int(), releases: z.number().int().default(0), releasesBreaking: z.number().int().default(0) }),
    currency: z.object({ releases: z.number().int(), onLatest: z.number().int(), behind: z.number().int(), endOfLife: z.number().int(), violations: z.number().int() }),
    misconfig: z.object({ total: z.number().int(), bySeverity: Counts, privileged: z.number().int() }),
    delivery: z.object({ inFlight: z.number().int(), awaiting: z.number().int(), autoPaused: z.number().int(), failing: z.number().int(), successRate: z.number().nullable(), medianHoursToDone: z.number().nullable() }),
    coverage: z.object({ share: z.number().nullable(), agentsReporting: z.number().int(), agentsSilent: z.number().int(), versionsScanned: z.number().int(), runningVersions: z.number().int(), releasesNotInCatalog: z.number().int() }),
  }),
  chartsByRisk: z.array(
    z.object({
      chartId: z.string(),
      name: z.string(),
      latest: z.string().nullable(),
      /** Versions running in scope, oldest first. */
      running: z.array(z.string()),
      risk: z.object({ score: z.number().int(), severity: IssueSeverity }),
      /** From the worst release in scope: its running images when known, else its chart version's defaults. */
      cves: z.object({ kev: z.number().int(), critical: z.number().int(), high: z.number().int(), scanned: z.boolean(), runningReleases: z.number().int().optional() }),
      misconfig: z.object({ high: z.number().int(), privileged: z.number().int() }),
      drift: z.object({ behind: z.number().int(), modified: z.number().int() }),
      currency: z.object({ releases: z.number().int(), onLatest: z.number().int(), endOfLife: z.number().int() }),
      environments: z.array(z.object({ name: z.string(), clusters: z.number().int() })),
      action: Link.nullable(),
    }),
  ),
  combinations: z.array(
    z.object({
      clusterId: z.string(),
      cluster: z.string(),
      environment: z.string().nullable(),
      driver: Driver,
      severity: IssueSeverity,
      kinds: z.array(IssueKind),
      conditions: z.array(z.enum(["production", "direct driver"])),
      issueKeys: z.array(z.string()),
      issues: z.array(z.object({ key: z.string(), kind: IssueKind, title: z.string(), severity: IssueSeverity })),
    }),
  ),
  matrix: z.object({ environments: z.array(z.string()), rows: z.array(z.object({ chartId: z.string(), name: z.string(), cells: z.record(z.string(), MatrixCell) })) }),
  trend: z.object({
    points: z.array(z.object({ day: z.string(), critical: z.number().int().nullable(), high: z.number().int().nullable(), medium: z.number().int().nullable() })),
    change: z.number().nullable(),
  }),
  needsYou: z.array(z.object({ key: z.string(), severity: IssueSeverity, title: z.string(), firstSeenAt: z.iso.datetime(), href: z.string(), action: Link.nullable() })),
  activeIssues: z.number().int(),
  delivery: z.object({
    inFlight: z.number().int(),
    awaiting: z.number().int(),
    successRate: z.number().nullable(),
    byDriver: z.object({ flux: z.number().int(), argocd: z.number().int(), helm: z.number().int(), managed: z.number().int() }),
    upgradesWaiting: z.number().int(),
    breakingUpgrades: z.number().int(),
  }),
});
export type PostureOverview = z.infer<typeof PostureOverview>;

export const overviewContract = {
  overview: {
    /** Fleet posture across security and chart health, optionally for one environment, with a 7–90 day issue trend. */
    posture: base.input(z.object({ environment: z.string().max(63).optional(), days: z.number().int().min(7).max(90).default(30) }).default({ days: 30 })).output(PostureOverview),
  },
};
