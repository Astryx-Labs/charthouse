import { describe, expect, test } from "bun:test";

import {
  ACTIONS,
  bindingProblem,
  check,
  decide,
  describeGrant,
  describeScope,
  grantAllowsOrgWide,
  isWholeOrg,
  memberRoleFor,
  normalizeScope,
  ROLE_CAPABILITIES,
  rolesFromMember,
  scopeCovers,
  scopeMatches,
  seesWholeOrg,
  TOKEN_ACTIONS,
  TOKEN_NEVER,
  tokenCreationProblem,
  type ClusterFacts,
  type Grant,
  visibleClusterIds,
  type Subject,
} from "./access";

const prodPay: ClusterFacts = { id: "c1", name: "prod-a", environment: "prod", labels: { team: "payments", region: "eu" } };
const prodOther: ClusterFacts = { id: "c2", name: "prod-b", environment: "prod", labels: { team: "search" } };
const staging: ClusterFacts = { id: "c3", name: "staging-a", environment: "staging", labels: { team: "payments" } };

const member = (memberRole: string): Grant => ({ role: rolesFromMember(memberRole)[0]!, scope: {}, source: { kind: "member", memberRole } });
const team = (team: string, role: Grant["role"], scope: Grant["scope"], extra: Partial<Grant> = {}): Grant => ({ role, scope, source: { kind: "team", team, teamId: `t-${team}`, bindingId: `b-${team}` }, ...extra });
const user = (grants: Grant[], name = "Ann"): Subject => ({ kind: "user", name, grants });

describe("the matrix", () => {
  test("owner can do everything; admin everything but people", () => {
    for (const a of ACTIONS) expect(ROLE_CAPABILITIES.owner[a]).toBeTruthy();
    for (const a of ACTIONS) expect(!!ROLE_CAPABILITIES.admin[a]).toBe(a !== "people");
  });
  test("operator plans, delivers and authors but never approves or changes settings", () => {
    const op = ROLE_CAPABILITIES.operator;
    expect([op.read, op.plan, op.deliver, op.import, op.author]).toEqual([true, true, true, true, true]);
    expect(op.security).toBe("own-scope");
    expect([op.approve, op.clusters, op.settings, op.people]).toEqual([undefined, undefined, undefined, undefined]);
  });
  test("approver approves and makes security decisions only; viewer only sees", () => {
    expect(Object.keys(ROLE_CAPABILITIES.approver).sort()).toEqual(["approve", "read", "security"]);
    expect(Object.keys(ROLE_CAPABILITIES.viewer)).toEqual(["read"]);
  });
});

describe("member roles", () => {
  test("member reads as Operator, so nobody's access changes on upgrade", () => {
    expect(rolesFromMember("member")).toEqual(["operator"]);
    expect(rolesFromMember("owner")).toEqual(["owner"]);
    expect(rolesFromMember("admin")).toEqual(["admin"]);
    expect(rolesFromMember("admin,member")).toEqual(["admin", "operator"]);
    expect(rolesFromMember("viewer")).toEqual(["viewer"]);
    expect(rolesFromMember("bogus")).toEqual([]);
    expect(rolesFromMember(null)).toEqual([]);
  });
  test("operator is stored as Better Auth's member", () => {
    expect(memberRoleFor("operator")).toBe("member");
    expect(memberRoleFor("approver")).toBe("approver");
  });
});

