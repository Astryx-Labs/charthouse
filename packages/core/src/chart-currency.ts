/**
 * Whether a release that runs an older chart version is really behind. Many app charts only bump image tags
 * and appVersion between versions, and Flux image automation (or any values override) already moves the
 * running images to the newest tag. Such a release is "app current via image automation": the newer chart
 * would change nothing but the tags it already runs, so it isn't counted as behind anywhere.
 *
 * Effectively current needs both: the running images are already the newest catalog version's default images
 * (core/running-version matchesLatestDefaults), and the chart's files between the two versions differ only in
 * image tags, digests, appVersion and the chart version. When the files aren't available, images alone
 * decide and the result says so (`basis: "images"`). Images current but templates or other defaults changed:
 * still behind, with that reason. Pure: no DB, no network.
 */
import { tagVersionCore, type RunningImageVersion } from "./running-version";

export type CurrencyState = "latest" | "behind" | "app-current" | "templates-behind";

export type ChartCurrency = {
  state: CurrencyState;
  /** app-current / templates-behind: the version the running images share (`v0.99.62`). */
  images: string | null;
  /** app-current: compared the chart's files ("files") or, without them, the images only ("images"). */
  basis: "files" | "images" | null;
  /** templates-behind: files that differ beyond image tags (at most a few, for the tooltip). */
  changedFiles: string[];
};

/** Most changed files listed in a templates-behind result. */
const MAX_CHANGED = 8;

/** Counted as behind the catalog: plainly behind, or images current but templates/defaults still behind. */
export const isBehind = (c: Pick<ChartCurrency, "state">): boolean => c.state === "behind" || c.state === "templates-behind";

export const APP_CURRENT_TOOLTIP = "Newer chart versions only change image tags, which Flux image automation already applies.";
export const APP_CURRENT_IMAGES_ONLY = "The chart files of these versions aren't stored, so this compares the running images only.";

/** One chart file (chart_files: path relative to the chart root, text content). */
export type ChartFile = { path: string; content: string };

/**
 * The strings an image-only chart bump changes: image tags, appVersion and chart version of both versions,
 * each with and without a leading `v`. A tag with a version core counts by its core (`v0.99.62` for
 * `v0.99.62-api`), so its suffix stays and must match on both sides; a tag without one counts whole.
 */
export function versionTokens(values: readonly (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const raw of values) {
    if (!raw) continue;
    const v = raw.trim();
    if (!v) continue;
    const core = tagVersionCore(v);
    const bare = core?.replace(/^v/i, "");
    for (const t of core ? [core, bare!, `v${bare}`] : [v]) if (t.length >= 2 && /\d/.test(t)) out.add(t);
  }
  return [...out].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/** Documentation doesn't change what runs: a README or changelog edit alone isn't a chart change. */
const DOCS = /(^|\/)(README|CHANGELOG)[^/]*$/i;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const DIGEST = /sha256:[0-9a-f]{64}/g;

/** A file's text with image tags, versions and digests replaced by placeholders, so two image-only bumps compare equal. */
export function normaliseChartFile(content: string, tokens: readonly string[]): string {
  let s = content.replace(/\r\n/g, "\n").replace(DIGEST, "\u0000D");
  if (tokens.length) {
    const re = new RegExp(`(?<![0-9A-Za-z])(?:${tokens.map(escape).join("|")})(?![0-9])`, "g");
    s = s.replace(re, "\u0000V");
  }
  return s;
}

/**
 * The files whose content differs between two chart versions once image tags, appVersion, the chart version
 * and digests are normalised out (added and removed files count; README/CHANGELOG don't). Empty: an image-only bump.
 */
export function chartChangesBeyondImages(from: readonly ChartFile[], to: readonly ChartFile[], tokens: readonly string[]): string[] {
  const a = new Map(from.filter((f) => !DOCS.test(f.path)).map((f) => [f.path, normaliseChartFile(f.content, tokens)]));
  const b = new Map(to.filter((f) => !DOCS.test(f.path)).map((f) => [f.path, normaliseChartFile(f.content, tokens)]));
  const changed: string[] = [];
  for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) if (a.get(path) !== b.get(path)) changed.push(path);
  return changed;
}

/**
 * A release's currency. `behind`: its chart version is older than the newest in the catalog (SemVer);
 * `images`: what it runs (core/running-version, with matchesLatestDefaults against the newest version);
 * `files`: both versions' chart files and the tokens to normalise, or null when they aren't stored.
 */
export function chartCurrency(input: { behind: boolean; images: Pick<RunningImageVersion, "version" | "matchesLatestDefaults"> | null; files: { from: readonly ChartFile[]; to: readonly ChartFile[]; tokens: readonly string[] } | null }): ChartCurrency {
  const none = { images: null, basis: null, changedFiles: [] };
  if (!input.behind) return { state: "latest", ...none };
  if (input.images?.matchesLatestDefaults !== true) return { state: "behind", ...none };
  const images = input.images.version;
  if (!input.files || !input.files.from.length || !input.files.to.length) return { state: "app-current", images, basis: "images", changedFiles: [] };
  const changed = chartChangesBeyondImages(input.files.from, input.files.to, input.files.tokens);
  return changed.length ? { state: "templates-behind", images, basis: "files", changedFiles: changed.slice(0, MAX_CHANGED) } : { state: "app-current", images, basis: "files", changedFiles: [] };
}

/** "app current via image automation (images v0.99.62) · chart 0.99.58" */
export function appCurrentLabel(c: Pick<ChartCurrency, "images">, chartVersion: string): string {
  return `app current via image automation${c.images ? ` (images ${c.images})` : ""} · chart ${chartVersion}`;
}

/** "images current · chart templates behind (0.99.58 → 0.99.62)" */
export function templatesBehindLabel(from: string, to: string): string {
  return `images current · chart templates behind (${from} → ${to})`;
}
