/**
 * The Images page's rules: one row per distinct image releases run (agent reports: the spec reference and
 * the digest pods report), whether it's pinned, what fixing it takes, the tiles and the filters. Pure.
 *
 *   inventoryKey     how running images are told apart: the digest that runs, else the reference as written
 *   pinnedByDigest   the spec reference names a digest (`…@sha256:<hex>`), so a re-pushed tag can't change it
 *   fixRoute         where a fix for one use of an image would have to come from
 *   inventoryTotals  the tiles
 *   filterInventory  the chips and the search box
 */

const SPEC_DIGEST = /@sha256:[0-9a-f]{64}$/;

/** A digest that runs is the identity; without one (no pod reported it), the reference as written. */
export function inventoryKey(i: { digest: string | null; image: string }): string {
  return i.digest ?? i.image;
}

/** The reference pins a digest: the tag (if any) can be re-pushed without changing what runs. */
export function pinnedByDigest(specImage: string): boolean {
  return SPEC_DIGEST.test(specImage.trim());
}

export type FixRoute =
  /** The release's chart isn't in the catalog: no upgrade path, CRD diff or plan until it's imported. */
  | { kind: "chart-not-imported"; chart: string }
  /** The chart is in the catalog, but not the version the release runs: its defaults can't be compared. */
  | { kind: "version-not-imported"; chart: string; chartId: string; version: string }
  /** It's one of the chart version's default images: a newer chart version (or a newer build of it) fixes it. */
  | { kind: "chart-default"; chart: string; chartId: string; chartVersionId: string; version: string }
  /** Set by values or image automation (not the version's default): the fix is a new tag in your values. */
  | { kind: "values-override"; chart: string; chartId: string; chartVersionId: string; version: string; sameRepository: boolean }
  /** The version's default images aren't known yet (not scanned), so Charthouse can't tell. */
  | { kind: "unknown"; chart: string; chartId: string; chartVersionId: string; version: string };

export type FixRouteInput = {
  chart: string;
  version: string;
  /** Catalog chart with the release's chart name, if any. */
  chartId: string | null;
  /** Catalog version the release runs, if imported. */
  chartVersionId: string | null;
  /** The image as it runs. */
  repository: string | null;
  digest: string | null;
  /** The version's default images (registry/repository + digest when resolved); null when not listed yet. */
  defaults: { repository: string; digest: string | null }[] | null;
};

export function fixRoute(i: FixRouteInput): FixRoute {
  if (!i.chartId) return { kind: "chart-not-imported", chart: i.chart };
  if (!i.chartVersionId) return { kind: "version-not-imported", chart: i.chart, chartId: i.chartId, version: i.version };
  const base = { chart: i.chart, chartId: i.chartId, chartVersionId: i.chartVersionId, version: i.version };
  if (!i.defaults || !i.defaults.length) return { kind: "unknown", ...base };
  const sameRepo = i.repository ? i.defaults.filter((d) => d.repository === i.repository) : [];
  // Same bytes as a default, or the default's repository where the digest isn't resolved: the chart's own image.
  if (i.digest && i.defaults.some((d) => d.digest === i.digest)) return { kind: "chart-default", ...base };
  if (sameRepo.length && sameRepo.every((d) => !d.digest)) return { kind: "chart-default", ...base };
  return { kind: "values-override", ...base, sameRepository: sameRepo.length > 0 };
}

export type InventoryCounts = { kev: number; critical: number; high: number; medium: number; low: number };

/** What the tiles and filters need of a row. */
export type InventoryRow = {
  display: string;
  repository: string | null;
  digest: string | null;
  signed: boolean | null;
  /** The signature verification result (signatures.ts); absent from older rows. */
  signatureStatus?: "verified" | "untrusted" | "unsigned" | "not_checked" | null;
  pinned: boolean;
  counts: InventoryCounts;
  /** Critical findings with a fixed version (minus "not affected" decisions). */
  criticalWithFix: number;
  uses: { name: string; namespace: string; cluster: string; chart: string; clusterId: string }[];
};

export type InventoryTotals = {
  images: number;
  /** Checked and no cosign signature found. */
  unsigned: number;
  /** Not checked yet (no digest, or not scanned). */
  signatureUnknown: number;
  /** Signed by a trusted signer (signatures.ts). */
  verified: number;
  /** Signed, but by no trusted signer. */
  untrusted: number;
  criticalWithFix: number;
  /** Charts those images are used by. */
  criticalWithFixCharts: number;
  /** Images with at least one CVE on the KEV list. */
  exploited: number;
  tagOnly: number;
  releases: number;
  clusters: number;
};

export function inventoryTotals(rows: readonly InventoryRow[]): InventoryTotals {
  const releases = new Set<string>();
  const clusters = new Set<string>();
  for (const r of rows)
    for (const u of r.uses) {
      releases.add(`${u.clusterId}/${u.namespace}/${u.name}`);
      clusters.add(u.clusterId);
    }
  const crit = rows.filter((r) => r.criticalWithFix > 0);
  return {
    images: rows.length,
    unsigned: rows.filter((r) => r.signed === false).length,
    signatureUnknown: rows.filter((r) => r.signed === null).length,
    verified: rows.filter((r) => r.signatureStatus === "verified").length,
    untrusted: rows.filter((r) => r.signatureStatus === "untrusted").length,
    criticalWithFix: crit.length,
    criticalWithFixCharts: new Set(crit.flatMap((r) => r.uses.map((u) => u.chart))).size,
    exploited: rows.filter((r) => r.counts.kev > 0).length,
    tagOnly: rows.filter((r) => !r.pinned).length,
    releases: releases.size,
    clusters: clusters.size,
  };
}

export const INVENTORY_FILTERS = ["all", "unsigned", "critical-fix", "tag-only"] as const;
export type InventoryFilter = (typeof INVENTORY_FILTERS)[number];

export const parseInventoryFilter = (v: unknown): InventoryFilter => (INVENTORY_FILTERS as readonly unknown[]).includes(v) ? (v as InventoryFilter) : "all";

/** The chip, then the search (image, digest, release, namespace, cluster or chart; case-insensitive). */
export function filterInventory<T extends InventoryRow>(rows: readonly T[], filter: InventoryFilter, query = ""): T[] {
  const q = query.trim().toLowerCase();
  return rows.filter((r) => {
    if (filter === "unsigned" && r.signed !== false) return false;
    if (filter === "critical-fix" && r.criticalWithFix === 0) return false;
    if (filter === "tag-only" && r.pinned) return false;
    if (!q) return true;
    const hay = [r.display, r.repository ?? "", r.digest ?? "", ...r.uses.flatMap((u) => [u.name, u.namespace, u.cluster, u.chart])].join("\n").toLowerCase();
    return hay.includes(q);
  });
}

/** Rows the way the page lists them: exploited, then critical with a fix, then by C/H/M/L, then name. */
export function sortInventory<T extends InventoryRow>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (a, b) =>
      b.counts.kev - a.counts.kev ||
      b.criticalWithFix - a.criticalWithFix ||
      b.counts.critical - a.counts.critical ||
      b.counts.high - a.counts.high ||
      b.counts.medium - a.counts.medium ||
      b.counts.low - a.counts.low ||
      a.display.localeCompare(b.display) ||
      (a.digest ?? "").localeCompare(b.digest ?? ""),
  );
}

/** `sha256:247e908700012f7e…` → `247e90870001` (12 hex, the way registries abbreviate). */
export const shortDigest = (digest: string | null): string | null => (digest ? digest.replace(/^sha256:/, "").slice(0, 12) : null);
