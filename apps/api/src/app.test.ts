import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { schema, type Db } from "@charthouse/db";
import { memoryBlobStore, setupCode } from "@charthouse/domain";

import { clientIp, createApp, crossSiteWrite, type AppOptions } from "./app";
import { AUTH_RATE_LIMIT, CLIENT_IP_HEADER, InviteError, ssoProvider, type AuthLike, type InviteService } from "./auth";
import { createMetrics } from "./metrics";
import { SetupOwnerError, type SetupOwnerService } from "./setup-owner";

// No database: health/readiness don't touch it unless asked; RPC tests stop at the session guard.
const fakeDb = {} as Db;

type FakeSession = Awaited<ReturnType<AuthLike["api"]["getSession"]>>;
function fakeAuth(session: FakeSession = null): AuthLike & { seen: string[]; ips: (string | null)[] } {
  const seen: string[] = [];
  const ips: (string | null)[] = [];
  return {
    seen,
    ips,
    handler: async (req) => {
      seen.push(new URL(req.url).pathname);
      ips.push(req.headers.get(CLIENT_IP_HEADER));
      return Response.json({ ok: true });
    },
    api: { getSession: async () => session },
  };
}

const invitation = { id: "inv1", organizationName: "Platform", email: "new@example.com", role: "member", status: "pending" as const, accountExists: false };
function fakeInvites(): InviteService & { accepted: { id: string; name: string }[] } {
  const accepted: { id: string; name: string }[] = [];
  return {
    accepted,
    get: async (id) => (id === "inv1" ? invitation : null),
    acceptAsNewUser: async (id, input) => {
      if (id !== "inv1") throw new InviteError("Invitation not found", 404);
      if (input.password.length < 12) throw new InviteError("Use a password of at least 12 characters", 400);
      accepted.push({ id, name: input.name });
      return ["better-auth.session_token=abc; Path=/; HttpOnly; SameSite=Lax"];
    },
  };
}

function app(overrides: Partial<AppOptions> = {}) {
  return createApp({
    db: fakeDb,
    blobs: memoryBlobStore(),
    auth: fakeAuth(),
    invites: fakeInvites(),
    authOptions: { sso: false, signUp: false },
    trustedOrigins: [],
    checkDatabase: async () => {},
    ...overrides,
  });
}

const rpc = (a: ReturnType<typeof app>) =>
  a.request("/api/rpc/charts/list", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: {} }) });


/**
 * A fake database in which the caller is a member with `role` (null: not a member) and nothing else exists:
 * enough for the session check and the access checks (core/access) before any procedure runs.
 */
function memberDb(role: string | null): Db {
  const rows = (table: unknown) => (table === schema.member && role ? [{ id: "m1", role, name: "A", email: "a@example.com" }] : []);
  const query = (table: unknown) => {
    const q: Record<string, unknown> = {};
    for (const k of ["innerJoin", "leftJoin", "where", "orderBy", "limit"]) q[k] = () => q;
    q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(rows(table)).then(res, rej);
    return q;
  };
  return { select: () => ({ from: (t: unknown) => query(t) }) } as unknown as Db;
}

describe("health and readiness", () => {
  test("/health is always ok", async () => {
    expect((await app().request("/health")).status).toBe(200);
  });

  test("/ready reflects the database and draining", async () => {
    let up = true;
    let draining = false;
    const a = app({
      checkDatabase: async () => {
        if (!up) throw new Error("down");
      },
      isDraining: () => draining,
    });
    expect((await a.request("/ready")).status).toBe(200);
    up = false;
    expect((await a.request("/ready")).status).toBe(503);
    up = true;
    draining = true;
    expect((await a.request("/ready")).status).toBe(503);
  });

  test("unknown RPC paths 404", async () => {
    expect((await app().request("/api/rpc/nope", { method: "POST" })).status).toBe(404);
  });
});

