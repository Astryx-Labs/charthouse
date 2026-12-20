/**
 * The generated agent install's two unauthenticated-by-session endpoints: the bundle (a live one-time bootstrap
 * token of that cluster, nothing else) and the exchange (the bootstrap token for the agent token, once). The
 * domain is replaced by a fake that keeps single-use tokens in memory, so these run without a database; the
 * token rules themselves are covered against Postgres in packages/domain/src/agent-install.db.test.ts.
 */
import { describe, expect, mock, test } from "bun:test";

import type { Db } from "@charthouse/db";
import * as domain from "@charthouse/domain";

const CLUSTER = "11111111-1111-4111-8111-111111111111";
const live = new Set<string>();
const seen: { hubUrl: string; image: string; commandPublicKey: string | null }[] = [];

mock.module("@charthouse/domain", () => ({
  ...domain,
  agentInstall: {
    ...domain.agentInstall,
    installBundle: async (_db: Db, clusterId: string, token: string | undefined, deps: { hubUrl: string; image: string; commandPublicKey: string | null }) => {
      seen.push(deps);
      return clusterId === CLUSTER && token && live.has(token) ? { yaml: "kind: Namespace\n", clusterName: "k8s-prod" } : null;
    },
    exchangeBootstrapToken: async (_db: Db, token: string | undefined) => (token && live.delete(token) ? { clusterId: CLUSTER, organizationId: "o1", agentToken: "chagent_new" } : null),
  },
}));

const { createApp } = await import("./app");

function app() {
  return createApp({
    db: {} as Db,
    blobs: domain.memoryBlobStore(),
    auth: { handler: async () => Response.json({}), api: { getSession: async () => null } },
    invites: { get: async () => null, acceptAsNewUser: async () => [] },
    authOptions: { sso: false, signUp: false },
    trustedOrigins: [],
    checkDatabase: async () => {},
    agentInstall: { hubUrl: "https://charthouse.example.com", internalHubUrl: "http://charthouse-api.charthouse.svc.cluster.local:3001", image: "ghcr.io/astryx-labs/charthouse:v0.5.0-agent" },
  });
}

describe("GET /api/agent/install/:clusterId.yaml", () => {
  test("only with a live bootstrap token of that cluster; no session needed, none accepted instead", async () => {
    live.add("chboot_a");
    const a = app();
    const ok = await a.request(`/api/agent/install/${CLUSTER}.yaml?token=chboot_a`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("application/yaml");
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(await ok.text()).toBe("kind: Namespace\n");
    expect(seen.at(-1)).toMatchObject({ hubUrl: "https://charthouse.example.com", image: "ghcr.io/astryx-labs/charthouse:v0.5.0-agent" });

    expect((await a.request(`/api/agent/install/${CLUSTER}.yaml`)).status).toBe(401);
    expect((await a.request(`/api/agent/install/${CLUSTER}.yaml?token=chboot_wrong`)).status).toBe(401);
    expect((await a.request("/api/agent/install/not-a-uuid.yaml?token=chboot_a")).status).toBe(401);
    expect((await a.request(`/api/agent/install/22222222-2222-4222-8222-222222222222.yaml?token=chboot_a`)).status).toBe(401);
  });
});

describe("POST /api/agent/bootstrap", () => {
  test("exchanges a bootstrap token once; a reused token is refused, and so is the bundle with it", async () => {
    live.add("chboot_b");
    const a = app();
    const first = await a.request("/api/agent/bootstrap", { method: "POST", headers: { authorization: "Bearer chboot_b" } });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ token: "chagent_new", clusterId: CLUSTER });
    const again = await a.request("/api/agent/bootstrap", { method: "POST", headers: { authorization: "Bearer chboot_b" } });
    expect(again.status).toBe(401);
    expect((await a.request(`/api/agent/install/${CLUSTER}.yaml?token=chboot_b`)).status).toBe(401);
    expect((await a.request("/api/agent/bootstrap", { method: "POST" })).status).toBe(401);
  });
});
