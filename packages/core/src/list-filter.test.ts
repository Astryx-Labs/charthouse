import { describe, expect, test } from "bun:test";

import { activeCount, canonicalQuery, isFilterParam, listQueryString, parseListQuery, runListFilter, toggleValue, withFacet, withRange, withoutLast, type ListPageDef } from "./list-filter";
import { AUDIT, CRDS, IMAGES, ISSUES, LIST_PAGES, MISCONFIGURATIONS, VULNERABILITIES } from "./list-pages";
import { compareFleetRisk } from "./vulnerabilities";

const p = (s: string) => new URLSearchParams(s);

describe("parseListQuery / listQueryString", () => {
  test("a filter round-trips through the URL in canonical order", () => {
    const f = parseListQuery(VULNERABILITIES, p("chart.not=cilium&q=libssl&severity=high,critical&fix=1&epss.min=10&sort=epss&group=image"));
    expect(f).toEqual({
      q: "libssl",
      facets: { severity: { op: "any", values: ["high", "critical"] }, fix: { op: "any", values: ["1"] }, chart: { op: "none", values: ["cilium"] } },
      ranges: { epss: { min: "10" } },
      sort: "epss",
      group: "image",
    });
    expect(listQueryString(VULNERABILITIES, f)).toBe("q=libssl&severity=high%2Ccritical&fix=1&chart.not=cilium&epss.min=10&sort=epss&group=image");
    expect(parseListQuery(VULNERABILITIES, p(listQueryString(VULNERABILITIES, f)))).toEqual(f);
  });

  test("repeated keys (a plain GET form) and record-shaped params parse the same as commas", () => {
    expect(parseListQuery(VULNERABILITIES, p("severity=high&severity=low")).facets.severity!.values).toEqual(["high", "low"]);
    expect(parseListQuery(VULNERABILITIES, { severity: ["high", "low"], q: "x" }).facets.severity!.values).toEqual(["high", "low"]);
  });

  test("invalid option values, bad ranges, unknown sorts and default sort/group are dropped", () => {
    const f = parseListQuery(VULNERABILITIES, p("severity=CRITICAL,bogus&epss.min=abc&sort=nope&group=none&driver=flux"));
    expect(f.facets.severity!.values).toEqual(["critical"]);
    expect(f.ranges).toEqual({});
    expect(f.sort).toBeUndefined();
    expect(f.group).toBeUndefined();
    expect(parseListQuery(VULNERABILITIES, p("sort=risk")).sort).toBeUndefined();
  });

  test("toggles accept 1/true and ignore anything else", () => {
    expect(parseListQuery(VULNERABILITIES, p("fix=1&kev=true&epss10=0")).facets).toEqual({ fix: { op: "any", values: ["1"] }, kev: { op: "any", values: ["1"] } });
  });

  test("dates must be YYYY-MM-DD", () => {
    expect(parseListQuery(AUDIT, p("at.min=2026-01-02&at.max=yesterday")).ranges).toEqual({ at: { min: "2026-01-02" } });
  });

  test("nothing is on by default: Vulnerabilities with no params has no filters; old exploited=1 is an explicit filter", () => {
    expect(parseListQuery(VULNERABILITIES, p(""))).toEqual({ facets: {}, ranges: {} });
    expect(parseListQuery(VULNERABILITIES, p("exploited=0&all=1"))).toEqual({ facets: {}, ranges: {} });
    expect(parseListQuery(VULNERABILITIES, p("exploited=1")).facets.exploited).toEqual({ op: "any", values: ["1"] });
  });

  test("a visible default (Issues status) applies only when the URL doesn't name it; status=all selects nothing", () => {
    expect(parseListQuery(ISSUES, p("")).facets.status).toEqual({ op: "any", values: ["open", "acknowledged"] });
    expect(parseListQuery(ISSUES, p("status=all")).facets.status).toBeUndefined();
    expect(parseListQuery(ISSUES, p("status=active")).facets.status!.values).toEqual(["open", "acknowledged"]);
    expect(listQueryString(ISSUES, parseListQuery(ISSUES, p("")))).toBe("");
    expect(listQueryString(ISSUES, withFacet(parseListQuery(ISSUES, p("")), "status", null))).toBe("status=all");
    expect(parseListQuery(ISSUES, p("status=snoozed")).facets.status!.values).toEqual(["snoozed"]);
  });

  test("old links keep working through each page's legacy mapping", () => {
    expect(parseListQuery(ISSUES, p("assignee=me&env=prod")).facets).toMatchObject({ mine: { values: ["1"] }, env: { values: ["prod"] } });
    expect(parseListQuery(IMAGES, p("filter=unsigned")).facets.signature!.values).toEqual(["unsigned"]);
    // Before verification: signed=yes|no|unknown.
    expect(parseListQuery(IMAGES, p("signed=no")).facets.signature!.values).toEqual(["unsigned"]);
    expect(parseListQuery(IMAGES, p("signed=unknown")).facets.signature!.values).toEqual(["not_checked"]);
    expect(parseListQuery(IMAGES, p("filter=critical-fix")).facets.critfix!.values).toEqual(["1"]);
    expect(parseListQuery(MISCONFIGURATIONS, p("sev=high&fix=values")).facets).toMatchObject({ severity: { values: ["critical", "high"] }, fixin: { values: ["values"] } });
    expect(parseListQuery(CRDS, p("view=all")).group).toBe("none");
    expect(parseListQuery(CRDS, p("")).group).toBeUndefined();
    expect(parseListQuery(AUDIT, p("kind=token&type=cluster")).facets).toMatchObject({ via: { values: ["token"] }, resource: { values: ["cluster"] } });
    expect(parseListQuery(AUDIT, p("range=7d")).ranges.at!.min).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("helpers: chips count, backspace removes the last chip, filter params are recognised", () => {
    let f = parseListQuery(VULNERABILITIES, p("q=x&severity=high&chart=a&epss.min=5"));
    expect(activeCount(f)).toBe(4);
    f = withoutLast(VULNERABILITIES, f);
    expect(f.ranges).toEqual({});
    f = withoutLast(VULNERABILITIES, f);
    expect(Object.keys(f.facets)).toEqual(["severity"]);
    f = toggleValue(f, "severity", "low");
    expect(f.facets.severity!.values).toEqual(["high", "low"]);
    f = withRange(f, "epss", { min: "1" });
    expect(listQueryString(VULNERABILITIES, f)).toBe("q=x&severity=high%2Clow&epss.min=1");
    expect(isFilterParam(VULNERABILITIES, "chart.not")).toBe(true);
    expect(isFilterParam(VULNERABILITIES, "panel")).toBe(false);
    expect(canonicalQuery(VULNERABILITIES, "?panel=x&severity=high&sort=risk")).toBe("severity=high");
  });

  test("every page definition is consistent", () => {
    for (const def of Object.values(LIST_PAGES) as ListPageDef[]) {
      expect(def.sorts.some((s) => s.key === def.defaultSort)).toBe(true);
      expect(new Set(def.facets.map((f) => f.key)).size).toBe(def.facets.length);
      if (def.defaultGroup) expect(def.groups?.some((g) => g.key === def.defaultGroup)).toBe(true);
    }
  });
});

type Row = { id: string; sev: string; chart: string[]; fix: boolean; epss: number; at: string };
const DEF: ListPageDef = {
  id: "t",
  path: "/t",
  noun: "rows",
  searchLabel: "s",
  facets: [
    { key: "severity", label: "Severity", kind: "list", options: [{ value: "high", label: "High" }, { value: "low", label: "Low" }] },
    { key: "chart", label: "Chart", kind: "list" },
    { key: "fix", label: "Fix", kind: "toggle" },
    { key: "epss", label: "EPSS", kind: "range" },
    { key: "at", label: "At", kind: "date" },
  ],
  sorts: [
    { key: "id", label: "Id" },
    { key: "epss", label: "EPSS" },
  ],
  defaultSort: "id",
  groups: [{ key: "chart", label: "Chart" }],
};
const ROWS: Row[] = [
  { id: "a", sev: "high", chart: ["x"], fix: true, epss: 50, at: "2026-01-01T10:00:00Z" },
  { id: "b", sev: "high", chart: ["y"], fix: false, epss: 5, at: "2026-02-01T10:00:00Z" },
  { id: "c", sev: "low", chart: ["x", "y"], fix: true, epss: 1, at: "2026-03-01T10:00:00Z" },
  { id: "d", sev: "low", chart: [], fix: false, epss: 0, at: "2026-04-01T10:00:00Z" },
];
const ACC = {
  text: (r: Row) => `${r.id} ${r.chart.join(" ")}`,
  facets: { severity: (r: Row) => r.sev, chart: (r: Row) => r.chart, fix: (r: Row) => r.fix },
  ranges: { epss: (r: Row) => r.epss, at: (r: Row) => r.at },
  sorts: { id: (a: Row, b: Row) => a.id.localeCompare(b.id), epss: (a: Row, b: Row) => b.epss - a.epss },
  groups: { chart: (r: Row) => r.chart },
};

describe("runListFilter", () => {
  test("facet counts follow the other filters, not their own", () => {
    const r = runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("severity=high&fix=1")));
    expect(r.rows.map((x) => x.id)).toEqual(["a"]);
    // Severity counts ignore the severity filter (fix only): high 1 (a), low 1 (c).
    expect(r.facets.severity!.values).toEqual([
      { value: "high", label: "High", count: 1 },
      { value: "low", label: "Low", count: 1 },
    ]);
    // Fix counts ignore the fix filter (severity only): a has a fix.
    expect(r.facets.fix!.values).toEqual([{ value: "1", count: 1 }]);
    // Chart counts apply both: only a.
    expect(r.facets.chart!.values).toEqual([{ value: "x", count: 1 }]);
  });

  test("is none of excludes rows having any of the values (rows without values pass)", () => {
    const r = runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("chart.not=y")));
    expect(r.rows.map((x) => x.id)).toEqual(["a", "d"]);
  });

  test("numeric and date ranges are inclusive", () => {
    expect(runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("epss.min=5&epss.max=50"))).rows.map((x) => x.id)).toEqual(["a", "b"]);
    expect(runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("at.min=2026-02-01&at.max=2026-03-01"))).rows.map((x) => x.id)).toEqual(["b", "c"]);
  });

  test("search needs every word; sort and limit apply after filtering; matching counts everything", () => {
    const r = runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("q=x&sort=epss")), { limit: 1 });
    expect(r.rows.map((x) => x.id)).toEqual(["a"]);
    expect(r.matching).toBe(2);
    expect(r.total).toBe(4);
    expect(runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("q=c y"))).rows.map((x) => x.id)).toEqual(["c"]);
  });

  test("top N values plus how many more; selected values are always kept; zero counts sort last", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ ...ROWS[0]!, id: `r${i}`, chart: [`c${i}`, ...(i < 5 ? ["common"] : [])] }));
    const r = runListFilter(many, DEF, ACC, parseListQuery(DEF, p("chart=c9")), { topN: 3 });
    expect(r.facets.chart!.values.map((v) => v.value)).toContain("c9");
    expect(r.facets.chart!.more).toBeGreaterThan(0);
    const s = runListFilter(ROWS, DEF, ACC, parseListQuery(DEF, p("severity=high")));
    expect(s.facets.severity!.values.map((v) => v.value)).toEqual(["high", "low"]);
  });

  test("groups: a row sits in each of its groups, rows without a key go to (none) last", () => {
    const r = runListFilter(ROWS, DEF, ACC, { facets: {}, ranges: {}, group: "chart" });
    expect(r.groups!.map((g) => [g.label, g.count])).toEqual([
      ["x", 2],
      ["y", 2],
      ["(none)", 1],
    ]);
    expect(r.groups![0]!.items.map((i) => r.rows[i]!.id)).toEqual(["a", "c"]);
  });
});

describe("compareFleetRisk", () => {
  const base = { cve: "CVE-2026-0001", kev: false, epss: null as number | null, severity: "medium" as const, fixedIn: null as string | null };
  test("KEV first, then EPSS high to low, then severity, then a fix; not affected last", () => {
    const rows = [
      { ...base, cve: "na", kev: true, notAffected: true },
      { ...base, cve: "low-fix", severity: "low" as const, fix: { v: 1 } },
      { ...base, cve: "low", severity: "low" as const },
      { ...base, cve: "crit", severity: "critical" as const },
      { ...base, cve: "epss", epss: 0.4 },
      { ...base, cve: "kev", kev: true },
    ];
    expect(rows.sort(compareFleetRisk).map((r) => r.cve)).toEqual(["kev", "epss", "crit", "low-fix", "low", "na"]);
  });
});
