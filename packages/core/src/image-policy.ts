/**
 * Image watches: which image tag a watch should follow, whether it moved
 * since the last check, and the values.yaml edit that pins it. Pure and
 * deterministic; every decision comes with the reason it was made.
 *
 *   semver  the highest tag satisfying a range (`>=1.0.0 <2`, `^1.4`);
 *           prereleases only when the range names one (see ./range)
 *   track   one fixed tag (`main`, `latest`); a new digest behind it is the change
 */
import { isMap, isScalar, parseDocument, YAMLMap } from "yaml";

import { parseRange, satisfies } from "./range";
import { compareSemVer, parseSemVer } from "./semver";

export type ImagePolicy = { kind: "semver"; range: string } | { kind: "track"; tag: string };

export const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** Null when the policy is usable, else what's wrong with it. */
export function policyProblem(policy: ImagePolicy): string | null {
  if (policy.kind === "semver") return parseRange(policy.range) ? null : `Not a SemVer range: ${policy.range}`;
  return TAG.test(policy.tag) ? null : `Not an image tag: ${policy.tag}`;
}

export type TagPick = { tag: string | null; reason: string };

/**
 * The tag a policy points at among a repository's tags. For semver, ties in
 * precedence (`1.2.3` and `v1.2.3`) go to the tag without a `v`, then by name.
 */
export function pickTag(tags: string[], policy: ImagePolicy): TagPick {
  if (policy.kind === "track") {
    return tags.includes(policy.tag) ? { tag: policy.tag, reason: `tracking ${policy.tag}` } : { tag: null, reason: `tag ${policy.tag} doesn't exist` };
  }
  const range = parseRange(policy.range);
  if (!range) return { tag: null, reason: `Not a SemVer range: ${policy.range}` };
  let best: { tag: string; v: NonNullable<ReturnType<typeof parseSemVer>> } | null = null;
  let semverTags = 0;
  for (const tag of tags) {
    const v = parseSemVer(tag);
    if (!v) continue;
    semverTags++;
    if (!satisfies(tag, range)) continue;
    if (!best) {
      best = { tag, v };
      continue;
    }
    const c = compareSemVer(v, best.v);
    const prefer = c > 0 || (c === 0 && (tag.startsWith("v") === best.tag.startsWith("v") ? tag < best.tag : !tag.startsWith("v")));
    if (prefer) best = { tag, v };
  }
  if (!best) return { tag: null, reason: `no tag satisfies ${policy.range} (${semverTags} of ${tags.length} tags are SemVer)` };
  return { tag: best.tag, reason: `${best.tag} is the highest of ${semverTags} SemVer tags satisfying ${policy.range}` };
}

export type Seen = { tag: string | null; digest: string | null };
export type ChangeDecision = { changed: boolean; reason: string };

const short = (digest: string) => digest.replace(/^sha256:/, "").slice(0, 12);

/**
 * Is the candidate new compared with what the watch last built? A new tag or
 * a new digest behind the same tag is new. Under a semver policy, a candidate
 * older than the last tag (the newer one was deleted) is not.
 */
export function decideChange(policy: ImagePolicy, last: Seen, candidate: { tag: string; digest: string }): ChangeDecision {
  if (!last.tag || !last.digest) return { changed: true, reason: `first build: ${candidate.tag}@${short(candidate.digest)}` };
  if (last.tag === candidate.tag && last.digest === candidate.digest) return { changed: false, reason: `up to date: ${candidate.tag}@${short(candidate.digest)}` };
  if (last.tag !== candidate.tag) {
    if (policy.kind === "semver") {
      const a = parseSemVer(candidate.tag);
      const b = parseSemVer(last.tag);
      if (a && b && compareSemVer(a, b) < 0) return { changed: false, reason: `${candidate.tag} is older than the last built ${last.tag}; keeping ${last.tag}` };
    }
    if (last.digest === candidate.digest) return { changed: false, reason: `${candidate.tag} is the same image (${short(candidate.digest)}) as ${last.tag}` };
    return { changed: true, reason: `new tag: ${last.tag} → ${candidate.tag}` };
  }
  return { changed: true, reason: `${candidate.tag} moved: ${short(last.digest)} → ${short(candidate.digest)}` };
}

