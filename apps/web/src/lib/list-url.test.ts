import { describe, expect, test } from "bun:test";

import { parseListQuery, withFacet } from "@charthouse/core/list-filter";
import { CRDS, IMAGES, ISSUES, MISCONFIGURATIONS, VULNERABILITIES } from "@charthouse/core/list-pages";

import { clearedHref, isBareUrl, listHref } from "./list-url";

describe("listHref", () => {
  test("filter params are replaced, other params (an open panel) stay, paging restarts", () => {
    const cur = new URLSearchParams("panel=finding%3ACVE-1&severity=low&page=3&cursor=abc");
    const next = withFacet(parseListQuery(VULNERABILITIES, cur), "severity", { op: "any", values: ["critical"] });
    expect(listHref(VULNERABILITIES, cur, next)).toBe("/vulnerabilities?panel=finding%3ACVE-1&severity=critical");
  });

  test("old parameters a page's legacy mapping consumes don't linger", () => {
    const cur = new URLSearchParams("filter=unsigned");
    expect(listHref(IMAGES, cur, parseListQuery(IMAGES, cur))).toBe("/images?signature=unsigned");
    const crds = new URLSearchParams("view=all");
    expect(listHref(CRDS, crds, parseListQuery(CRDS, crds))).toBe("/crds?group=none");
  });

  test("a non-filter parameter of the page (the misconfiguration render view) is kept", () => {
    const cur = new URLSearchParams("view=deployed&sev=high");
    expect(listHref(MISCONFIGURATIONS, cur, parseListQuery(MISCONFIGURATIONS, cur))).toBe("/misconfigurations?view=deployed&severity=critical%2Chigh");
  });

  test("Clear all: no filters, visible defaults cleared to all, and a default view can't re-apply", () => {
    const cur = new URLSearchParams("q=x&severity=high");
    expect(clearedHref(VULNERABILITIES, cur, parseListQuery(VULNERABILITIES, cur), false)).toBe("/vulnerabilities");
    expect(clearedHref(VULNERABILITIES, cur, parseListQuery(VULNERABILITIES, cur), true)).toBe("/vulnerabilities?noview=1");
    expect(clearedHref(ISSUES, new URLSearchParams(""), parseListQuery(ISSUES, new URLSearchParams("")), false)).toBe("/issues?status=all");
  });

  test("isBareUrl", () => {
    expect(isBareUrl({})).toBe(true);
    expect(isBareUrl({ q: "x" })).toBe(false);
  });
});
