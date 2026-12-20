import { describe, expect, test } from "bun:test";

import { isRange, parseRange, satisfies } from "./range";

const yes = (range: string, ...versions: string[]) => {
  for (const v of versions) expect([v, satisfies(v, range)]).toEqual([v, true]);
};
const no = (range: string, ...versions: string[]) => {
  for (const v of versions) expect([v, satisfies(v, range)]).toEqual([v, false]);
};

describe("satisfies", () => {
  test("exact and primitive comparators", () => {
    yes("1.2.3", "1.2.3", "v1.2.3");
    no("1.2.3", "1.2.4");
    yes(">=1.2.0 <2.0.0", "1.2.0", "1.9.9");
    no(">=1.2.0 <2.0.0", "1.1.9", "2.0.0");
    yes(">1.2.3", "1.2.4");
    no(">1.2.3", "1.2.3");
    yes("<= 1.2.3", "1.2.3", "0.1.0");
    yes("> = 1.2", "1.2.0");
  });

  test("partial versions and wildcards cover whole lines", () => {
    yes("1.x", "1.0.0", "1.99.3");
    no("1.x", "2.0.0", "0.9.0");
    yes("1.2.*", "1.2.0", "1.2.9");
    no("1.2.*", "1.3.0");
    yes("1.2", "1.2.7");
    yes("*", "0.0.1", "99.0.0");
    yes("", "1.0.0");
    no(">1.2", "1.2.9");
    yes(">1.2", "1.3.0");
    yes("<=1.2", "1.2.9");
    no("<=1.2", "1.3.0");
    no("<1.2", "1.2.0");
  });

  test("caret and tilde", () => {
    yes("^1.4.2", "1.4.2", "1.9.0");
    no("^1.4.2", "1.4.1", "2.0.0");
    yes("^0.4.2", "0.4.9");
    no("^0.4.2", "0.5.0");
    yes("^0.0.3", "0.0.3");
    no("^0.0.3", "0.0.4");
    yes("^1.4", "1.4.0", "1.8.0");
    yes("~1.4.2", "1.4.2", "1.4.9");
    no("~1.4.2", "1.5.0");
    yes("~1", "1.9.9");
    no("~1", "2.0.0");
  });

  test("hyphen ranges and alternatives", () => {
    yes("1.0.0 - 1.4.0", "1.0.0", "1.4.0");
    no("1.0.0 - 1.4.0", "1.4.1");
    yes("1.0.0 - 1.4", "1.4.7");
    no("1.0.0 - 1.4", "1.5.0");
    yes("^1.0.0 || ^3.0.0", "1.2.0", "3.1.0");
    no("^1.0.0 || ^3.0.0", "2.0.0");
  });

  test("prereleases only match ranges that name one on the same version", () => {
    no("^1.0.0", "1.5.0-rc.1");
    no("^1.0.0 || ^2.0.0", "2.0.0-rc.1");
    no("1.x", "1.3.0-beta.1");
    yes(">=2.0.0-rc.0 <3.0.0", "2.0.0-rc.1", "2.0.0", "2.1.0");
    no(">=2.0.0-rc.0 <3.0.0", "2.1.0-rc.1");
    yes("1.2.3-rc.1", "1.2.3-rc.1");
  });

  test("garbage never matches", () => {
    no("^1.0.0", "not-a-version");
    expect(isRange("^1.x.3")).toBe(false);
    expect(isRange(">= banana")).toBe(false);
    expect(isRange("1.x.3")).toBe(false);
    expect(satisfies("1.0.0", "nonsense")).toBe(false);
    expect(parseRange("^1.2 || ~2")?.sets.length).toBe(2);
  });
});
