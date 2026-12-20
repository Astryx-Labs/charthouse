import "server-only";

import { sessionCookieHeader } from "@/lib/rpc";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Download a chart version as a .tgz. Streams the API's archive endpoint
 * through, so the browser only ever talks to the web app.
 * The viewer's session cookie is forwarded; the API checks it.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string; versionId: string }> }) {
  const { versionId } = await ctx.params;
  if (!UUID.test(versionId)) return new Response("Not found", { status: 404 });
  if (process.env.MOCK_API === "1") return new Response("Downloads need the API; they aren't available with MOCK_API=1.", { status: 501 });

  const base = process.env.API_URL ?? "http://localhost:3001";
  let upstream: Response;
  try {
    upstream = await fetch(`${base}/api/charts/versions/${versionId}/archive`, { cache: "no-store", headers: await sessionCookieHeader() });
  } catch {
    return new Response("Couldn't reach the API", { status: 502 });
  }
  if (upstream.status === 401 || upstream.status === 403) return new Response(upstream.status === 401 ? "Sign in required" : "Not allowed", { status: upstream.status });
  if (!upstream.ok || !upstream.body) return new Response(upstream.status === 404 ? "Not found" : "Export failed", { status: upstream.status === 404 ? 404 : 502 });

  const headers = new Headers();
  for (const h of ["content-type", "content-length", "content-disposition", "x-charthouse-archive"]) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set("cache-control", "private, no-store");
  return new Response(upstream.body, { status: 200, headers });
}
