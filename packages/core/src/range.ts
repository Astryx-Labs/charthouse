/**
 * SemVer ranges, the npm/Helm dialect people already write in version
 * policies: `1.2.3`, `>=1.2.0 <2.0.0`, `^1.4`, `~1.4.2`, `1.x`, `1.2.*`,
 * `1.0.0 - 1.4.0`, and alternatives joined with `||`. Built over ./semver.
 *
 * Prereleases follow npm: `2.0.0-rc.1` only matches a range that names a
 * prerelease of 2.0.0 itself (`>=2.0.0-rc.0`), so `^1.0.0 || ^2.0.0` never
 * lets a release candidate in by accident.
 */
import { compareSemVer, parseSemVer, type SemVer } from "./semver";

type Op = "<" | "<=" | ">" | ">=" | "=";
type Comparator = { op: Op; v: SemVer };
/** Comparators ANDed together; a range is a list of these ORed. */
type ComparatorSet = Comparator[];

export type Range = { raw: string; sets: ComparatorSet[] };

const sv = (major: number, minor: number, patch: number, prerelease: string[] = []): SemVer => ({ major, minor, patch, prerelease, build: [] });

const WILD = (s: string | undefined) => s === undefined || s === "" || s === "x" || s === "X" || s === "*";

/** A possibly partial version: `1`, `1.2`, `1.2.x`, `1.2.3-rc.1`. Missing or wildcard parts are null. */
type Partial = { major: number | null; minor: number | null; patch: number | null; prerelease: string[] };

const PARTIAL = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parsePartial(s: string): Partial | null {
  const m = PARTIAL.exec(s);
  if (!m) return null;
  const num = (x: string | undefined) => (WILD(x) ? null : Number(x));
  const p: Partial = { major: num(m[1]), minor: num(m[2]), patch: num(m[3]), prerelease: m[4] ? m[4].split(".") : [] };
  // `1.x.3` is nonsense; so is a prerelease on a partial version.
  if (p.major === null && (p.minor !== null || p.patch !== null)) return null;
  if (p.minor === null && p.patch !== null) return null;
  if (p.prerelease.length && p.patch === null) return null;
  return p;
}

/** Lower and upper bound of what a partial version covers: `1.2` is >=1.2.0 <1.3.0-0. */
function xRange(p: Partial): ComparatorSet {
  if (p.major === null) return [];
  if (p.minor === null) return [{ op: ">=", v: sv(p.major, 0, 0) }, { op: "<", v: sv(p.major + 1, 0, 0, ["0"]) }];
  if (p.patch === null) return [{ op: ">=", v: sv(p.major, p.minor, 0) }, { op: "<", v: sv(p.major, p.minor + 1, 0, ["0"]) }];
  return [{ op: "=", v: sv(p.major, p.minor, p.patch, p.prerelease) }];
}

function caret(p: Partial): ComparatorSet {
  if (p.major === null) return [];
  const lo = sv(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease);
  let hi: SemVer;
  if (p.major > 0 || p.minor === null) hi = sv(p.major + 1, 0, 0, ["0"]);
  else if (p.minor > 0 || p.patch === null) hi = sv(0, p.minor + 1, 0, ["0"]);
  else hi = sv(0, 0, p.patch + 1, ["0"]);
  return [{ op: ">=", v: lo }, { op: "<", v: hi }];
}

function tilde(p: Partial): ComparatorSet {
  if (p.major === null) return [];
  const lo = sv(p.major, p.minor ?? 0, p.patch ?? 0, p.prerelease);
  const hi = p.minor === null ? sv(p.major + 1, 0, 0, ["0"]) : sv(p.major, p.minor + 1, 0, ["0"]);
  return [{ op: ">=", v: lo }, { op: "<", v: hi }];
}

function primitive(op: Op, p: Partial): ComparatorSet | null {
  if (op === "=") return xRange(p);
  if (p.major === null) return op === "<" || op === ">" ? null : [];
  const full = p.minor !== null && p.patch !== null;
  if (full) return [{ op, v: sv(p.major, p.minor!, p.patch!, p.prerelease) }];
  // Partial bounds widen to whole lines: >1.2 is >=1.3.0, <=1.2 is <1.3.0-0.
  const [lo, hi] = xRange(p) as [Comparator, Comparator];
  if (op === ">=") return [lo];
  if (op === "<") return [{ op: "<", v: lo.v.prerelease.length ? lo.v : sv(lo.v.major, lo.v.minor, lo.v.patch, ["0"]) }];
  if (op === ">") return [{ op: ">=", v: sv(hi.v.major, hi.v.minor, hi.v.patch) }];
  return [hi];
}

function parseSet(input: string): ComparatorSet | null {
  const s = input.trim();
  if (s === "" || s === "*" || s === "x" || s === "X") return [];
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(s);
  if (hyphen) {
    const a = parsePartial(hyphen[1]!);
    const b = parsePartial(hyphen[2]!);
    if (!a || !b) return null;
    const lo = primitive(">=", a);
    const hi = b.patch !== null ? [{ op: "<=" as const, v: sv(b.major!, b.minor!, b.patch, b.prerelease) }] : primitive("<=", b);
    return lo && hi ? [...lo, ...hi] : null;
  }
  // Allow "> = 1.2" style gaps: glue an operator to the version after it.
  const tokens = s.replace(/(<=|>=|<|>|=|\^|~)\s+/g, "$1").split(/\s+/);
  const out: ComparatorSet = [];
  for (const t of tokens) {
    const m = /^(<=|>=|<|>|=|\^|~>?)?(.+)$/.exec(t);
    if (!m) return null;
    const p = parsePartial(m[2]!);
    if (!p) return null;
    const op = m[1] ?? "=";
    const part = op === "^" ? caret(p) : op.startsWith("~") ? tilde(p) : primitive(op as Op, p);
    if (!part) return null;
    out.push(...part);
  }
  return out;
}

/** Parse a range; null when it isn't one (so a policy form can refuse it with the exact text). */
export function parseRange(input: string): Range | null {
  if (input.length > 512) return null;
  const sets: ComparatorSet[] = [];
  for (const alt of input.split("||")) {
    const set = parseSet(alt);
    if (!set) return null;
    sets.push(set);
  }
  return { raw: input.trim(), sets };
}

export function isRange(input: string): boolean {
  return parseRange(input) !== null;
}

function test(c: Comparator, v: SemVer): boolean {
  const d = compareSemVer(v, c.v);
  switch (c.op) {
    case "<":
      return d < 0;
    case "<=":
      return d <= 0;
    case ">":
      return d > 0;
    case ">=":
      return d >= 0;
    case "=":
      return d === 0;
  }
}

const sameCore = (a: SemVer, b: SemVer) => a.major === b.major && a.minor === b.minor && a.patch === b.patch;

function setMatches(set: ComparatorSet, v: SemVer): boolean {
  if (!set.every((c) => test(c, v))) return false;
  if (!v.prerelease.length) return true;
  // A prerelease needs a comparator that names a prerelease of the same major.minor.patch.
  // (Our own synthetic `-0` upper bounds don't count: they exist to exclude, not include.)
  return set.some((c) => c.v.prerelease.length > 0 && !(c.op === "<" && c.v.prerelease.length === 1 && c.v.prerelease[0] === "0") && sameCore(c.v, v));
}

/** Does `version` satisfy `range`? Unparseable versions or ranges never match. */
export function satisfies(version: string, range: string | Range): boolean {
  const v = parseSemVer(version);
  const r = typeof range === "string" ? parseRange(range) : range;
  if (!v || !r) return false;
  return r.sets.some((set) => setMatches(set, v));
}
