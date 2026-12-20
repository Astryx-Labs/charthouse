/**
 * Git chart sources: a chart directory at a ref of a Git repository, fetched
 * as the forge's archive (packages/domain/src/git-source.ts). The rules here
 * are pure: what a repo URL, a ref and a chart path may look like, the
 * source's name, and which declared dependencies a chart directory doesn't
 * vendor.
 *
 * Only https URLs (no SSH, no credentials in the URL), refs that git itself
 * would accept as a branch, tag or commit name, and chart paths relative to
 * the repo root that can't climb out of it.
 */
import type { ChartDependency } from "./chart";

export type GitRepoUrl = { host: string; segments: string[]; url: string };

/** https://host[:port]/owner/…/repo(.git) → host, path segments and the canonical URL (no .git, no trailing slash). */
export function parseGitRepoUrl(raw: string): GitRepoUrl | null {
  const text = raw.trim();
  const m = /^https:\/\/([a-z0-9.-]+(?::\d{1,5})?)\/((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(text);
  if (!m) return null;
  const segments = m[2]!.split("/");
  if (segments.some((s) => s === "." || s === ".." || s.startsWith("."))) return null;
  return { host: m[1]!, segments, url: `https://${m[1]}/${segments.join("/")}` };
}

/** A 40- (SHA-1) or 64-hex (SHA-256) commit id. */
export const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A branch, tag or commit name, by git's own rules for ref names
 * (git-check-ref-format) plus a length cap: no control characters, spaces,
 * `~ ^ : ? * [ \`, no `..`, `@{`, `//`, no leading `-` or `/`, no trailing
 * `/`, `.` or `.lock`, no component starting with `.`.
 */
export function isValidGitRef(ref: string): boolean {
  if (!ref || ref.length > 255) return false;
  if (COMMIT_SHA.test(ref)) return true;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  if (ref.includes("..") || ref.includes("@{") || ref.includes("//") || ref === "@") return false;
  if (ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".") || ref.endsWith(".lock")) return false;
  return ref.split("/").every((c) => c.length > 0 && !c.startsWith("."));
}

/**
 * The chart directory relative to the repo root, normalized (no leading or
 * trailing slash, no `./`); "" for a chart at the root. Null when it is
 * absolute after trimming, climbs (`..`), or has empty or hidden components
 * other than a leading `./`.
 */
export function normalizeChartPath(raw: string): string | null {
  let p = raw.trim().replace(/\\/g, "/");
  if (p.length > 512) return null;
  while (p.startsWith("./")) p = p.slice(2);
  p = p.replace(/^\/+/, "").replace(/\/+$/, "");
  if (p === "" || p === ".") return "";
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === ".." || s.startsWith("."))) return null;
  if (/[\x00-\x1f\x7f]/.test(p)) return null;
  return parts.join("/");
}

/** The source's name: host/owner/repo[/path]@ref (unique per organization). */
export function gitSourceName(repo: Pick<GitRepoUrl, "host" | "segments">, path: string, ref: string): string {
  return `${repo.host}/${repo.segments.join("/")}${path ? `/${path}` : ""}@${ref}`;
}

/** A commit as people read it: the first 12 characters. */
export const shortSha = (sha: string) => sha.slice(0, 12);

/**
 * Dependencies Chart.yaml declares that charts/ doesn't carry (by alias or
 * name). Helm needs them vendored to render; Charthouse doesn't fetch them
 * (`helm dependency build` and commit charts/, as for an uploaded archive).
 */
export function unvendoredDependencies(dependencies: ChartDependency[] | undefined, vendored: { name: string }[]): string[] {
  if (!dependencies?.length) return [];
  const have = new Set(vendored.map((s) => s.name));
  return dependencies.filter((d) => !have.has(d.name) && !(d.alias && have.has(d.alias))).map((d) => d.alias ?? d.name);
}