describe("scopes", () => {
  test("whole organization matches everything", () => {
    expect(isWholeOrg({})).toBe(true);
    expect(isWholeOrg({ environment: " ", labels: {} })).toBe(true);
    expect(scopeMatches({}, prodPay)).toBe(true);
  });
  test("environment, labels and cluster all must hold", () => {
    const s = { environment: "prod", labels: { team: "payments" } };
    expect(scopeMatches(s, prodPay)).toBe(true);
    expect(scopeMatches(s, prodOther)).toBe(false);
    expect(scopeMatches(s, staging)).toBe(false);
    expect(scopeMatches({ clusterId: "c2" }, prodOther)).toBe(true);
    expect(scopeMatches({ clusterId: "c2" }, prodPay)).toBe(false);
  });
  test("covers: the outer scope's conditions are a subset", () => {
    expect(scopeCovers({}, { environment: "prod" })).toBe(true);
    expect(scopeCovers({ environment: "prod" }, { environment: "prod", labels: { team: "payments" } })).toBe(true);
    expect(scopeCovers({ environment: "prod" }, {})).toBe(false);
    expect(scopeCovers({ labels: { team: "payments" } }, { environment: "prod" })).toBe(false);
    expect(scopeCovers({ clusterId: "c1" }, { clusterId: "c1" })).toBe(true);
    expect(scopeCovers({ clusterId: "c1" }, { environment: "prod" })).toBe(false);
  });
  test("descriptions", () => {
    expect(describeScope({})).toBe("the whole organization");
    expect(describeScope({ environment: "prod" })).toBe("prod clusters");
    expect(describeScope({ environment: "prod", labels: { team: "payments" } })).toBe("prod clusters labelled team=payments");
    expect(describeScope({ labels: { team: "payments", region: "eu" } })).toBe("clusters labelled region=eu, team=payments");
    expect(describeScope({ clusterId: "c1" }, () => "prod-a")).toBe("cluster prod-a");
  });
  test("normalize drops empty conditions and sorts labels", () => {
    expect(normalizeScope({ environment: "", labels: { b: "1", a: "2" }, clusterId: null })).toEqual({ labels: { a: "2", b: "1" } });
  });
});

describe("bindings", () => {
  test("owner can't be bound; admin can't be scoped; only approver is narrowed to security", () => {
    expect(bindingProblem({ role: "owner", scope: {} })).toMatch(/organization membership/);
    expect(bindingProblem({ role: "admin", scope: { environment: "prod" } })).toMatch(/organization-wide/);
    expect(bindingProblem({ role: "admin", scope: {} })).toBeNull();
    expect(bindingProblem({ role: "operator", scope: { environment: "staging", labels: { team: "payments" } } })).toBeNull();
    expect(bindingProblem({ role: "operator", scope: {}, securityOnly: true })).toMatch(/Only Approver/);
    expect(bindingProblem({ role: "approver", scope: {}, securityOnly: true })).toBeNull();
    expect(bindingProblem({ role: "viewer", scope: { labels: { "bad key!": "x" } } })).toMatch(/label key/);
  });
});