describe("auth", () => {
  test("/api/auth/* goes to Better Auth", async () => {
    const auth = fakeAuth();
    const res = await app({ auth }).request("/api/auth/get-session");
    expect(res.status).toBe(200);
    expect(auth.seen).toEqual(["/api/auth/get-session"]);
  });

  test("/api/auth-options says which sign-in methods are on", async () => {
    expect(await (await app({ authOptions: { sso: true, signUp: false } }).request("/api/auth-options")).json()).toEqual({ sso: true, signUp: false });
  });

  test("RPC without a session is 401", async () => {
    expect((await rpc(app())).status).toBe(401);
  });

  test("RPC for a user outside any organization is 403", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: null } });
    expect((await rpc(app({ auth }))).status).toBe(403);
  });

  test("RPC with a stale active organization (no longer a member) is 403", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const noMembership = memberDb(null);
    expect((await rpc(app({ auth, db: noMembership }))).status).toBe(403);
  });

  test("Helm repo, Git and OCI imports need owner or admin (a member is 403 before anything is fetched or a secret is read)", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asMember = memberDb("member");
    const touched: string[] = [];
    const sources = {
      readSecret: async (ref: string) => (touched.push(`secret:${ref}`), null),
      fetch: async (url: string) => (touched.push(url), new Response("nope", { status: 500 })),
    };
    const a = app({ auth, db: asMember, sources });
    const call = (path: string, json: unknown) => a.request(`/api/rpc/charts/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json }) });
    for (const [path, input] of [
      ["importFromRepo", { repoUrl: "https://charts.example.com", chart: "demo" }],
      ["importFromRepo", { repoUrl: "https://charts.example.com", chart: "demo", credentialsRef: "acme-charts" }],
      ["importFromGit", { repoUrl: "https://github.com/acme/charts", ref: "main", path: "charts/demo" }],
      ["importFromGit", { repoUrl: "https://github.com/acme/charts", ref: "main", path: "", auth: "token", credentialsRef: "acme-git" }],
      ["importFromOci", { ref: "oci://ghcr.io/acme/demo" }],
      ["ociVersions", { ref: "oci://ghcr.io/acme/demo" }],
    ] as const) {
      const res = await call(path, input);
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/Needs (Admin|Operator) \(or /);
    }
    expect(touched).toEqual([]);
  });

  test("a source secret name must be a Kubernetes secret name (refused by the contract)", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asOwner = memberDb("owner");
    const res = await app({ auth, db: asOwner }).request("/api/rpc/charts/importFromGit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { repoUrl: "https://github.com/acme/charts", ref: "main", credentialsRef: "../../etc" } }),
    });
    expect(res.status).toBe(400);
  });

  test("search and the cluster-scoped security reads need a session; a cluster id that isn't a UUID is refused before any query", async () => {
    const post = (a: ReturnType<typeof app>, path: string, json: unknown) => a.request(`/api/rpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json }) });
    for (const [path, input] of [
      ["search/query", { query: "cilium" }],
      ["security/images", { clusterId: "00000000-0000-4000-8000-000000000000" }],
      ["security/fleet", { clusterId: "00000000-0000-4000-8000-000000000000" }],
    ] as const) {
      expect((await post(app(), path, input)).status).toBe(401);
    }
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asMember = memberDb("member");
    const a = app({ auth, db: asMember });
    expect((await post(a, "security/images", { clusterId: "prod; drop table" })).status).toBe(400);
    expect((await post(a, "security/fleet", { clusterId: "../other-org" })).status).toBe(400);
    expect((await post(a, "search/query", { query: "x".repeat(101) })).status).toBe(400);
  });

  test("list pages and saved views need a session; malformed filters and page ids are refused before any query", async () => {
    const post = (a: ReturnType<typeof app>, path: string, json: unknown) => a.request(`/api/rpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json }) });
    for (const [path, input] of [
      ["charts/browse", {}],
      ["crds/browse", {}],
      ["rollouts/browse", {}],
      ["views/list", { page: "vulnerabilities" }],
      ["views/create", { page: "issues", name: "Mine", query: "mine=1" }],
      ["views/setDefault", { page: "issues", id: null }],
    ] as const) {
      expect((await post(app(), path, input)).status).toBe(401);
    }
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asMember = memberDb("member");
    const a = app({ auth, db: asMember });
    expect((await post(a, "views/list", { page: "settings" })).status).toBe(400);
    expect((await post(a, "views/create", { page: "issues", name: "", query: "" })).status).toBe(400);
    expect((await post(a, "views/delete", { id: "not-a-uuid" })).status).toBe(400);
    // Facet keys are short lowercase names; values are bounded.
    expect((await post(a, "charts/browse", { filter: { facets: { "Bad Key": { op: "any", values: ["x"] } } } })).status).toBe(400);
    expect((await post(a, "security/fleet", { filter: { facets: { chart: { op: "some", values: ["x"] } } } })).status).toBe(400);
    expect((await post(a, "issues/list", { filter: { facets: { kind: { op: "any", values: Array.from({ length: 51 }, (_, i) => `v${i}`) } } } })).status).toBe(400);
  });

  test("cluster edits, deregistration and chart archive/delete need owner or admin (a member is 403)", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asMember = memberDb("member");
    const a = app({ auth, db: asMember });
    const id = "00000000-0000-4000-8000-000000000001";
    for (const [path, input] of [
      ["clusters/update", { id, region: "eu-west-1", removeLabels: ["team"] }],
      ["clusters/update", { id, driver: "helm" }],
      ["clusters/deregister", { id, confirmName: "prod" }],
      ["charts/archive", { id, archived: true }],
      ["charts/delete", { id, confirmName: "web" }],
    ] as const) {
      const res = await a.request(`/api/rpc/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: input }) });
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/Needs (Admin|Operator) \(or /);
    }
  });

  test("keep current: reads need a session; saving a policy and handing images over need Admin or Owner, planning now Operator (a viewer is 403); bad input is refused first", async () => {
    const post = (a: ReturnType<typeof app>, path: string, json: unknown) => a.request(`/api/rpc/keepCurrent/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json }) });
    const chartId = "00000000-0000-4000-8000-000000000001";
    const release = { clusterId: "00000000-0000-4000-8000-000000000002", namespace: "web", name: "web", managedBy: "flux" };
    expect((await post(app(), "list", undefined)).status).toBe(401);
    expect((await post(app(), "save", { chartId, environment: "prod", mode: "auto", follow: "minor" })).status).toBe(401);
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    // Planning is Operator work (today's members); a Viewer may not plan, and saving or handing over is Admin work.
    const asMember = memberDb("viewer");
    const member = app({ auth, db: asMember });
    for (const [path, input] of [
      ["save", { chartId, environment: "prod", mode: "auto", follow: "minor" }],
      ["planNow", { chartId, environment: "prod" }],
      ["handOverImages", { ...release, handOver: true }],
    ] as const) {
      const res = await post(member, path, input);
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/Needs (Admin|Operator) \(or /);
    }
    const asOwner = memberDb("owner");
    const owner = app({ auth, db: asOwner });
    expect((await post(owner, "save", { chartId, environment: "prod", mode: "always", follow: "minor" })).status).toBe(400);
    expect((await post(owner, "save", { chartId, environment: "Prod Env", mode: "auto", follow: "minor" })).status).toBe(400);
    expect((await post(owner, "save", { chartId: "not-a-uuid", environment: "prod", mode: "auto", follow: "minor" })).status).toBe(400);
    expect((await post(owner, "handOverImages", { ...release, clusterId: "../x", handOver: true })).status).toBe(400);
  });

  test("planning a rollback needs a session; saving one needs Operator, Admin or Owner (a viewer is 403); bad input is refused first", async () => {
    const post = (a: ReturnType<typeof app>, path: string, json: unknown) => a.request(`/api/rpc/rollouts/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json }) });
    expect((await post(app(), "planRollback", { ref: "R-0001" })).status).toBe(401);
    expect((await post(app(), "createRollback", { ref: "R-0001" })).status).toBe(401);
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asMember = memberDb("viewer");
    const a = app({ auth, db: asMember });
    const res = await post(a, "createRollback", { ref: "R-0001", clusterIds: ["00000000-0000-4000-8000-000000000001"] });
    expect(res.status).toBe(403);
    expect(await res.text()).toMatch(/Needs (Admin|Operator) \(or /);
    expect((await post(a, "createRollback", { ref: "R-0001", clusterIds: ["not-a-uuid"] })).status).toBe(400);
    expect((await post(a, "planRollback", { ref: "R-00000000000000001" })).status).toBe(400);
  });

  test("notification channels (email included) are managed by owners and admins; SMTP status shows no credentials", async () => {
    const post = (a: ReturnType<typeof app>, path: string, json: unknown) => a.request(`/api/rpc/notifications/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json }) });
    const id = "00000000-0000-4000-8000-000000000001";
    const email = { name: "ops", kind: "email", recipients: ["ops@example.com"], events: ["agent.offline"], enabled: true };
    // No session: 401, for reads too.
    expect((await post(app(), "smtp", {})).status).toBe(401);
    expect((await post(app(), "saveChannel", email)).status).toBe(401);

    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asMember = memberDb("member");
    const sent: unknown[] = [];
    const mailer = { from: "Charthouse <charthouse@example.com>", host: "smtp.example.com", send: async (m: unknown) => void sent.push(m) };
    const a = app({ auth, db: asMember, notify: { resolveSecret: async () => null, publicUrl: "http://localhost:3000", mailer } });
    for (const [path, input] of [
      ["saveChannel", email],
      ["saveChannel", { ...email, id }],
      ["deleteChannel", { id }],
      ["test", { id }],
    ] as const) {
      const res = await post(a, path, input);
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/Needs (Admin|Operator) \(or /);
    }
    expect(sent).toEqual([]);
    const res = await post(a, "smtp", {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as { json: unknown }).json).toEqual({ configured: true, from: "Charthouse <charthouse@example.com>", host: "smtp.example.com" });
    const off = await post(app({ auth, db: asMember }), "smtp", {});
    expect(((await off.json()) as { json: unknown }).json).toEqual({ configured: false, from: null, host: null });
  });

  test("clusters.update validates labels before anything runs", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const asOwner = memberDb("owner");
    const res = await app({ auth, db: asOwner }).request("/api/rpc/clusters/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { id: "00000000-0000-4000-8000-000000000001", setLabels: { "bad key!": "x" } } }),
    });
    expect(res.status).toBe(400);
  });

  test("a bad API token is 401 and never falls back to the cookie session", async () => {
    const auth = fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: "org1" } });
    const res = await app({ auth }).request("/api/rpc/charts/list", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer chk_not-a-real-token" },
      body: JSON.stringify({ json: {} }),
    });
    expect(res.status).toBe(401);
  });

  test("archive download needs a session too", async () => {
    expect((await app().request("/api/charts/versions/00000000-0000-4000-8000-000000000001/archive")).status).toBe(401);
  });

  test("invitation lookup is public and 404s for unknown ids", async () => {
    const a = app();
    expect(await (await a.request("/api/auth/invitations/inv1")).json()).toMatchObject({ organizationName: "Platform", email: "new@example.com" });
    expect((await a.request("/api/auth/invitations/nope")).status).toBe(404);
  });

  test("accepting needs a trusted origin, then signs the new user in", async () => {
    const invites = fakeInvites();
    const a = app({ invites, trustedOrigins: ["http://localhost:3000"] });
    const accept = (origin: string | null, body: unknown) =>
      a.request("/api/auth/invitations/inv1/accept", {
        method: "POST",
        headers: { "content-type": "application/json", ...(origin ? { origin } : {}) },
        body: JSON.stringify(body),
      });

    expect((await accept(null, { name: "N", password: "long-enough-pass" })).status).toBe(403);
    expect((await accept("http://evil.example", { name: "N", password: "long-enough-pass" })).status).toBe(403);
    expect((await accept("http://localhost:3000", { name: "N", password: "short" })).status).toBe(400);
    expect((await accept("http://localhost:3000", { name: 1 })).status).toBe(400);

    const ok = await accept("http://localhost:3000", { name: "New Person", password: "long-enough-pass" });
    expect(ok.status).toBe(200);
    expect(ok.headers.getSetCookie()[0]).toContain("better-auth.session_token=abc");
    expect(invites.accepted).toEqual([{ id: "inv1", name: "New Person" }]);
  });

  test("archive download rejects ids that aren't UUIDs before anything else", async () => {
    expect((await app().request("/api/charts/versions/not-a-uuid/archive")).status).toBe(404);
  });
});

describe("agent preflight", () => {
  test("needs an agent token, not a session", async () => {
    const a = app({ auth: fakeAuth({ session: { id: "s" }, user: { id: "u", name: "U", email: "u@example.com" } } as unknown as FakeSession) });
    expect((await a.request("/api/agent/preflight")).status).toBe(401);
    expect((await a.request("/api/agent/preflight", { headers: { authorization: "Bearer not-an-agent-token" } })).status).toBe(401);
    const post = await a.request("/api/agent/preflight", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ results: [] }) });
    expect(post.status).toBe(401);
  });
});

describe("agent commands", () => {
  test("every direct-delivery endpoint needs an agent token, not a session", async () => {
    const a = app({ auth: fakeAuth({ session: { id: "s" }, user: { id: "u", name: "U", email: "u@example.com" } } as unknown as FakeSession) });
    const id = "11111111-1111-4111-8111-111111111111";
    expect((await a.request("/api/agent/commands")).status).toBe(401);
    expect((await a.request(`/api/agent/commands/${id}/archive`)).status).toBe(401);
    expect((await a.request(`/api/agent/commands/${id}/result`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await a.request(`/api/agent/commands/${id}/progress`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await a.request("/api/agent/capabilities", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer nope" }, body: "{}" })).status).toBe(401);
  });
});

describe("image watch webhook", () => {
  const WATCH = "6f1c1d7e-3b7a-4c55-9a51-0d6a8c1e2f30";
  const token = "chw_test-token";
  /** Just enough database: the watch's token hash, and an advisory lock someone else holds (so the check is a no-op). */
  function hookDb() {
    const hash = createHash("sha256").update(token).digest("hex");
    const reserved = Object.assign(async () => [{ got: false }], { release() {} });
    return {
      select: () => {
        const rows = { where: async () => [{ hash, enabled: true, id: WATCH, organizationId: "org1" }] };
        return { from: () => ({ ...rows, innerJoin: () => rows }) };
      },
      $client: { reserve: async () => reserved },
    } as unknown as Db;
  }
  const hook = (a: ReturnType<typeof app>, id: string, t?: string) => a.request(`/api/hooks/images/${id}`, { method: "POST", headers: t ? { "x-charthouse-token": t } : {}, body: "{}" });

  test("needs the watch's token; no session involved", async () => {
    const a = app({ db: hookDb() });
    expect((await hook(a, WATCH)).status).toBe(401);
    expect((await hook(a, WATCH, "chw_wrong")).status).toBe(401);
    expect((await hook(a, "not-a-uuid", token)).status).toBe(401);
  });

  test("accepts, then rate-limits to one check per 30 s per watch", async () => {
    const a = app({ db: hookDb() });
    expect((await hook(a, WATCH, token)).status).toBe(202);
    expect((await hook(a, WATCH, token)).status).toBe(429);
  });
});

describe("first-run setup", () => {
  /** An install with no user yet whose code is CHS-RIGHT; the owner can be created once. */
  function fakeSetup(): SetupOwnerService & { created: string[] } {
    const created: string[] = [];
    return {
      created,
      needsOwner: async () => created.length === 0,
      createOwner: async (input) => {
        if (created.length) throw new SetupOwnerError("This Charthouse already has an owner.", 409);
        if (input.code !== "CHS-RIGHT") throw new SetupOwnerError("That setup code doesn't match.", 403);
        created.push(input.email);
        return ["better-auth.session_token=first; Path=/; HttpOnly; SameSite=Lax"];
      },
    };
  }
  const owner = { name: "Owner", email: "owner@example.com", password: "long-enough-pass", organization: "Platform" };
  const post = (a: ReturnType<typeof app>, body: unknown, headers: Record<string, string> = {}) =>
    a.request("/api/auth/setup/owner", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", ...headers }, body: JSON.stringify(body) });

  test("the status reveals only whether an owner is needed", async () => {
    const a = app({ setupOwner: fakeSetup(), trustedOrigins: ["http://localhost:3000"] });
    expect(await (await a.request("/api/auth/setup/status")).json()).toEqual({ needsOwner: true });
    expect(await (await app().request("/api/auth/setup/status")).json()).toEqual({ needsOwner: false });
  });

  test("wrong code refused, right code signs the owner in, then always refused", async () => {
    const setupOwner = fakeSetup();
    const a = app({ setupOwner, trustedOrigins: ["http://localhost:3000"] });
    expect((await post(a, { ...owner, code: "CHS-WRONG" })).status).toBe(403);
    expect((await post(a, { ...owner, code: "CHS-RIGHT" }, { origin: "http://evil.example" })).status).toBe(403);
    const ok = await post(a, { ...owner, code: "CHS-RIGHT" });
    expect(ok.status).toBe(200);
    expect(ok.headers.getSetCookie()[0]).toContain("session_token=first");
    expect((await post(a, { ...owner, code: "CHS-RIGHT" })).status).toBe(409);
    expect(await (await a.request("/api/auth/setup/status")).json()).toEqual({ needsOwner: false });
    expect(setupOwner.created).toEqual(["owner@example.com"]);
  });

  test("attempts are rate-limited per client", async () => {
    const a = app({ setupOwner: fakeSetup(), trustedOrigins: ["http://localhost:3000"], setupRateLimiter: new setupCode.SetupRateLimiter({ perClient: 2, total: 100, windowMs: 60_000 }) });
    const from = { "x-forwarded-for": "10.0.0.9" };
    expect((await post(a, { ...owner, code: "CHS-WRONG" }, from)).status).toBe(403);
    expect((await post(a, { ...owner, code: "CHS-WRONG" }, from)).status).toBe(403);
    expect((await post(a, { ...owner, code: "CHS-RIGHT" }, from)).status).toBe(429);
    // Another client still gets through.
    expect((await post(a, { ...owner, code: "CHS-RIGHT" }, { "x-forwarded-for": "10.0.0.10" })).status).toBe(200);
  });

  test("without a setup service (an owner exists), creating one is refused", async () => {
    expect((await post(app({ trustedOrigins: ["http://localhost:3000"] }), { ...owner, code: "CHS-RIGHT" })).status).toBe(409);
  });
});

describe("client address (rate limits, audit context)", () => {
  const req = (headers: Record<string, string>) => new Request("http://api/x", { headers });

  test("the entry the trusted proxies appended, counted from the right; the client's own entries are ignored", () => {
    expect(clientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }))).toBe("203.0.113.7");
    expect(clientIp(req({ "x-forwarded-for": "6.6.6.6, 203.0.113.7, 10.0.0.2" }), 2)).toBe("203.0.113.7");
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
  });

  test("fewer entries than proxies: the leftmost; none: X-Real-IP, else nothing", () => {
    expect(clientIp(req({ "x-forwarded-for": "203.0.113.7" }), 2)).toBe("203.0.113.7");
    expect(clientIp(req({ "x-real-ip": "203.0.113.8" }))).toBe("203.0.113.8");
    expect(clientIp(req({}))).toBeNull();
  });

  test("Better Auth gets the resolved address in its own header, never one the client sent", async () => {
    const auth = fakeAuth();
    const a = app({ auth });
    await a.request("/api/auth/sign-in/email", { method: "POST", headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.7", [CLIENT_IP_HEADER]: "1.1.1.1" }, body: "{}" });
    await a.request("/api/auth/get-session", { headers: { [CLIENT_IP_HEADER]: "1.1.1.1" } });
    expect(auth.ips).toEqual(["203.0.113.7", null]);
  });

  test("the setup-code limiter can't be dodged by rotating a spoofed leftmost entry", async () => {
    const setupOwner: SetupOwnerService = {
      needsOwner: async () => true,
      createOwner: async () => {
        throw new SetupOwnerError("That setup code doesn't match.", 403);
      },
    };
    const a = app({ setupOwner, trustedOrigins: ["http://localhost:3000"], setupRateLimiter: new setupCode.SetupRateLimiter({ perClient: 2, total: 100, windowMs: 60_000 }) });
    const post = (spoof: string) =>
      a.request("/api/auth/setup/owner", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": `${spoof}, 203.0.113.7` }, body: JSON.stringify({ code: "CHS-WRONG" }) });
    expect((await post("1.1.1.1")).status).toBe(403);
    expect((await post("2.2.2.2")).status).toBe(403);
    expect((await post("3.3.3.3")).status).toBe(429);
  });

  test("sign-in has a strict explicit limit", () => {
    expect(AUTH_RATE_LIMIT.enabled).toBe(true);
    expect(AUTH_RATE_LIMIT.customRules["/sign-in/email"].max).toBeLessThanOrEqual(5);
    // Invitations (each may send an email) are limited per address too, on top of the per-organization limit.
    expect(AUTH_RATE_LIMIT.customRules["/organization/invite-member"].max).toBeLessThanOrEqual(10);
  });
});

describe("SSO never creates accounts", () => {
  test("the provider refuses sign-up outright (not just implicit sign-up, which the browser can override)", () => {
    const p = ssoProvider({ discoveryUrl: "https://idp.example/.well-known/openid-configuration", clientId: "c", clientSecret: "s" });
    expect(p.disableSignUp).toBe(true);
    expect(p.disableImplicitSignUp).toBe(true);
  });
});

describe("CSRF guard on cookie-authenticated writes", () => {
  const TRUSTED = "http://localhost:3000";
  const signedIn = () => fakeAuth({ user: { id: "u1", email: "a@example.com", name: "A" }, session: { activeOrganizationId: null } });
  const call = (a: ReturnType<typeof app>, path: string, headers: Record<string, string>) =>
    a.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ json: {} }) });

  test("a cookie request from another origin, an opaque origin, or with no origin at all is 403 on /api/rpc and /api/v1", async () => {
    const a = app({ auth: signedIn(), trustedOrigins: [TRUSTED] });
    for (const path of ["/api/rpc/charts/list", "/api/v1/charts/list"]) {
      for (const h of [{ origin: "http://evil.example" }, { origin: "null" }, {}, { referer: "http://evil.example/page" }, { referer: "not a url" }] as Record<string, string>[]) {
        const res = await call(a, path, { cookie: "better-auth.session_token=abc", ...h });
        expect([path, h, res.status]).toEqual([path, h, 403]);
        expect(await res.text()).toContain("Invalid origin");
      }
    }
  });

  test("the trusted origin (or a Referer on it) gets through to the session check", async () => {
    const a = app({ auth: signedIn(), trustedOrigins: [TRUSTED] });
    // Past the guard: the signed-in user has no organization, so the RPC answers 403 with its own message.
    for (const h of [{ origin: TRUSTED }, { referer: `${TRUSTED}/charts` }] as Record<string, string>[]) {
      const res = await call(a, "/api/rpc/charts/list", { cookie: "better-auth.session_token=abc", ...h });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("not a member of an organization");
    }
  });

  test("API tokens and cookie-less requests aren't cookie-authenticated: no origin needed", async () => {
    const a = app({ auth: signedIn(), trustedOrigins: [TRUSTED] });
    // A bad token is 401 from the session check, not 403 from the guard, even with a stray cookie.
    expect((await call(a, "/api/rpc/charts/list", { authorization: "Bearer chk_not-a-real-token", cookie: "x=y", origin: "http://evil.example" })).status).toBe(401);
    expect((await call(app({ trustedOrigins: [TRUSTED] }), "/api/rpc/charts/list", {})).status).toBe(401);
  });

  test("safe methods are left alone; a non-Charthouse bearer doesn't exempt a cookie", () => {
    expect(crossSiteWrite(new Request("http://api/api/stream", { headers: { cookie: "a=b", origin: "http://evil.example" } }), [TRUSTED])).toBe(false);
    expect(crossSiteWrite(new Request("http://api/x", { method: "HEAD", headers: { cookie: "a=b" } }), [TRUSTED])).toBe(false);
    expect(crossSiteWrite(new Request("http://api/x", { method: "POST", headers: { cookie: "a=b", authorization: "Bearer something-else" } }), [TRUSTED])).toBe(true);
  });
});

describe("/metrics", () => {
  const token = "m".repeat(40);
  test("404 without METRICS_TOKEN, 401 with a wrong token", async () => {
    expect((await app().request("/metrics")).status).toBe(404);
    const a = app({ metrics: { token, registry: createMetrics() } });
    expect((await a.request("/metrics")).status).toBe(401);
    expect((await a.request("/metrics", { headers: { authorization: "Bearer nope" } })).status).toBe(401);
  });

  test("with the token: request counts by route group, database gauges collected on scrape", async () => {
    const registry = createMetrics();
    let collected = 0;
    const a = app({ metrics: { token, registry, collect: async () => void collected++ } });
    await a.request("/health");
    await rpc(a);
    const res = await a.request("/metrics", { headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain; version=0.0.4");
    const text = await res.text();
    expect(text).toContain('charthouse_http_requests_total{group="probe",method="GET",status="200"} 1');
    expect(text).toContain('charthouse_http_requests_total{group="rpc",method="POST",status="401"} 1');
    expect(collected).toBe(1);
  });

  test("agent reports beyond the concurrency cap get 429 with Retry-After, and the slot frees up", async () => {
    const registry = createMetrics();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // authenticateAgent's lookup waits on the gate, so the first report holds its slot.
    const slowDb = { select: () => ({ from: () => ({ where: async () => (await gate, []) }) }) } as unknown as Db;
    const a = app({ db: slowDb, metrics: { token, registry }, agentReportConcurrency: 1 });
    const post = () => a.request("/api/agent/report", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer chagent_${"x".repeat(43)}` }, body: "{}" });
    const first = post();
    await Bun.sleep(10);
    const busy = await post();
    expect(busy.status).toBe(429);
    const retry = Number(busy.headers.get("retry-after"));
    expect(retry).toBeGreaterThanOrEqual(5);
    expect(retry).toBeLessThanOrEqual(15);
    expect(registry.agentReports.get({ result: "busy" })).toBe(1);
    release();
    expect((await first).status).toBe(401);
    expect((await post()).status).toBe(401);
  });

  test("agent reports without a valid token are counted as unauthorized", async () => {
    const registry = createMetrics();
    const a = app({ metrics: { token, registry } });
    const res = await a.request("/api/agent/report", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(registry.agentReports.get({ result: "unauthorized" })).toBe(1);
  });
});
