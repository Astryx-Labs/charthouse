import { createHmac } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { backoffMs, checkChannelUrl, deliver, MAX_ATTEMPTS, signBody, slackPayload, webhookRequest, type NotifyDeps, type NotifyEvent } from "./notify";

const event: NotifyEvent = {
  type: "rollout.planned",
  title: "R-0004 planned: traefik → 39.0.0",
  text: "Planned for 3 clusters <prod> & more",
  link: "/rollouts/R-0004",
  facts: [{ label: "By", value: "Ada" }],
};

function fakeFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(status === 200 ? "ok" : "no_service", { status });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const deps = (f: typeof fetch, secret: { url: string; secret: string | null } | null = { url: "https://hooks.slack.com/services/T/B/x", secret: null }): NotifyDeps => ({
  resolveSecret: async () => secret,
  publicUrl: "https://charthouse.example.com",
  fetch: f,
});

describe("payloads", () => {
  test("Slack: escaped title and text, facts, and an absolute link", () => {
    const p = slackPayload(event, "https://charthouse.example.com");
    expect(p.text).toBe(event.title);
    const section = (p.blocks[0] as { text: { text: string } }).text.text;
    expect(section).toContain("*R-0004 planned: traefik → 39.0.0*");
    expect(section).toContain("&lt;prod&gt; &amp; more");
    expect(section).toContain("<https://charthouse.example.com/rollouts/R-0004|Open in Charthouse>");
    expect(JSON.stringify(p.blocks[1])).toContain("*By:* Ada");
  });

  test("webhook: signed over timestamp and body with the channel secret", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const req = webhookRequest(event, { deliveryId: "d1", secret: "s3cret", publicUrl: "https://charthouse.example.com", now });
    const ts = String(now.getTime() / 1000);
    expect(req.headers["x-charthouse-timestamp"]).toBe(ts);
    const expected = `sha256=${createHmac("sha256", "s3cret").update(`${ts}.${req.body}`).digest("hex")}`;
    expect(req.headers["x-charthouse-signature"]).toBe(expected);
    expect(signBody("s3cret", ts, req.body)).toBe(expected);
    expect(JSON.parse(req.body)).toMatchObject({ id: "d1", type: "rollout.planned", url: "https://charthouse.example.com/rollouts/R-0004" });
  });

  test("webhook without a secret: no signature header", () => {
    expect(webhookRequest(event, { deliveryId: "d1", secret: null, publicUrl: "https://x.example" }).headers["x-charthouse-signature"]).toBeUndefined();
  });

  test("channel URLs: https only (http for localhost)", () => {
    expect(checkChannelUrl("https://hooks.slack.com/x").host).toBe("hooks.slack.com");
    expect(checkChannelUrl("http://localhost:9000/hook").port).toBe("9000");
    expect(() => checkChannelUrl("http://hooks.example.com/x")).toThrow("https");
    expect(() => checkChannelUrl("file:///etc/passwd")).toThrow();
  });
});

describe("delivery", () => {
  test("Slack posts JSON to the secret's URL, without following redirects", async () => {
    const f = fakeFetch();
    await deliver({ kind: "slack", secretRef: "slack-alerts" }, event, "d1", deps(f.fn));
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe("https://hooks.slack.com/services/T/B/x");
    expect(f.calls[0]!.init.redirect).toBe("manual");
    expect(JSON.parse(String(f.calls[0]!.init.body)).text).toBe(event.title);
  });

  test("generic webhooks carry the event headers and signature", async () => {
    const f = fakeFetch();
    await deliver({ kind: "webhook", secretRef: "ci-hook" }, event, "d2", deps(f.fn, { url: "https://ci.example.com/hook", secret: "k" }));
    const headers = f.calls[0]!.init.headers as Record<string, string>;
    expect(headers["x-charthouse-event"]).toBe("rollout.planned");
    expect(headers["x-charthouse-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  test("non-2xx and missing secrets fail with a reason", async () => {
    const f = fakeFetch(404);
    await expect(deliver({ kind: "slack", secretRef: "s" }, event, "d", deps(f.fn))).rejects.toThrow("HTTP 404: no_service");
    await expect(deliver({ kind: "slack", secretRef: "s" }, event, "d", deps(f.fn, null))).rejects.toThrow("has no url");
  });

  test("backoff doubles from 30 s and gives up after 6 attempts", () => {
    expect([1, 2, 3, 4, 5].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    expect(backoffMs(20)).toBe(3_600_000);
    expect(MAX_ATTEMPTS).toBe(6);
  });
});
