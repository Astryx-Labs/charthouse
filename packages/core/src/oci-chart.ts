/**
 * Helm charts in OCI registries: reading a chart reference and turning a
 * repository's tags into chart versions. Pure; the registry calls live in
 * @charthouse/domain (oci-import.ts).
 *
 *   oci://ghcr.io/acme/charts/podinfo        host ghcr.io, repository acme/charts/podinfo, chart podinfo
 *   ghcr.io/acme/charts/podinfo:6.7.0        the scheme is optional; a tag names the version
 */
import { compareSemVer, parseSemVer } from "./semver";

export type OciChartRef = {
  /** Registry host, with a port when one was given (localhost:5001). Lowercase. */
  host: string;
  /** The repository on the host: acme/charts/podinfo. */
  repository: string;
  /** The chart name: the repository's last segment (Helm pushes a chart under its name). */
  chart: string;
  /** Where the chart's siblings live: oci://ghcr.io/acme/charts (the chart source). */
  sourceUrl: string;
  /** The canonical reference without a tag: oci://ghcr.io/acme/charts/podinfo. */
  ref: string;
  /** A tag given in the reference (`:6.7.0`), as written; null when none. */
  tag: string | null;
};

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[::1\])(?::\d{1,5})?$/;
const SEGMENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** Parse a chart reference, or return why it isn't one. */
export function parseOciChartRef(input: string): { ok: true; value: OciChartRef } | { ok: false; message: string } {
  let s = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^oci:\/\//i.test(s)) return { ok: false, message: "Use an oci:// reference (or host/path without a scheme)" };
  s = s.replace(/^oci:\/\//i, "");
  if (s.includes("@")) return { ok: false, message: "Digest references aren't supported: give a version tag" };
  const slash = s.indexOf("/");
  if (slash < 1) return { ok: false, message: "A reference is host/path/chart, e.g. oci://ghcr.io/acme/charts/podinfo" };
  const host = s.slice(0, slash).toLowerCase();
  let path = s.slice(slash + 1).replace(/\/+$/, "");
  let tag: string | null = null;
  const lastSlash = path.lastIndexOf("/");
  const colon = path.indexOf(":", lastSlash + 1);
  if (colon >= 0) {
    tag = path.slice(colon + 1);
    path = path.slice(0, colon);
    if (!TAG.test(tag)) return { ok: false, message: `Not a valid tag: ${tag}` };
  }
  if (!HOST.test(host) || (!host.includes(".") && !host.includes(":") && host !== "localhost")) return { ok: false, message: `Not a registry host: ${host}` };
  const segments = path.split("/");
  if (!path || segments.some((p) => !SEGMENT.test(p))) return { ok: false, message: "Repository path: lowercase segments (a-z, 0-9, . _ -) separated by /" };
  if (path.length > 255) return { ok: false, message: "Repository path is too long" };
  const chart = segments.at(-1)!;
  const parent = segments.slice(0, -1).join("/");
  return { ok: true, value: { host, repository: path, chart, sourceUrl: `oci://${host}${parent ? `/${parent}` : ""}`, ref: `oci://${host}/${path}`, tag } };
}

/** Helm writes `+` (SemVer build metadata) as `_` in OCI tags; this undoes it. */
export const tagToVersion = (tag: string) => tag.replaceAll("_", "+");
/** The OCI tag Helm pushes a chart version under. */
export const versionToTag = (version: string) => version.replaceAll("+", "_");

export type OciChartVersion = { version: string; tag: string; prerelease: boolean };

/** Chart versions among a repository's tags: SemVer ones only (after the `_` → `+` mapping), newest first. */
export function chartVersionsFromTags(tags: string[]): OciChartVersion[] {
  const seen = new Set<string>();
  const out: (OciChartVersion & { semver: NonNullable<ReturnType<typeof parseSemVer>> })[] = [];
  for (const tag of tags) {
    const version = tagToVersion(tag);
    const semver = parseSemVer(version);
    if (!semver || seen.has(version)) continue;
    seen.add(version);
    out.push({ version, tag, prerelease: semver.prerelease.length > 0, semver });
  }
  // Equal precedence differs only in build metadata: the plain version first, then reverse lexical.
  out.sort((a, b) => compareSemVer(b.semver, a.semver) || a.semver.build.length - b.semver.build.length || (a.version < b.version ? 1 : a.version > b.version ? -1 : 0));
  return out.map(({ version, tag, prerelease }) => ({ version, tag, prerelease }));
}

/** The newest stable (non-prerelease) version; the newest of any kind when there's no stable one. */
export function newestChartVersion(versions: OciChartVersion[]): OciChartVersion | null {
  return versions.find((v) => !v.prerelease) ?? versions[0] ?? null;
}
