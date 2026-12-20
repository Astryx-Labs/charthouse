/**
 * GET /audit/export?format=csv|json&<filters>: the filtered audit log as a
 * download (capped by the API at 10,000 events, newest first). The API checks
 * the viewer's session like any other call.
 */
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { parseAuditQuery } from "../query";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const query = parseAuditQuery(Object.fromEntries([...new Set(url.searchParams.keys())].map((k) => [k, url.searchParams.getAll(k)])));
  const format = url.searchParams.get("format") === "json" ? "json" : "csv";
  try {
    const out = await api().audit.export({ filter: query.filter, format });
    return new Response(out.body, {
      headers: {
        "content-type": out.contentType,
        "content-disposition": `attachment; filename="${out.filename.replace(/[^\w.-]/g, "_")}"`,
        "cache-control": "no-store",
        "x-audit-count": String(out.count),
        "x-audit-truncated": String(out.truncated),
      },
    });
  } catch (err) {
    return new Response(errorMessage(err), { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
}
