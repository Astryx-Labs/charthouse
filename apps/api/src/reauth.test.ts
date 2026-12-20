/**
 * Re-authentication for single-operator approvals (auth.ts reauthenticate): the password is checked by Better
 * Auth (never stored or logged), or a fresh sign-in without one; never an API token; a few wrong passwords lock it.
 */
import { describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { singleOperator } from "@charthouse/domain";

import { reauthenticate, REAUTH_FRESH_MS, type AuthLike } from "./auth";

const db = {} as Db;
const NOW = new Date("2026-12-05T12:00:00Z");

function fakeAuth(opts: { password?: string; createdAt?: Date; session?: boolean } = {}): AuthLike & { checked: string[] } {
  const checked: string[] = [];
  return {
    checked,
    handler: async () => new Response(null, { status: 404 }),
    api: {
      getSession: async () => (opts.session === false ? null : { user: { id: "u1", email: "o@example.com", name: "Owner" }, session: { activeOrganizationId: "org", createdAt: opts.createdAt ?? new Date(NOW.getTime() - 3 * 86_400_000) } }),
      verifyPassword: async ({ body }) => {
        checked.push(body.password);
        if (body.password !== opts.password) throw new Error("INVALID_PASSWORD");
        return { status: true };
      },
    },
  };
}

const headers = (h: Record<string, string> = {}) => new Headers({ cookie: "better-auth.session_token=x", ...h });

describe("reauthenticate", () => {
  test("the right password passes, a wrong or missing one doesn't", async () => {
    const auth = fakeAuth({ password: "correct horse battery" });
    const deps = { now: NOW, hasPassword: async () => true, limiter: singleOperator.reauthLimiter() };
    expect(await reauthenticate(auth, db, headers(), "correct horse battery", deps)).toBe(true);
    expect(await reauthenticate(auth, db, headers(), "wrong", deps)).toBe(false);
    expect(await reauthenticate(auth, db, headers(), undefined, deps)).toBe(false);
  });

  test("never for an API token, even with the right password", async () => {
    const auth = fakeAuth({ password: "pw" });
    expect(await reauthenticate(auth, db, headers({ authorization: "Bearer chk_abc" }), "pw", { now: NOW, hasPassword: async () => true })).toBe(false);
    expect(auth.checked).toEqual([]);
  });

  test("no session: false", async () => {
    expect(await reauthenticate(fakeAuth({ session: false }), db, headers(), "pw", { now: NOW, hasPassword: async () => true })).toBe(false);
  });

  test("five wrong passwords lock re-authentication, even the right password, until the window passes", async () => {
    let clock = 0;
    const limiter = singleOperator.reauthLimiter(5, 1000, () => clock);
    const auth = fakeAuth({ password: "pw" });
    const deps = { now: NOW, hasPassword: async () => true, limiter };
    for (let i = 0; i < 5; i++) expect(await reauthenticate(auth, db, headers(), "nope", deps)).toBe(false);
    expect(await reauthenticate(auth, db, headers(), "pw", deps)).toBe(false);
    clock = 1001;
    expect(await reauthenticate(auth, db, headers(), "pw", deps)).toBe(true);
  });

  test("without a password (SSO): a sign-in in the last few minutes confirms, an older session doesn't", async () => {
    const fresh = fakeAuth({ createdAt: new Date(NOW.getTime() - REAUTH_FRESH_MS + 1000) });
    const stale = fakeAuth({ createdAt: new Date(NOW.getTime() - REAUTH_FRESH_MS - 1000) });
    expect(await reauthenticate(fresh, db, headers(), undefined, { now: NOW, hasPassword: async () => false })).toBe(true);
    expect(await reauthenticate(stale, db, headers(), undefined, { now: NOW, hasPassword: async () => false })).toBe(false);
  });
});
