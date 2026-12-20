/**
 * Contract for global search (the ⌘K command palette): chart names, rollout
 * refs, CRD names, cluster names, releases, CVE ids, running images and issue
 * titles in the viewer's organization. Merged into
 * the main contract in ./index.ts.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

import { IssueKind, IssueSeverity } from "./issues";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
});

/** Most hits per kind a caller may ask for. */
export const SEARCH_MAX_LIMIT = 20;

export const SearchResults = z.object({
  charts: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      description: z.string().nullable(),
      latestVersion: z.string().nullable(),
      source: z.string().nullable(),
      archived: z.boolean(),
    }),
  ),
  rollouts: z.array(
    z.object({
      ref: z.string(),
      chart: z.string(),
      toVersion: z.string(),
      status: z.enum(["planned", "approved", "running", "paused", "done", "aborted"]),
    }),
  ),
  crds: z.array(z.object({ name: z.string(), kind: z.string(), group: z.string() })),
  clusters: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      environment: z.string().nullable(),
      region: z.string().nullable(),
      driver: z.enum(["flux", "argocd", "helm", "managed"]),
    }),
  ),
  /** CVE ids (prefix) in what the organization's clusters run. */
  cves: z.array(z.object({ id: z.string(), severity: z.enum(["critical", "high", "medium", "low", "unknown"]), title: z.string().nullable() })).default([]),
  /** Running images (repository, tag or digest prefix); `key` opens the Images page's image panel. */
  images: z.array(z.object({ key: z.string(), display: z.string(), digest: z.string().nullable(), releases: z.number().int() })).default([]),
  /** Releases the agents report, in the catalog or not. */
  releases: z
    .array(
      z.object({
        clusterId: z.uuid(),
        cluster: z.string(),
        managedBy: z.enum(["helm", "flux", "argocd"]),
        namespace: z.string(),
        name: z.string(),
        chart: z.string(),
        version: z.string(),
        inCatalog: z.boolean(),
      }),
    )
    .default([]),
  /** Issues by title (from three characters). */
  issues: z.array(z.object({ key: z.string(), title: z.string(), kind: IssueKind, severity: IssueSeverity })).default([]),
});
export type SearchResults = z.infer<typeof SearchResults>;

export const searchContract = {
  search: {
    /** Case-insensitive substring match over names and refs (prefix for CVE ids and images), at most `limit` hits per kind. */
    query: base
      .input(z.object({ query: z.string().trim().min(1).max(100), limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).default(5) }))
      .output(SearchResults),
  },
};
