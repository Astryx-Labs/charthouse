import { describe, expect, test } from "bun:test";

import { safeNextPath } from "./redirect";

describe("safeNextPath", () => {
  test("keeps same-site paths with their query and hash", () => {
    expect(safeNextPath("/charts")).toBe("/charts");
    expect(safeNextPath("/charts/abc?tab=crds#v1")).toBe("/charts/abc?tab=crds#v1");
    expect(safeNextPath("/search?q=a%2Fb")).toBe("/search?q=a%2Fb");
  });

  test("nothing, or not a path: home", () => {
    for (const v of [undefined, null, "", "charts", "https://evil.com", "http://evil.com/x", "evil.com"]) expect(safeNextPath(v)).toBe("/");
  });

  test("other sites, however they're spelled: home", () => {
    const tricky = [
      "//evil.com",
      "///evil.com",
      "/\\evil.com",
      "\\\\evil.com",
      "/\\/evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "/\r\n/evil.com",
      "\t//evil.com",
      "/.//evil.com",
      "/./../..//evil.com",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "/\u0000/evil.com",
      "/\u007f/evil.com",
    ];
    for (const v of tricky) expect([v, safeNextPath(v)]).toEqual([v, "/"]);
  });

  test("encoded slashes, tabs and backslashes stay a path on this site", () => {
    // Percent-encoded characters aren't decoded into the URL's structure: these are odd local paths, not hosts.
    for (const v of ["/%2F%2Fevil.com", "/%2f/evil.com", "/%09/evil.com", "/%5Cevil.com", "/%0a/evil.com"]) {
      expect(safeNextPath(v)).toBe(v);
      expect(new URL(safeNextPath(v), "https://charthouse.example").host).toBe("charthouse.example");
    }
  });

  test("a /javascript: path is just a path", () => {
    expect(safeNextPath("/javascript:alert(1)")).toBe("/javascript:alert(1)");
  });

  test("dot segments are resolved", () => {
    expect(safeNextPath("/charts/../fleet")).toBe("/fleet");
  });

  test("very long values: home", () => {
    expect(safeNextPath(`/${"a".repeat(3000)}`)).toBe("/");
  });
});
