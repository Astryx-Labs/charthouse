import "server-only";

/**
 * Spoke agents and the generated install command reach the API's /api/agent/* through the web app's public
 * origin (PUBLIC_URL), so one hostname serves people and agents. No session: the API checks the agent token
 * (or the one-time bootstrap token) itself. Only the bearer token, the content type and a capped body are
 * forwarded; nothing else from the request (no cookies).
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The API's own cap on an agent report is 8 MiB. */
const MAX_BODY = 8 * 1024 * 1024 + 1024;
const PATH = /^[A-Za-z0-9._/-]{1,200}$/;

async function forward(req: Request, path: string[]): Promise<Response> {
  const joined = path.join("/");
  if (!PATH.test(joined) || joined.split("/").includes("..")) return Response.json({ error: "Not found" }, { status: 404 });
  const headers = new Headers();
  for (const h of ["authorization", "content-type"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  let body: ArrayBuffer | undefined;
  if (req.method === "POST") {
    body = await req.arrayBuffer();
    if (body.byteLength > MAX_BODY) return Response.json({ error: "Too large" }, { status: 413 });
  }
  const base = (process.env.API_URL ?? "http://localhost:3001").replace(/\/+$/, "");
  const search = new URL(req.url).search;
  try {
    const upstream = await fetch(`${base}/api/agent/${joined}${search}`, { method: req.method, headers, body, cache: "no-store", signal: AbortSignal.timeout(130_000) });
    const out = new Headers({ "cache-control": "private, no-store" });
    for (const h of ["content-type", "content-disposition", "content-length"]) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers: out });
  } catch {
    return Response.json({ error: "Couldn't reach the API" }, { status: 502 });
  }
}

type Ctx = { params: Promise<{ path: string[] }> };

export async function GET(req: Request, { params }: Ctx): Promise<Response> {
  return forward(req, (await params).path);
}

export async function POST(req: Request, { params }: Ctx): Promise<Response> {
  return forward(req, (await params).path);
}
