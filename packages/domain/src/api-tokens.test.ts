import { describe, expect, test } from "bun:test";

import { generateToken, hashToken, looksLikeToken, tokenUsable, verifyToken } from "./api-tokens";

describe("API tokens", () => {
  test("tokens are chk_ plus 43 base64url characters, and differ every time", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^chk_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(looksLikeToken(a)).toBe(true);
  });

  test("only the sha256 is kept, and it verifies the token", () => {
    const t = generateToken();
    const h = hashToken(t);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain(t.slice(4));
    expect(verifyToken(t, h)).toBe(true);
    expect(verifyToken(generateToken(), h)).toBe(false);
    expect(verifyToken(t, "00")).toBe(false);
  });

  test("anything not shaped like a token is refused before a lookup", () => {
    for (const v of [null, undefined, "", "chk_short", "Bearer chk_x", `ghp_${"a".repeat(43)}`, `chk_${"a".repeat(42)}!`]) expect(looksLikeToken(v)).toBe(false);
  });

  test("revoked or expired tokens can't be used", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    expect(tokenUsable({ revokedAt: null, expiresAt: null }, now)).toBe(true);
    expect(tokenUsable({ revokedAt: null, expiresAt: new Date("2026-07-01T00:00:00Z") }, now)).toBe(true);
    expect(tokenUsable({ revokedAt: null, expiresAt: new Date("2026-05-01T00:00:00Z") }, now)).toBe(false);
    expect(tokenUsable({ revokedAt: new Date("2026-05-01T00:00:00Z"), expiresAt: null }, now)).toBe(false);
  });
});
