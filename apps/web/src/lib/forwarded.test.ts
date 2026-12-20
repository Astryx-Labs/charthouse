import { describe, expect, test } from "bun:test";

import { forwardedFor, webOrigin } from "./forwarded";

describe("forwardedFor", () => {
  test("passes the ingress-built chain, so the client address stays rightmost", () => {
    expect(forwardedFor(new Headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.7" }))).toBe("6.6.6.6, 203.0.113.7");
  });

  test("appends the address the ingress saw (X-Real-IP) when it isn't already last", () => {
    expect(forwardedFor(new Headers({ "x-forwarded-for": "6.6.6.6", "x-real-ip": "203.0.113.7" }))).toBe("6.6.6.6, 203.0.113.7");
    expect(forwardedFor(new Headers({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "203.0.113.7" }))).toBe("203.0.113.7");
    expect(forwardedFor(new Headers({ "x-real-ip": "2001:db8::1" }))).toBe("2001:db8::1");
  });

  test("ignores a malformed X-Real-IP, and nothing gives nothing", () => {
    expect(forwardedFor(new Headers({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "evil, 1.2.3.4" }))).toBe("203.0.113.7");
    expect(forwardedFor(new Headers())).toBeNull();
  });
});

describe("webOrigin", () => {
  test("PUBLIC_URL wins", () => {
    expect(webOrigin(new Headers({ host: "other" }), "http://charthouse.internal.example/")).toBe("http://charthouse.internal.example");
  });

  test("otherwise the browser's Origin (server actions), then the forwarded host and scheme", () => {
    expect(webOrigin(new Headers({ origin: "http://localhost:3000", host: "x" }), "")).toBe("http://localhost:3000");
    expect(webOrigin(new Headers({ host: "charthouse.internal.example", "x-forwarded-proto": "http" }), "")).toBe("http://charthouse.internal.example");
    expect(webOrigin(new Headers({ host: "web:3000", "x-forwarded-host": "charthouse.example.com", "x-forwarded-proto": "https" }), "")).toBe("https://charthouse.example.com");
    expect(webOrigin(new Headers({ host: "localhost:3000" }), "")).toBe("http://localhost:3000");
    expect(webOrigin(new Headers(), "")).toBeNull();
  });
});
