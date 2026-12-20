/**
 * The app/image version a release actually runs, next to its chart version. Values can set image tags
 * (Flux image automation rewriting a HelmRelease's values, a FIPS rebuild instead of the vendor's image),
 * so "chart 0.99.58" can run images v0.99.61. This derives what to show from the images the agent reports
 * (observed_release_images) and the chart version's default images (chart_version_images), and says
 * whether the running images are the chart's defaults. Pure: no DB, no network.
 */

/** One image a release runs, as stored from the agent's report (runningImageSource). */
export type RunningImageInput = { registry: string | null; repository: string | null; tag: string | null; digest: string | null; init: boolean; image: string };
/** One default image of a chart version (chart_version_images). */
export type DefaultImageInput = { registry: string; repository: string; tag: string | null };
/** A chart version's defaults: its images when known (scanned), and its appVersion (Chart.yaml). */
export type ChartDefaults = { images: readonly DefaultImageInput[]; appVersion: string | null } | null;

export type RunningImageVersion = {
  /** `v0.99.61`: the tag the primary images share (or the version their tags share); null when mixed or digest-only. */
  version: string | null;
  /** The primary images' tags disagree on a version. */
  mixed: boolean;
  /** The primary images, `registry/repository:tag` (or `@sha256:…` when pinned by digest only), for a tooltip. */
  images: string[];
  /** Every primary image is pinned by digest without a tag: there's no version to read. */
  digestOnly: boolean;
  /** The running images aren't the chart version's defaults (values set them); null when the defaults aren't known. */
  differsFromChartDefaults: boolean | null;
  /** The running images are already the newest catalog version's defaults; null when those aren't known (or no newer version given). */
  matchesLatestDefaults: boolean | null;
};

const VERSION_CORE = /^(v?\d+(?:\.\d+){1,3})(?:[-+_.][0-9A-Za-z][0-9A-Za-z._+-]*)?$/;
const repoKey = (r: { registry: string | null; repository: string | null }) => (r.registry && r.repository ? `${r.registry}/${r.repository}` : null);
const stripV = (v: string) => v.replace(/^v/i, "");

/** `v0.99.61-api` → `v0.99.61`; `1.2.3` → `1.2.3`; `latest` → null. */
export function tagVersionCore(tag: string): string | null {
  return VERSION_CORE.exec(tag)?.[1] ?? null;
}

function display(i: RunningImageInput): string {
  const repo = repoKey(i);
  if (!repo) return i.image;
  return `${repo}${i.tag ? `:${i.tag}` : i.digest ? `@${i.digest.slice(0, 19)}` : ""}`;
}

/**
 * The release's primary images: its non-init images (all of them when only init containers report), narrowed
 * to those whose repository is one of the chart's default image repositories when any match.
 */
export function primaryImages(running: readonly RunningImageInput[], defaultRepos: ReadonlySet<string>): { images: RunningImageInput[]; matchedDefaults: boolean } {
  const main = running.filter((i) => !i.init);
  const pool = main.length ? main : [...running];
  const matched = pool.filter((i) => {
    const k = repoKey(i);
    return !!k && defaultRepos.has(k);
  });
  return matched.length ? { images: matched, matchedDefaults: true } : { images: pool, matchedDefaults: false };
}

/** One version for a set of tags: the tag when they're all the same, the shared version (`v0.99.61` for `v0.99.61` and `v0.99.61-api`), else mixed. */
export function versionOfTags(tags: readonly string[]): { version: string | null; mixed: boolean } {
  const distinct = [...new Set(tags)];
  if (!distinct.length) return { version: null, mixed: false };
  if (distinct.length === 1) return { version: distinct[0]!, mixed: false };
  const cores = distinct.map(tagVersionCore);
  if (cores.every((c) => c !== null) && new Set(cores.map((c) => stripV(c!))).size === 1) return { version: cores[0]!, mixed: false };
  return { version: null, mixed: true };
}

/**
 * Whether the primary images are these defaults: by image (every tagged primary image's repository and tag
 * is a default image) when the defaults' images are known, else by the shared version against appVersion.
 * null when neither is known, or nothing has a tag to compare.
 */
export function matchesDefaults(primary: readonly RunningImageInput[], version: string | null, defaults: ChartDefaults): boolean | null {
  if (!defaults) return null;
  const tagged = primary.filter((i) => i.tag && repoKey(i));
  if (defaults.images.length) {
    if (!tagged.length) return null;
    const known = new Set(defaults.images.map((d) => `${d.registry}/${d.repository}:${d.tag ?? ""}`));
    return tagged.every((i) => known.has(`${repoKey(i)}:${i.tag}`));
  }
  if (!defaults.appVersion || !version) return null;
  const app = tagVersionCore(defaults.appVersion) ?? defaults.appVersion;
  return stripV(app) === stripV(tagVersionCore(version) ?? version);
}

/**
 * What a release runs, image-wise. `current`: the defaults of the chart version it runs; `latest`: the
 * newest catalog version's defaults, when that's newer (else null). null when no images were reported.
 */
export function runningImageVersion(running: readonly RunningImageInput[], current: ChartDefaults, latest: ChartDefaults = null): RunningImageVersion | null {
  if (!running.length) return null;
  const repos = new Set<string>();
  for (const d of [...(current?.images ?? []), ...(latest?.images ?? [])]) repos.add(`${d.registry}/${d.repository}`);
  const { images, matchedDefaults } = primaryImages(running, repos);
  const tags = images.map((i) => i.tag).filter((t): t is string => !!t);
  const { version, mixed } = versionOfTags(tags);
  const digestOnly = tags.length === 0 && images.every((i) => !!i.digest);
  // Images from repositories the chart doesn't ship (a rebuild set by values) aren't its defaults.
  const replaced = !matchedDefaults && !!current?.images.length;
  const current_ = replaced ? false : matchesDefaults(images, version, current);
  const latest_ = latest ? (!matchedDefaults && latest.images.length ? false : matchesDefaults(images, version, latest)) : null;
  return {
    version,
    mixed,
    images: [...new Set(images.map(display))].sort(),
    digestOnly,
    differsFromChartDefaults: current_ === null ? null : !current_,
    matchesLatestDefaults: latest_,
  };
}
