import { describe, expect, test } from "bun:test";

import { generateSetupCode, hashSetupCode, normalizeSetupCode, SetupRateLimiter } from "./setup-code";

describe("setup codes", () => {
  test("CHS-XXXX-XXXX-XXXX-XXXX in Crockford base32 (80 bits), different every time", () => {
    const codes = new Set(Array.from({ length: 200 }, generateSetupCode));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(/^CHS-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  });

  test("normalizes what people type", () => {
    const code = "CHS-4F7Q-91KD-X2PA-0M1Z";
    const n = normalizeSetupCode(code)!;
    expect(n).toBe("4F7Q91KDX2PA0M1Z");
    expect(normalizeSetupCode(" chs 4f7q-91kd-x2pa-0m1z ")).toBe(n);
    expect(normalizeSetupCode("4F7Q91KDX2PA0M1Z")).toBe(n);
    // Crockford: O reads as 0, I and L as 1.
    expect(normalizeSetupCode("CHS-4F7Q-9IKD-X2PA-OMLZ")).toBe(n);
    expect(hashSetupCode(normalizeSetupCode("chs-4f7q-91kd-x2pa-0m1z")!)).toBe(hashSetupCode(n));
  });

  test("rejects anything that can't be a code", () => {
    for (const bad of ["", "CHS-1234", "CHS-4F7Q-91KD-X2PA-0M1Z-AAAA", "CHS-4F7Q-91KD-X2PA-0M1U", "not a code at all!"]) expect(normalizeSetupCode(bad)).toBeNull();
  });
});

describe("SetupRateLimiter", () => {
  test("limits per client and in total, within the window", () => {
    let now = 0;
    const l = new SetupRateLimiter({ perClient: 2, total: 3, windowMs: 1000, now: () => now });
    expect(l.allow("a")).toBe(true);
    expect(l.allow("a")).toBe(true);
    expect(l.allow("a")).toBe(false);
    expect(l.allow("b")).toBe(true);
    // The total is reached: even a new client waits.
    expect(l.allow("c")).toBe(false);
    now = 1001;
    expect(l.allow("a")).toBe(true);
    expect(l.allow("c")).toBe(true);
  });
});
