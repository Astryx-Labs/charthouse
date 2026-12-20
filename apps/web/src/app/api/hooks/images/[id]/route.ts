import "server-only";

/**
 * Registry webhooks for image watches reach the API through the web app's
 * public origin (the API stays on the cluster network). No session: the API
 * checks the per-watch X-Charthouse-Token. Only that header, the content
 * type and a capped body are forwarded.
 */
const MAX_BODY = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  if (!UUID.test(id)) return Response.json({ error: "Unknown watch or wrong token" }, { status: 401 });
  const body = await req.arrayBuffer();
  if (body.byteLength > MAX_BODY) return Response.json({ error: "Payload too large" }, { status: 413 });
  const headers = new Headers();
  for (const h of ["x-charthouse-token", "content-type"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  const base = process.env.API_URL ?? "http://localhost:3001";
  try {
    const upstream = await fetch(`${base}/api/hooks/images/${id}`, { method: "POST", headers, body, cache: "no-store", signal: AbortSignal.timeout(10_000) });
    return new Response(await upstream.text(), { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } });
  } catch {
    return Response.json({ message: "Couldn't reach the API" }, { status: 502 });
  }
}