// ---------------------------------------------------------------------------
// The values edit

export type ValuesWrite = { tagPath: string; digestPath: string | null; mode: "inline" | "split" };
export type ValuesEdit = { path: string[]; value: string };

/** A dotted values path (`image.tag`, `api.image.digest`) as segments; null when invalid. */
export function parseValuesPath(path: string): string[] | null {
  if (!path || path.length > 200) return null;
  const parts = path.split(".");
  return parts.every((p) => SEGMENT.test(p)) ? parts : null;
}

/** Null when the write config is usable, else what's wrong with it. */
export function valuesWriteProblem(w: ValuesWrite): string | null {
  if (!parseValuesPath(w.tagPath)) return `Not a values path: ${w.tagPath} (dotted keys, like image.tag)`;
  if (w.digestPath !== null && !parseValuesPath(w.digestPath)) return `Not a values path: ${w.digestPath}`;
  if (w.mode === "split" && !w.digestPath) return "Split mode needs a digest path (like image.digest)";
  if (w.digestPath && w.digestPath === w.tagPath) return "The tag and digest paths must differ";
  return null;
}

/** inline: tagPath = "<tag>@<digest>". split: tagPath = tag, digestPath = digest. */
export function valuesEdits(w: ValuesWrite, tag: string, digest: string): ValuesEdit[] {
  const tagPath = parseValuesPath(w.tagPath);
  if (!tagPath) throw new Error(`Not a values path: ${w.tagPath}`);
  if (w.mode === "inline") return [{ path: tagPath, value: `${tag}@${digest}` }];
  const digestPath = w.digestPath ? parseValuesPath(w.digestPath) : null;
  if (!digestPath) throw new Error("Split mode needs a digest path");
  return [
    { path: tagPath, value: tag },
    { path: digestPath, value: digest },
  ];
}

export type AppliedEdit = { path: string; before: string | null; after: string };

/**
 * Apply edits to a YAML document, keeping its comments, key order and quoting:
 * an existing scalar is changed in place; missing keys are added (with any
 * missing parent maps). Refuses to replace a map or list with a string.
 */
export function applyYamlEdits(source: string, edits: ValuesEdit[]): { yaml: string; applied: AppliedEdit[] } {
  const doc = parseDocument(source);
  if (doc.errors.length) throw new Error(`Not valid YAML: ${doc.errors[0]!.message.split("\n")[0]}`);
  if (doc.contents !== null && !isMap(doc.contents)) throw new Error("The document isn't a map of keys");
  const applied: AppliedEdit[] = [];
  for (const e of edits) {
    const name = e.path.join(".");
    const node = doc.getIn(e.path, true);
    if (isScalar(node)) {
      const before = node.value === null || node.value === undefined ? null : String(node.value);
      if (before !== e.value) node.value = e.value;
      applied.push({ path: name, before, after: e.value });
      continue;
    }
    if (node !== undefined && node !== null) throw new Error(`${name} is a map or list, not a value`);
    for (let i = 1; i < e.path.length; i++) {
      const parent = doc.getIn(e.path.slice(0, i), true);
      // `image:` with nothing under it is an empty map waiting to be filled.
      if (isScalar(parent) && (parent.value === null || parent.value === undefined)) {
        doc.setIn(e.path.slice(0, i), new YAMLMap());
        continue;
      }
      if (parent !== undefined && parent !== null && !isMap(parent)) throw new Error(`${e.path.slice(0, i).join(".")} is not a map, so ${name} can't be set`);
    }
    doc.setIn(e.path, e.value);
    applied.push({ path: name, before: null, after: e.value });
  }
  // lineWidth 0: never fold long values (a tag@sha256 digest stays on one line).
  return { yaml: doc.toString({ lineWidth: 0 }), applied };
}
