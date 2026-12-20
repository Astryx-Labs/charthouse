import "server-only";

import { forwardedFor } from "./forwarded";

/**
 * Pass a request through to the API unchanged, on the same path: the API's
 * documentation (/api/openapi.json, /api/reference) and its plain-JSON
 * procedures (/api/v1/*) are reachable on the web app's origin, so the
 * session cookie is first-party and the API stays on the cluster network.
 * The API checks the session (or API token) itself.
 */
const FORWARD_REQUEST = ["accept", "accept-language", "content-type", "cookie", "origin", "referer", "user-agent", "authorization"];
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie"]);

export async function forwardToApi(req: Request): Promise<Response> {
  if (process.env.MOCK_API === "1") return Response.json({ message: "The API isn't running (MOCK_API=1)." }, { status: 501 });
  const base = process.env.API_URL ?? "http://localhost:3001";
  const url = new URL(req.url);

  const headers = new Headers();
  for (const h of FORWARD_REQUEST) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  // The ingress-built chain (client address rightmost), never just the client's own header: lib/forwarded.ts.
  const xff = forwardedFor(req.headers);
  if (xff) headers.set("x-forwarded-for", xff);

  let upstream: Response;
  try {
    upstream = await fetch(`${base}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      redirect: "manual",
      cache: "no-store",
    });
  } catch {
    return Response.json({ message: "Couldn't reach the API" }, { status: 502 });
  }

  const out = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!DROP_RESPONSE.has(key)) out.set(key, value);
  });
  return new Response(upstream.body, { status: upstream.status, headers: out });
}
