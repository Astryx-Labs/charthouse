/**
 * X-Forwarded-For for calls the web app makes to the API on a browser's
 * behalf (the auth proxy, /api/v1, server-side RPC). The API rate-limits and
 * audits by the entry its trusted proxies appended, counted from the right
 * (TRUSTED_PROXY_HOPS on the API), so whatever a client put at the left can't
 * pick its own address.
 *
 * Next doesn't expose the connection's peer address, so the web app can't
 * append its own hop. It passes the chain the ingress built and, when the
 * ingress also set X-Real-IP (ingress-nginx does: the address it saw) and
 * that isn't already the last entry, appends it, so the address the ingress
 * observed is always the rightmost one.
 */
export function forwardedFor(h: Headers): string | null {
  const chain = (h.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(-20);
  const real = h.get("x-real-ip")?.trim();
  if (real && /^[0-9a-fA-F:.]{2,45}$/.test(real) && chain[chain.length - 1] !== real) chain.push(real);
  return chain.length ? chain.join(", ") : null;
}

/**
 * The Origin the web app sends on its server-side API calls (lib/rpc.ts). The
 * API refuses cookie-authenticated writes from an origin other than its
 * PUBLIC_URL (a CSRF guard); these calls come from this server, after Next
 * rendered a page or checked a server action's origin, so they carry the web
 * app's own origin: PUBLIC_URL when set (the same value as the API's),
 * otherwise the origin the browser used, from the ingress's forwarded headers.
 */
export function webOrigin(h: Headers, publicUrl = process.env.PUBLIC_URL): string | null {
  if (publicUrl) {
    try {
      return new URL(publicUrl).origin;
    } catch {
      // fall through to the request
    }
  }
  const origin = h.get("origin");
  if (origin && origin !== "null") return origin;
  const host = (h.get("x-forwarded-host") ?? h.get("host"))?.split(",")[0]?.trim();
  if (!host) return null;
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https" ? "https" : "http";
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return null;
  }
}
