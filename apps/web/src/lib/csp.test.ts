import { describe, expect, test } from "bun:test";

import { contentSecurityPolicy, newNonce, requestIsHttps, SECURITY_HEADERS } from "./csp";

const directives = (csp: string) => Object.fromEntries(csp.split("; ").map((d) => [d.split(" ")[0]!, d.split(" ").slice(1)]));

describe("contentSecurityPolicy", () => {
  test("scripts only with the nonce (plus what those load); nothing inline, no eval in production", () => {
    const d = directives(contentSecurityPolicy("abc"));
    expect(d["script-src"]).toContain("'nonce-abc'");
    expect(d["script-src"]).toContain("'strict-dynamic'");
    expect(d["script-src"]).not.toContain("'unsafe-inline'");
    expect(d["script-src"]).not.toContain("'unsafe-eval'");
    expect(d["connect-src"]).not.toContain("ws:");
  });

  test("no framing, plugins, foreign base or form targets", () => {
    const d = directives(contentSecurityPolicy("abc"));
    expect(d["frame-ancestors"]).toEqual(["'none'"]);
    expect(d["object-src"]).toEqual(["'none'"]);
    expect(d["base-uri"]).toEqual(["'self'"]);
    expect(d["form-action"]).toEqual(["'self'"]);
    expect(d["default-src"]).toEqual(["'self'"]);
  });

  test("the only external origins are Monaco's CDN and Google Fonts", () => {
    const origins = new Set(contentSecurityPolicy("abc").match(/https:\/\/[^\s;]+/g));
    expect([...origins].sort()).toEqual(["https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"]);
  });

  test("development adds eval and the hot-reload socket", () => {
    const d = directives(contentSecurityPolicy("abc", { dev: true }));
    expect(d["script-src"]).toContain("'unsafe-eval'");
    expect(d["connect-src"]).toContain("ws:");
  });

  test("nonces are fresh and long enough", () => {
    const a = newNonce();
    expect(a).not.toBe(newNonce());
    expect(atob(a)).toHaveLength(16);
  });

  test("static security headers", () => {
    const h = Object.fromEntries(SECURITY_HEADERS.map((x) => [x.key, x.value]));
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["Permissions-Policy"]).toContain("camera=()");
    expect(h["Cross-Origin-Opener-Policy"]).toBeUndefined();
  });

  test("COOP only over HTTPS", () => {
    expect(requestIsHttps("http://charthouse.internal.example/", null)).toBe(false);
    expect(requestIsHttps("http://web:3000/", "https")).toBe(true);
    expect(requestIsHttps("https://charthouse.example.com/", null)).toBe(true);
    expect(requestIsHttps("http://web:3000/", "http, https")).toBe(false);
  });
});
