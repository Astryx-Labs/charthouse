/**
 * GET /api/stream: 401 without a session, 403 outside an organization; with
 * one, the SSE preamble (retry, `connected`) as an unbuffered event stream,
 * signals for the caller's organization only (org A never hears org B), the
 * heartbeat, the per-user and per-process caps, the stream's lifetime, and
 * cleanup when the request ends.
 */
import { describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { memoryBlobStore } from "@charthouse/domain";
import { Hono } from "hono";

import { createApp } from "./app";
import type { AuthLike, InviteService, SessionInfo } from "./auth";
import { mountStream, type StreamDeps } from "./stream";

const SAM: SessionInfo = { userId: "user_sam", email: "sam@example.test", name: "Sam", organizationId: "org_a" };

function appWith(session: SessionInfo | null) {
  return createApp({
    db: {} as Db,
    blobs: memoryBlobStore(),
    auth: { handler: async () => new Response(null), api: { getSession: async () => null } } as AuthLike,
    resolveSession: async () => session,
    invites: {} as InviteService,
    authOptions: { sso: false, signUp: false },
    trustedOrigins: [],
    checkDatabase: async () => {},
  });
}

/** A bare app with the stream: `?as=<user>&org=<org>` picks the session. */
function streamApp(deps: Partial<StreamDeps> = {}) {
  const app = new Hono();
  let deliver: ((payload: string) => void) | null = null;
  let listened = 0;
  const streams = mountStream(app, {
    resolveSession: async (r) => {
      const q = new URL(r.url).searchParams;
      return { ...SAM, userId: q.get("as") ?? SAM.userId, organizationId: q.get("org") ?? SAM.organizationId };
    },
    listen: async (_channel, onMessage) => {
      listened += 1;
      deliver = onMessage;
    },
    heartbeatMs: 50,
    ...deps,
  });
  return { app, streams, deliver: (p: unknown) => deliver!(typeof p === "string" ? p : JSON.stringify(p)), listened: () => listened };
}

/** Read from an SSE body until `until` matches (or time runs out). */
async function readUntil(body: ReadableStream<Uint8Array>, until: (text: string) => boolean, ms = 2000) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  while (!until(text) && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
    if (!chunk || chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  reader.releaseLock();
  return text;
}

describe("GET /api/stream", () => {
  test("401 without a session, 403 outside an organization", async () => {
    expect((await appWith(null).request("http://localhost/api/stream")).status).toBe(401);
    expect((await appWith({ ...SAM, organizationId: null }).request("http://localhost/api/stream")).status).toBe(403);
  });

  test("greets with retry and connected, as an unbuffered event stream, and cleans up on abort", async () => {
    const app = appWith(SAM);
    const ac = new AbortController();
    const res = await app.request("http://localhost/api/stream", { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    const text = await readUntil(res.body!, (t) => t.includes('"connected"'));
    expect(text.startsWith("retry: 5000\n\n")).toBe(true);
    expect(text).toContain(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
    expect(app.streams.openCount()).toBe(1);
    ac.abort();
    await Bun.sleep(10);
    expect(app.streams.openCount()).toBe(0);
  });
});

describe("fan-out", () => {
  test("one LISTEN per process; a signal reaches only its organization's streams, without the org tag; the heartbeat pings", async () => {
    const { app, streams, deliver, listened } = streamApp();
    const a1 = await app.request("http://localhost/api/stream?as=sam&org=org_a");
    const a2 = await app.request("http://localhost/api/stream?as=alex&org=org_a");
    const b = await app.request("http://localhost/api/stream?as=bo&org=org_b");
    expect(listened()).toBe(1);
    await readUntil(a1.body!, (t) => t.includes("connected"));
    deliver({ org: "org_a", type: "rollout", ref: "R-0007", clusters: ["c1"] });
    deliver({ org: "org_b", type: "cluster", id: "secret-cluster-of-b" });
    deliver("not json");
    deliver({ type: "issues" }); // no organization: dropped
    const a1Text = await readUntil(a1.body!, (t) => t.includes("R-0007") && t.includes(": ping"));
    expect(a1Text).toContain(`data: ${JSON.stringify({ type: "rollout", ref: "R-0007", clusters: ["c1"] })}\n\n`);
    expect(a1Text).toContain(": ping\n\n");
    expect(a1Text).not.toContain("secret-cluster-of-b");
    expect(a1Text).not.toContain("org_a");
    expect(await readUntil(a2.body!, (t) => t.includes("R-0007"))).toContain("R-0007");
    const bText = await readUntil(b.body!, (t) => t.includes("secret-cluster-of-b") && t.includes(": ping"));
    expect(bText).toContain(`data: ${JSON.stringify({ type: "cluster", id: "secret-cluster-of-b" })}`);
    expect(bText).not.toContain("R-0007");
    expect(bText).not.toContain('"issues"');
    streams.closeAll();
    expect(streams.openCount()).toBe(0);
  });
});

describe("coalescing", () => {
  test("per organization: the first signal at once, the rest of the window de-duplicated and sent together when it ends", async () => {
    const { app, streams, deliver } = streamApp({ coalesceMs: 150, heartbeatMs: 10_000 });
    const a = await app.request("http://localhost/api/stream?as=sam&org=org_a");
    const b = await app.request("http://localhost/api/stream?as=bo&org=org_b");
    await readUntil(a.body!, (t) => t.includes("connected"));
    await readUntil(b.body!, (t) => t.includes("connected"));
    const started = Date.now();
    deliver({ org: "org_a", type: "cluster", id: "c1" });
    for (let i = 0; i < 20; i++) deliver({ org: "org_a", type: "cluster", id: "c2" });
    deliver({ org: "org_a", type: "rollout", ref: "R-1", clusters: ["c1"] });
    deliver({ org: "org_a", type: "rollout", ref: "R-1", clusters: ["c3"] });
    deliver({ org: "org_a", type: "issues" });
    // Another organization has its own window.
    deliver({ org: "org_b", type: "issues" });
    expect(await readUntil(b.body!, (t) => t.includes("issues"), 100)).toContain('"issues"');

    const first = await readUntil(a.body!, (t) => t.includes("c1"), 100);
    expect(first).toContain(JSON.stringify({ type: "cluster", id: "c1" }));
    expect(first).not.toContain("c2");
    const rest = await readUntil(a.body!, (t) => t.includes("issues"), 1000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(rest.match(/"c2"/g)?.length).toBe(1);
    expect(rest).toContain(JSON.stringify({ type: "rollout", ref: "R-1", clusters: ["c1", "c3"] }));
    expect(rest).toContain(JSON.stringify({ type: "issues" }));
    streams.closeAll();
  });
});

describe("caps and lifetime", () => {
  test("a user holds at most so many streams; closing one lets another in", async () => {
    const { app, streams } = streamApp({ maxUserStreams: 2 });
    expect((await app.request("http://localhost/api/stream")).status).toBe(200);
    expect((await app.request("http://localhost/api/stream")).status).toBe(200);
    const over = await app.request("http://localhost/api/stream");
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).toBe("30");
    // Someone else still gets in.
    expect((await app.request("http://localhost/api/stream?as=alex")).status).toBe(200);
    streams.closeAll();
    expect((await app.request("http://localhost/api/stream")).status).toBe(200);
    streams.closeAll();
  });

  test("the process holds at most so many streams in all", async () => {
    const { app, streams } = streamApp({ maxStreams: 2 });
    expect((await app.request("http://localhost/api/stream?as=a")).status).toBe(200);
    expect((await app.request("http://localhost/api/stream?as=b")).status).toBe(200);
    expect((await app.request("http://localhost/api/stream?as=c")).status).toBe(503);
    streams.closeAll();
    expect((await app.request("http://localhost/api/stream?as=c")).status).toBe(200);
    streams.closeAll();
  });

  test("a stream ends after its lifetime, so the browser reconnects and the session is checked again", async () => {
    const { app, streams } = streamApp({ maxStreamMs: 50, heartbeatMs: 10_000 });
    const res = await app.request("http://localhost/api/stream");
    expect(streams.openCount()).toBe(1);
    const reader = res.body!.getReader();
    let done = false;
    const deadline = Date.now() + 1000;
    while (!done && Date.now() < deadline) done = (await reader.read()).done;
    expect(done).toBe(true);
    expect(streams.openCount()).toBe(0);
  });
});
