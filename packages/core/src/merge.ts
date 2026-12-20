/**
 * Line-based three-way merge (diff3) for the text files Charthouse writes to
 * GitOps repos. base is what Charthouse last wrote, theirs is what the repo
 * holds now (a person edited it), ours is the new render. Changes on one side
 * only are taken; the same change on both sides is taken once; anything else
 * that overlaps or touches is a conflict, never resolved by guessing. Pure.
 */

/** Lines with their endings kept, so joining them gives back the text exactly. */
export function splitLines(text: string): string[] {
  return text ? text.split(/(?<=\n)/) : [];
}

/** A replacement of base[start, end) by `lines`. */
type Hunk = { start: number; end: number; lines: string[] };

/** Past this many cells the LCS table isn't built and the changed middle is one hunk (more conflicts, never a wrong merge). */
const MAX_CELLS = 4_000_000;

/** Hunks turning `a` into `b`, from a longest common subsequence of lines. Consecutive hunks are separated by at least one unchanged line. */
export function diffLines(a: string[], b: string[]): Hunk[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  if (!am.length && !bm.length) return [];
  if (!am.length || !bm.length || am.length * bm.length > MAX_CELLS) return [{ start: pre, end: pre + am.length, lines: bm }];

  // lcs[i][j]: LCS length of am[i..] and bm[j..], flattened.
  const n = am.length;
  const m = bm.length;
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const hunks: Hunk[] = [];
  let open: Hunk | null = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && am[i] === bm[j]) {
      if (open) hunks.push(open);
      open = null;
      i++;
      j++;
    } else if (j < m && (i === n || lcs[i * w + j + 1]! >= lcs[(i + 1) * w + j]!)) {
      open ??= { start: pre + i, end: pre + i, lines: [] };
      open.lines.push(bm[j]!);
      j++;
    } else {
      open ??= { start: pre + i, end: pre + i, lines: [] };
      open.end = pre + i + 1;
      i++;
    }
  }
  if (open) hunks.push(open);
  return hunks;
}

/** 1-based inclusive line ranges; an empty side is `[start, start - 1]` (nothing at that position). */
export type LineRange = { start: number; end: number };
export type MergeConflict = { base: LineRange; theirs: LineRange; ours: LineRange };

export type MergeResult =
  | { clean: true; text: string }
  /** text carries git-style conflict markers, for showing; it must not be written. */
  | { clean: false; text: string; conflicts: MergeConflict[] };

const range = (start0: number, length: number): LineRange => ({ start: start0 + 1, end: start0 + length });

/** Apply the hunks that fall inside base[lo, hi) to that slice. */
function applyWithin(base: string[], lo: number, hi: number, hunks: Hunk[]): string[] {
  const out: string[] = [];
  let at = lo;
  for (const h of hunks) {
    out.push(...base.slice(at, h.start), ...h.lines);
    at = h.end;
  }
  out.push(...base.slice(at, hi));
  return out;
}

const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i]);
const withNewline = (lines: string[]) => lines.map((l, i) => (i === lines.length - 1 && !l.endsWith("\n") ? `${l}\n` : l));

export function diff3Merge(base: string, theirs: string, ours: string): MergeResult {
  if (theirs === ours) return { clean: true, text: ours };
  if (theirs === base) return { clean: true, text: ours };
  if (ours === base) return { clean: true, text: theirs };
  const b = splitLines(base);
  const tagged = [
    ...diffLines(b, splitLines(theirs)).map((h) => ({ ...h, side: "theirs" as const })),
    ...diffLines(b, splitLines(ours)).map((h) => ({ ...h, side: "ours" as const })),
  ].sort((x, y) => x.start - y.start || x.end - y.end);

  const out: string[] = [];
  const conflicts: MergeConflict[] = [];
  let at = 0; // base position copied so far
  let deltaT = 0; // theirs line number minus base line number, outside changes
  let deltaO = 0;
  let k = 0;
  while (k < tagged.length) {
    // A group: hunks that overlap or touch, across both sides (adjacent edits conflict, the conservative choice).
    const group = [tagged[k]!];
    let lo = tagged[k]!.start;
    let hi = tagged[k]!.end;
    k++;
    while (k < tagged.length && tagged[k]!.start <= hi) {
      group.push(tagged[k]!);
      hi = Math.max(hi, tagged[k]!.end);
      k++;
    }
    lo = Math.min(lo, ...group.map((h) => h.start));
    out.push(...b.slice(at, lo));
    const t = group.filter((h) => h.side === "theirs");
    const o = group.filter((h) => h.side === "ours");
    const tLines = applyWithin(b, lo, hi, t);
    const oLines = applyWithin(b, lo, hi, o);
    if (!t.length) out.push(...oLines);
    else if (!o.length || sameLines(tLines, oLines)) out.push(...tLines);
    else {
      conflicts.push({ base: range(lo, hi - lo), theirs: range(lo + deltaT, tLines.length), ours: range(lo + deltaO, oLines.length) });
      out.push(
        "<<<<<<< repo (edited by hand)\n",
        ...withNewline(tLines),
        "||||||| last written by Charthouse\n",
        ...withNewline(b.slice(lo, hi)),
        "=======\n",
        ...withNewline(oLines),
        ">>>>>>> new render\n",
      );
    }
    deltaT += tLines.length - (hi - lo);
    deltaO += oLines.length - (hi - lo);
    at = hi;
  }
  out.push(...b.slice(at));
  const text = out.join("");
  return conflicts.length ? { clean: false, text, conflicts } : { clean: true, text };
}

/** "lines 4–6", "line 4", "nothing (at line 4)". */
export function describeRange(r: LineRange): string {
  if (r.end < r.start) return `nothing (at line ${r.start})`;
  return r.end === r.start ? `line ${r.start}` : `lines ${r.start}–${r.end}`;
}
