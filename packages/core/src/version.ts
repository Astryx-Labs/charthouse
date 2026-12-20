/**
 * Charthouse's own version and agent/hub version skew.
 *
 * Release images carry the release tag (v0.4.1 → "0.4.1"), injected at build
 * time (`bun build --define process.env.CHARTHOUSE_VERSION=...` from the
 * VERSION build arg in each Dockerfile, set by .github/workflows/release.yml).
 * Local runs fall back to "<package version>-dev", which compares as unknown,
 * so dev setups never raise skew warnings.
 *
 * Skew rule (agent vs hub):
 *   current    same version
 *   behind     older, but within one minor (fine: agents upgrade on their own schedule)
 *   outdated   more than one minor behind, or an older major: flagged (UI + an Issue)
 *   ahead      newer than the hub: flagged (the hub may not understand its reports)
 *   unknown    either side is a dev build or not a version at all: never flagged
 */
import { compareSemVer, formatSemVer, parseSemVer, type SemVer } from "./semver";

/** A version string from a build (`v0.4.1`, `0.4.1`) normalized; null when it isn't one. */
export function normalizeVersion(input: string | null | undefined): string | null {
  if (!input) return null;
  const v = parseSemVer(input);
  return v ? formatSemVer(v) : null;
}

/** The version a build reports: the injected one, else `<package version>-dev`. */
export function buildVersion(injected: string | null | undefined, packageVersion: string): string {
  return normalizeVersion(injected) ?? `${normalizeVersion(packageVersion) ?? "0.0.0"}-dev`;
}

const isDev = (v: SemVer) => v.prerelease[0] === "dev" || (v.major === 0 && v.minor === 0 && v.patch === 0);

export type SkewStatus = "current" | "behind" | "outdated" | "ahead" | "unknown";
export type VersionSkew = { status: SkewStatus; flagged: boolean; message: string };

export function versionSkew(agent: string | null | undefined, hub: string | null | undefined): VersionSkew {
  const a = agent ? parseSemVer(agent) : null;
  const h = hub ? parseSemVer(hub) : null;
  if (!a || !h || isDev(a) || isDev(h)) return { status: "unknown", flagged: false, message: !agent ? "No agent report yet." : "Version not compared (development build or not a release version)." };
  const cmp = compareSemVer(a, h);
  const av = formatSemVer(a);
  const hv = formatSemVer(h);
  if (cmp === 0) return { status: "current", flagged: false, message: `Same version as the hub (${hv}).` };
  if (cmp > 0) return { status: "ahead", flagged: true, message: `Agent ${av} is newer than the hub (${hv}): upgrade Charthouse, or pin the agent image to ${hv}.` };
  const minorsBehind = a.major < h.major ? Infinity : h.minor - a.minor;
  if (minorsBehind > 1) return { status: "outdated", flagged: true, message: `Agent ${av} is more than one minor version behind the hub (${hv}): bump the agent image to ${hv}.` };
  return { status: "behind", flagged: false, message: `Agent ${av} is behind the hub (${hv}), within one minor version.` };
}