describe("decisions for people", () => {
  const ann = user([member("member"), team("payments", "operator", { environment: "staging", labels: { team: "payments" } })]);

  test("grants are a union: a narrower binding never removes rights", () => {
    expect(decide(ann, "plan", prodOther).allowed).toBe(true); // org-wide Operator (member)
    expect(decide(ann, "plan", staging).allowed).toBe(true);
  });

  test("approver scoped to prod payments clusters, with the reason", () => {
    const bob = user([member("viewer"), team("payments-leads", "approver", { environment: "prod", labels: { team: "payments" } })], "Bob");
    const d = decide(bob, "approve", prodPay);
    expect(d).toEqual({ allowed: true, reason: "team payments-leads grants Approver on prod clusters labelled team=payments" });
    expect(decide(bob, "approve", prodOther).allowed).toBe(false);
    expect(decide(bob, "approve", staging).allowed).toBe(false);
  });

  test("a denial names whom to ask and what the person has", () => {
    const orgGrants = [team("payments-leads", "approver", { environment: "prod", labels: { team: "payments" } }), team("payments", "operator", { environment: "prod" })];
    const carl = user([member("viewer"), team("payments", "operator", { environment: "prod" })], "Carl");
    const d = decide(carl, "approve", prodPay, { orgGrants });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("Needs Approver (or Admin, Owner) on prod-a");
    expect(d.reason).toContain("Approver here comes from team payments-leads");
    expect(d.reason).toContain("Carl has Viewer from organization role viewer; Operator from team payments on prod-a");
  });

  test("a plan needs the role on every target cluster", () => {
    const bob = user([team("payments-leads", "approver", { environment: "prod", labels: { team: "payments" } })], "Bob");
    const r = check(bob, "approve", { kind: "clusters", clusters: [prodPay, prodOther] });
    expect(r.allowed).toBe(false);
    expect(r.summary).toBe("Can't approve rollouts on 1 of 2 clusters");
    expect(r.clusters.map((c) => c.allowed)).toEqual([true, false]);
    expect(check(bob, "approve", { kind: "clusters", clusters: [prodPay] }).summary).toBe("Can approve rollouts on prod-a");
  });

  test("organization actions need a whole-organization grant", () => {
    const scopedOp = user([member("viewer"), team("payments", "operator", { environment: "staging" })]);
    const d = decide(scopedOp, "author", null);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/needs a whole-organization grant/);
    expect(decide(user([member("member")]), "author", null).allowed).toBe(true);
    expect(decide(user([member("admin")]), "settings", null).allowed).toBe(true);
    expect(decide(user([member("admin")]), "people", null).allowed).toBe(false);
    expect(decide(user([member("owner")]), "people", null).allowed).toBe(true);
  });

  test("operator security decisions: own scope only, unless the policy lets members", () => {
    const op = user([member("member")]);
    expect(decide(op, "security", prodPay).allowed).toBe(true);
    const org = decide(op, "security", null);
    expect(org.allowed).toBe(false);
    expect(org.reason).toMatch(/only for releases on its clusters/);
    expect(decide(op, "security", null, { operatorOrgSecurity: true }).allowed).toBe(true);
    // Second approvals of acceptances: never an Operator.
    expect(decide(op, "security", null, { operatorOrgSecurity: true, securityApproval: true }).allowed).toBe(false);
    expect(decide(user([member("approver")]), "security", null, { securityApproval: true }).allowed).toBe(true);
  });

  test("security-only approvers don't approve rollouts", () => {
    const sec = user([team("security", "approver", {}, { securityOnly: true })]);
    expect(decide(sec, "approve", prodPay).allowed).toBe(false);
    expect(decide(sec, "security", null).allowed).toBe(true);
    expect(describeGrant(sec.kind === "user" ? sec.grants[0]! : (undefined as never))).toBe("team security grants Approver (security decisions only) on the whole organization");
  });

  test("no target: a cluster action is allowed when some scope gives it", () => {
    const scoped = user([member("viewer"), team("payments", "operator", { environment: "staging" })]);
    const r = check(scoped, "plan", { kind: "org" });
    expect(r.allowed).toBe(true);
    expect(r.summary).toMatch(/within some scopes/);
    expect(check(user([member("viewer")]), "plan", { kind: "org" }).allowed).toBe(false);
  });

  test("whole-organization grant check", () => {
    expect(grantAllowsOrgWide(member("owner"), "people")).toBe(true);
    expect(grantAllowsOrgWide(team("x", "operator", { environment: "prod" }), "plan")).toBe(false);
  });
});

