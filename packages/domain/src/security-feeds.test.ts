import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";

import { gunzipLimited } from "./archive";
import { valuesImages } from "./scanning";
import { scanImage } from "./scanner-client";
import { fetchCapped } from "./security-feeds";

const fakeFetch = (body: string, headers: Record<string, string> = {}, status = 200) => (async () => new Response(body, { status, headers })) as unknown as typeof fetch;

describe("feed downloads", () => {
  test("size caps: declared and streamed", async () => {
    expect((await fetchCapped("https://feeds.test/kev.json", 10, fakeFetch("12345"))).byteLength).toBe(5);
    await expect(fetchCapped("https://feeds.test/kev.json", 10, fakeFetch("x", { "content-length": "999" }))).rejects.toThrow("larger than");
    await expect(fetchCapped("https://feeds.test/kev.json", 10, fakeFetch("x".repeat(50)))).rejects.toThrow("larger than");
    await expect(fetchCapped("https://feeds.test/kev.json", 10, fakeFetch("no", {}, 503))).rejects.toThrow("HTTP 503");
    await expect(fetchCapped("file:///etc/passwd", 10, fakeFetch(""))).rejects.toThrow("only http");
  });
  test("EPSS gunzip is bounded (no gzip bombs)", async () => {
    const bomb = gzipSync(Buffer.alloc(5 * 1024 * 1024));
    await expect(gunzipLimited(bomb, 1024 * 1024)).rejects.toThrow();
  });
});

describe("images from values.yaml (no renderer)", () => {
  test("image strings and repository/tag maps, appVersion as the default tag", () => {
    expect(valuesImages({ image: { registry: "ghcr.io", repository: "acme/api", tag: "" }, sidecar: { image: "busybox:1.36" }, templated: { image: "{{ .Values.x }}" } }, "1.4.0")).toEqual(["ghcr.io/acme/api:1.4.0", "busybox:1.36"]);
  });
});

describe("scanner client", () => {
  test("not configured, unreachable, and failures never throw", async () => {
    expect((await scanImage(null, { image: "x", auth: null })).status).toBe("not_configured");
    const down = { url: "http://scanner.test", token: "t".repeat(40), fetch: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch };
    expect(await scanImage(down, { image: "x", auth: null })).toMatchObject({ status: "failed", reason: "unavailable" });
    const busy = { ...down, fetch: fakeFetch(JSON.stringify({ error: "Scanner busy" }), {}, 503) };
    expect(await scanImage(busy, { image: "x", auth: null })).toMatchObject({ status: "failed", error: "scanner answered 503: Scanner busy" });
    const bad = { ...down, fetch: fakeFetch(JSON.stringify({ status: "failed", failure: "trivy", error: "UNAUTHORIZED" })) };
    expect(await scanImage(bad, { image: "x", auth: null })).toMatchObject({ status: "failed", reason: "image" });
  });
});
