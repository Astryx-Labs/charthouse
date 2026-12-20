import { describe, expect, test } from "bun:test";

import { describeRange, diff3Merge, diffLines, splitLines } from "./merge";

const lines = (...l: string[]) => l.map((x) => `${x}\n`).join("");

describe("diffLines", () => {
  test("finds replaced, inserted and deleted lines", () => {
    expect(diffLines(splitLines(lines("a", "b", "c")), splitLines(lines("a", "B", "c")))).toEqual([{ start: 1, end: 2, lines: ["B\n"] }]);
    expect(diffLines(splitLines(lines("a", "c")), splitLines(lines("a", "b", "c")))).toEqual([{ start: 1, end: 1, lines: ["b\n"] }]);
    expect(diffLines(splitLines(lines("a", "b", "c")), splitLines(lines("a", "c")))).toEqual([{ start: 1, end: 2, lines: [] }]);
    expect(diffLines(splitLines(lines("a")), splitLines(lines("a")))).toEqual([]);
  });
  test("separate edits are separate hunks", () => {
    const h = diffLines(splitLines(lines("a", "b", "c", "d", "e")), splitLines(lines("A", "b", "c", "d", "E")));
    expect(h.map((x) => [x.start, x.end])).toEqual([
      [0, 1],
      [4, 5],
    ]);
  });
});

describe("diff3Merge", () => {
  const base = lines("spec:", "  values:", "    replicas: 2", "    image:", "      tag: 1.0.0", "    resources: {}");

  test("a hand edit and a new render in different places merge cleanly", () => {
    const theirs = base.replace("replicas: 2", "replicas: 5");
    const ours = base.replace("tag: 1.0.0", "tag: 1.1.0");
    const r = diff3Merge(base, theirs, ours);
    expect(r.clean).toBe(true);
    expect(r.text).toBe(base.replace("replicas: 2", "replicas: 5").replace("tag: 1.0.0", "tag: 1.1.0"));
  });

  test("one side unchanged takes the other", () => {
    const edited = base.replace("resources: {}", "resources: { limits: { cpu: 1 } }");
    expect(diff3Merge(base, edited, base)).toEqual({ clean: true, text: edited });
    expect(diff3Merge(base, base, edited)).toEqual({ clean: true, text: edited });
  });

  test("the same change on both sides is taken once", () => {
    const both = base.replace("tag: 1.0.0", "tag: 2.0.0").replace("replicas: 2", "replicas: 3");
    const theirs = base.replace("tag: 1.0.0", "tag: 2.0.0");
    const r = diff3Merge(base, theirs, both);
    expect(r).toEqual({ clean: true, text: both });
  });

  test("overlapping edits conflict and report each side's lines", () => {
    const theirs = base.replace("tag: 1.0.0", "tag: 1.0.1-hotfix");
    const ours = lines("spec:", "  extra: true", "  values:", "    replicas: 2", "    image:", "      tag: 1.1.0", "    resources: {}");
    const r = diff3Merge(base, theirs, ours);
    expect(r.clean).toBe(false);
    if (r.clean) return;
    expect(r.conflicts).toEqual([{ base: { start: 5, end: 5 }, theirs: { start: 5, end: 5 }, ours: { start: 6, end: 6 } }]);
    expect(r.text).toContain("<<<<<<< repo (edited by hand)\n      tag: 1.0.1-hotfix\n");
    expect(r.text).toContain("=======\n      tag: 1.1.0\n>>>>>>> new render\n");
    expect(r.text.startsWith("spec:\n  extra: true\n")).toBe(true);
  });

  test("adjacent edits are treated as a conflict, never guessed", () => {
    const theirs = base.replace("    image:\n", "    image:  # pinned\n");
    const ours = base.replace("tag: 1.0.0", "tag: 1.1.0");
    expect(diff3Merge(base, theirs, ours).clean).toBe(false);
  });

  test("insertions at the end from both sides conflict unless identical", () => {
    expect(diff3Merge(lines("a"), lines("a", "b"), lines("a", "c")).clean).toBe(false);
    expect(diff3Merge(lines("a", "x"), lines("a", "x", "b"), lines("a", "y")).clean).toBe(false);
    expect(diff3Merge(lines("a", "x", "y"), lines("a", "x", "y", "b"), lines("A", "x", "y"))).toEqual({ clean: true, text: lines("A", "x", "y", "b") });
  });

  test("a deletion on one side and an unrelated edit on the other", () => {
    const b = lines("a", "b", "c", "d", "e");
    expect(diff3Merge(b, lines("a", "c", "d", "e"), lines("a", "b", "c", "d", "E"))).toEqual({ clean: true, text: lines("a", "c", "d", "E") });
  });

  test("text without a trailing newline keeps its last line intact", () => {
    expect(diff3Merge("a\nb\nc", "A\nb\nc", "a\nb\nC")).toEqual({ clean: true, text: "A\nb\nC" });
  });

  test("an empty base (file recreated by hand) conflicts with a new render", () => {
    const r = diff3Merge("", lines("x"), lines("y"));
    expect(r.clean).toBe(false);
    if (!r.clean) expect(r.conflicts[0]!.base).toEqual({ start: 1, end: 0 });
  });

  test("ranges read as text", () => {
    expect(describeRange({ start: 4, end: 6 })).toBe("lines 4–6");
    expect(describeRange({ start: 4, end: 4 })).toBe("line 4");
    expect(describeRange({ start: 4, end: 3 })).toBe("nothing (at line 4)");
  });
});
