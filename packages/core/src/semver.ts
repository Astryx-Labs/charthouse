/**
 * The slice of SemVer 2.0.0 that Helm chart versions need: parse, compare,
 * bump. Helm requires every chart `version` to be valid SemVer 2.
 */

export type SemVer = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
};

const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export function parseSemVer(input: string): SemVer | null {
  const m = SEMVER.exec(input.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
    build: m[5] ? m[5].split(".") : [],
  };
}

export function isSemVer(input: string): boolean {
  return parseSemVer(input) !== null;
}

export function formatSemVer(v: SemVer): string {
  let out = `${v.major}.${v.minor}.${v.patch}`;
  if (v.prerelease.length) out += `-${v.prerelease.join(".")}`;
  if (v.build.length) out += `+${v.build.join(".")}`;
  return out;
}

function compareIdent(a: string, b: string): number {
  const an = /^\d+$/.test(a);
  const bn = /^\d+$/.test(b);
  if (an && bn) return Number(a) - Number(b);
  if (an) return -1;
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Negative when a < b, 0 when equal in precedence (build metadata ignored), positive when a > b. */
export function compareSemVer(a: SemVer, b: SemVer): number {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
  if (core) return core;
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const c = compareIdent(x, y);
    if (c) return c;
  }
  return 0;
}

export type Bump = "major" | "minor" | "patch";

/** The next release version. A prerelease bumps to its own release (1.2.0-rc.1 + minor → 1.2.0). */
export function bumpSemVer(input: string, kind: Bump): string {
  const v = parseSemVer(input);
  if (!v) throw new Error(`Not a SemVer version: ${input}`);
  const pre = v.prerelease.length > 0;
  const next: SemVer = { ...v, prerelease: [], build: [] };
  if (kind === "major") {
    if (!(pre && v.minor === 0 && v.patch === 0)) next.major++;
    next.minor = 0;
    next.patch = 0;
  } else if (kind === "minor") {
    if (!(pre && v.patch === 0)) next.minor++;
    next.patch = 0;
  } else if (!pre) {
    next.patch++;
  }
  return formatSemVer(next);
}

/** Sort version strings newest first; anything that isn't SemVer sinks to the end. */
export function sortVersionsDesc(versions: string[]): string[] {
  return [...versions].sort((a, b) => {
    const x = parseSemVer(a);
    const y = parseSemVer(b);
    if (x && y) return compareSemVer(y, x);
    if (x) return -1;
    if (y) return 1;
    return 0;
  });
}

/**
 * A deployed chart version and the artifact Flux records with it. Flux reports
 * `<version>+<first 12+ hex of the artifact digest or Git revision>` (e.g.
 * `7.21.1+25ff5a9a1907` for an OCI chart, `1.0.0+68bd7d796f3a` for a Git
 * one). The suffix identifies exactly which artifact runs (provenance; FIPS
 * and federal environments require it), so it is kept, but apart from the
 * version: comparisons use the version. Other build metadata
 * (`1.0.0+build.5`) is part of the version and stays there.
 */
export function splitFluxArtifact(reported: string): { version: string; artifact: string | null } {
  const m = /^(.*)\+([0-9a-f]{12,64})$/.exec(reported);
  return m ? { version: m[1]!, artifact: m[2]! } : { version: reported, artifact: null };
}
