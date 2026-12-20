import "server-only";

import { forwardedFor } from "@/lib/forwarded";

/**
 * Better Auth lives on the API; the browser reaches it here, on the web
 * app's own origin, so session cookies are first-party and the API stays on
 * the cluster network. Requests and responses pass through unchanged
 * (redirects included, for SSO), except hop-by-hop headers.
 */
const FORWARD_REQUEST = ["accept", "accept-language", "content-type", "cookie", "origin", "referer", "user-agent", "authorization"];
const DROP_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

async function proxy(req: Request): Promise<Response> {
  const base = process.env.API_URL ?? "http://localhost:3001";
  const url = new URL(req.url);
  const target = `${base}${url.pathname}${url.search}`;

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
    upstream = await fetch(target, {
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
    if (!DROP_RESPONSE.has(key) && key !== "set-cookie") out.set(key, value);
  });
  for (const cookie of upstream.headers.getSetCookie()) out.append("set-cookie", cookie);
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export const GET = proxy;
export const POST = proxy;