describe("API tokens", () => {
  const creator = { name: "Ann", grants: [member("member")] };
  const token = (level: "read" | "plan" | "deliver" | "publish" | "legacy", scope = {}): Subject => ({ kind: "token", token: { name: "ci", level, scope }, creator });

  test("tokens never approve, manage people or register clusters, whatever the level", () => {
    for (const level of ["read", "plan", "deliver", "publish", "legacy"] as const) for (const a of TOKEN_NEVER) expect(TOKEN_ACTIONS[level]).not.toContain(a);
    const owner = { kind: "token" as const, token: { name: "ci", level: "legacy" as const, scope: {} }, creator: { name: "Olga", grants: [member("owner")] } };
    const d = decide(owner, "approve", prodPay);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/API tokens never approve rollouts/);
    expect(decide(owner, "people", null).allowed).toBe(false);
    expect(decide(owner, "clusters", null).allowed).toBe(false);
    // Legacy keeps the rest of what the creator can do.
    expect(decide(owner, "settings", null).allowed).toBe(true);
  });

  test("levels", () => {
    expect(decide(token("read"), "read", prodPay).allowed).toBe(true);
    expect(decide(token("read"), "plan", prodPay).reason).toMatch(/access Read, which doesn't include/);
    expect(decide(token("plan"), "plan", prodPay).allowed).toBe(true);
    expect(decide(token("plan"), "deliver", prodPay).allowed).toBe(false);
    expect(decide(token("deliver"), "deliver", prodPay).allowed).toBe(true);
    expect(decide(token("publish"), "author", null).allowed).toBe(true);
    expect(decide(token("publish"), "plan", prodPay).allowed).toBe(false);
  });

  test("scope limits the token", () => {
    const t = token("deliver", { environment: "staging" });
    expect(decide(t, "deliver", staging).allowed).toBe(true);
    const d = decide(t, "deliver", prodPay);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/limited to staging clusters; prod-a is outside it/);
    // Organization actions need a whole-organization token.
    expect(decide(token("plan", { environment: "staging" }), "import", null).allowed).toBe(false);
  });

  test("a token can't exceed its creator at use: the creator's current grants bound it", () => {
    const viewerCreator = { kind: "token" as const, token: { name: "ci", level: "deliver" as const, scope: {} }, creator: { name: "Vic", grants: [member("viewer")] } };
    const d = decide(viewerCreator, "deliver", prodPay);
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/A token can't exceed its creator, and Vic can't/);
    const ok = decide(token("deliver"), "deliver", prodPay);
    expect(ok.reason).toMatch(/^Token ci \(Plan and deliver, the whole organization\) acts for Ann: organization role member grants Operator/);
  });

  test("a token can't exceed its creator at creation", () => {
    const scoped: Grant[] = [member("viewer"), team("payments", "operator", { environment: "staging" })];
    expect(tokenCreationProblem(scoped, { level: "read", scope: {} })).toBeNull();
    // A staging token: plan and deliver there (organization-wide imports aren't part of a scoped token).
    expect(tokenCreationProblem(scoped, { level: "deliver", scope: { environment: "staging" } })).toBeNull();
    expect(tokenCreationProblem(scoped, { level: "deliver", scope: { environment: "staging", labels: { team: "payments" } } })).toBeNull();
    expect(tokenCreationProblem(scoped, { level: "deliver", scope: { environment: "prod" } })).toMatch(/can't plan rollouts, adoptions and removals on all of prod clusters/);
    expect(tokenCreationProblem([member("member")], { level: "publish", scope: { environment: "prod" } })).toMatch(/whole organization/);
    expect(tokenCreationProblem(scoped, { level: "deliver", scope: {} })).toMatch(/can't exceed your access/);
    expect(tokenCreationProblem([member("member")], { level: "deliver", scope: {} })).toBeNull();
    expect(tokenCreationProblem([member("member")], { level: "publish", scope: {} })).toBeNull();
    expect(tokenCreationProblem([member("viewer")], { level: "publish", scope: {} })).toMatch(/can't exceed/);
    expect(tokenCreationProblem([member("owner")], { level: "legacy", scope: {} })).toMatch(/legacy/);
  });
});

describe("what a subject sees", () => {
  const all = [prodPay, prodOther, staging];
  test("owners, admins and unscoped roles see the whole organization (no filtering)", () => {
    for (const g of [member("owner"), member("admin"), member("member"), team("all", "viewer", {})]) {
      expect(seesWholeOrg(user([g]))).toBe(true);
      expect(visibleClusterIds(user([g]), all)).toBeNull();
    }
  });
  test("scoped grants see the union of their scopes", () => {
    expect(visibleClusterIds(user([team("stg", "viewer", { environment: "staging" })]), all)).toEqual(["c3"]);
    expect(visibleClusterIds(user([team("stg", "viewer", { environment: "staging" }), team("pay", "approver", { environment: "prod", labels: { team: "payments" } })]), all)).toEqual(["c1", "c3"]);
    expect(visibleClusterIds(user([]), all)).toEqual([]);
  });
  test("a token sees its scope intersected with its creator", () => {
    const tok = (scope: Grant["scope"], grants: Grant[]): Subject => ({ kind: "token", token: { name: "ci", level: "read", scope }, creator: { name: "Ann", grants } });
    expect(visibleClusterIds(tok({}, [member("owner")]), all)).toBeNull();
    expect(visibleClusterIds(tok({ environment: "staging" }, [member("owner")]), all)).toEqual(["c3"]);
    expect(visibleClusterIds(tok({}, [team("pay", "viewer", { labels: { team: "payments" } })]), all)).toEqual(["c1", "c3"]);
    expect(visibleClusterIds(tok({ environment: "prod" }, [team("pay", "viewer", { labels: { team: "payments" } })]), all)).toEqual(["c1"]);
    const legacy: Subject = { kind: "token", token: { name: "old", level: "legacy", scope: {} }, creator: { name: "Ann", grants: [team("stg", "viewer", { environment: "staging" })] } };
    expect(visibleClusterIds(legacy, all)).toEqual(["c3"]);
  });
});
