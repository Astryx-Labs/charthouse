import { describe, expect, test } from "bun:test";

import { contract } from "@charthouse/contracts";
import type { Db } from "@charthouse/db";
import { memoryBlobStore } from "@charthouse/domain";

import { createApp } from "./app";
import type { AuthLike } from "./auth";
import { generateOpenApiSpec, SUMMARIES, TAGS } from "./openapi";

const noAuth: AuthLike = { handler: async () => new Response(null, { status: 404 }), api: { getSession: async () => null } };
const app = (overrides: Partial<Parameters<typeof createApp>[0]> = {}) =>
  createApp({
    db: {} as Db,
    blobs: memoryBlobStore(),
    auth: noAuth,
    invites: { get: async () => null, acceptAsNewUser: async () => [] },
    authOptions: { sso: false, signUp: false },
    trustedOrigins: [],
    checkDatabase: async () => {},
    ...overrides,
  });

type Op = { operationId: string; tags: string[]; summary: string; requestBody?: unknown };

describe("OpenAPI spec", () => {
  test("covers the contract, tagged by namespace", async () => {
    const spec = await generateOpenApiSpec();
    expect(spec.info.title).toBe("Charthouse API");
    expect(spec.servers).toEqual([{ url: "/api/v1" }]);
    for (const path of ["/charts/list", "/charts/importFromRepo", "/crds/diff", "/clusters/create", "/rollouts/plan", "/lifecycle/check", "/fleet/overview"]) {
      expect(spec.paths?.[path]).toBeDefined();
    }
    const op = (spec.paths?.["/rollouts/approve"] as { post: Op }).post;
    expect(op.operationId).toBe("rollouts.approve");
    expect(op.tags).toEqual(["rollouts"]);
    expect(op.summary).toContain("Approve");
    expect(op.requestBody).toBeDefined();

    const procedures = Object.entries(contract).flatMap(([ns, procs]) => Object.keys(procs).map((p) => `${ns}.${p}`));
    const ids = Object.values(spec.paths ?? {}).flatMap((item) => Object.values(item as Record<string, Op>).map((o) => o.operationId));
    expect(ids.sort()).toEqual(procedures.sort());
    // No stale summaries or tags for procedures that no longer exist.
    for (const id of Object.keys(SUMMARIES)) expect(procedures).toContain(id);
    for (const tag of Object.keys(TAGS)) expect(Object.keys(contract)).toContain(tag);
  });
});

describe("documentation and OpenAPI routes", () => {
  test("serves the spec and the Scalar reference", async () => {
    const spec = await app().request("/api/openapi.json");
    expect(spec.status).toBe(200);
    expect(((await spec.json()) as { openapi: string }).openapi).toMatch(/^3\./);
    const ref = await app().request("/api/reference");
    expect(ref.status).toBe(200);
    expect(await ref.text()).toContain("/api/openapi.json");
  });

  test("/api/v1 has the same session guard as /api/rpc", async () => {
    const call = (a: ReturnType<typeof app>) => a.request("/api/v1/charts/list", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect((await call(app())).status).toBe(401);
    const orgless = app({ resolveSession: async () => ({ userId: "u1", email: "a@example.com", name: "A", organizationId: null }) });
    expect((await call(orgless)).status).toBe(403);
    expect((await app().request("/api/v1/nope", { method: "POST" })).status).toBe(404);
  });

  test("resolveSession is used by every authenticated surface", async () => {
    const seen: string[] = [];
    const a = app({
      resolveSession: async (req) => {
        seen.push(new URL(req.url).pathname);
        return null;
      },
    });
    await a.request("/api/rpc/charts/list", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ json: {} }) });
    await a.request("/api/v1/charts/list", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await a.request("/api/charts/versions/00000000-0000-4000-8000-000000000000/archive");
    expect(seen).toEqual(["/api/rpc/charts/list", "/api/v1/charts/list", "/api/charts/versions/00000000-0000-4000-8000-000000000000/archive"]);
  });
});
