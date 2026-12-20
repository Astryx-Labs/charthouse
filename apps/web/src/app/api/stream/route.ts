import "server-only";

import { forwardedFor } from "@/lib/forwarded";

// A long-lived server-sent events connection: the Node runtime, never cached or prerendered.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FORWARD_REQUEST = ["cookie", "authorization", "user-agent"];

/**
 * Live updates, passed through to the API (GET /api/stream: Postgres
 * LISTEN/NOTIFY fanned out as server-sent events) with the caller's session
 * cookie. The API checks the session and organization itself.
 *
 * The web app fronts everything in production (the ingress sends all of
 * charthouse's paths here), so this must not buffer: the body streams
 * through as it arrives, `x-accel-buffering: no` keeps NGINX from holding
 * events back, and `no-transform` keeps Next's gzip compression off it.
 */
export async function GET(request: Request): Promise<Response> {
  // Mock mode has no API: 204 tells EventSource to stop (the pages simply don't update live).
  if (process.env.MOCK_API === "1") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  const base = (process.env.API_URL ?? "http://localhost:3001").replace(/\/+$/, "");
  const headers = new Headers({ accept: "text/event-stream" });
  for (const name of FORWARD_REQUEST) {
    const v = request.headers.get(name);
    if (v) headers.set(name, v);
  }
  const xff = forwardedFor(request.headers);
  if (xff) headers.set("x-forwarded-for", xff);
  let upstream: Response;
  try {
    // The browser closing the stream aborts the request, which ends the API's stream too.
    upstream = await fetch(`${base}/api/stream`, { headers, signal: request.signal, cache: "no-store" });
  } catch {
    return new Response("Unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "5" } });
  }
  if (!upstream.ok || !upstream.body) {
    // 401/403/429/503 pass through (EventSource stops on anything but 200 and retries on network errors).
    const status = [401, 403, 429].includes(upstream.status) ? upstream.status : 503;
    void upstream.body?.cancel();
    return new Response(upstream.statusText || "Unavailable", { status, headers: { "cache-control": "no-store" } });
  }
  return new Response(upstream.body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
