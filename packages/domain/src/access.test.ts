import { describe, expect, test } from "bun:test";

import { groupsFromIdToken } from "./access";

const jwt = (payload: unknown) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

describe("groups from an OIDC ID token", () => {
  test("an array claim", () => {
    expect(groupsFromIdToken(jwt({ sub: "x", groups: ["platform-admins", "payments-eng", 3] }))).toEqual(["platform-admins", "payments-eng"]);
  });
  test("a custom claim, and a space- or comma-separated string", () => {
    expect(groupsFromIdToken(jwt({ roles: "a, b c" }), "roles")).toEqual(["a", "b", "c"]);
  });
  test("no claim: no groups (SSO-fed memberships end); unreadable token: no change", () => {
    expect(groupsFromIdToken(jwt({ sub: "x" }))).toEqual([]);
    expect(groupsFromIdToken("not-a-jwt")).toBeNull();
    expect(groupsFromIdToken(null)).toBeNull();
  });
});
