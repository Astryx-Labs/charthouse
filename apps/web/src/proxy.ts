import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

import { contentSecurityPolicy, newNonce, requestIsHttps } from "@/lib/csp";

/**
 * Every page gets a Content-Security-Policy with a fresh nonce (lib/csp.ts):
 * Next reads it from the request's CSP header and puts the nonce on its
 * scripts, and the browser gets the same policy on the response. (Every page
 * renders per request already: the root layout reads the theme cookie.)
 *
 * Signed-out visitors go to /sign-in. This only checks that a session cookie
 * exists (fast, no network); the API validates the session on every call, and
 * the app layout redirects if it turns out to be expired.
 *
 * Reachable signed out: /sign-in and /invite/* (their pages handle it), and
 * /setup: on a fresh install it shows only the first-owner form (the API
 * checks the one-time setup code), and otherwise the page itself sends
 * signed-out visitors to /sign-in.
 *
 * API documentation routes (/api/openapi.json, /api/reference) need a session
 * cookie too, but keep the API's own headers: Scalar's reference page loads
 * its own scripts, which this policy would block.
 */
export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const api = pathname.startsWith("/api/");
  const open = process.env.MOCK_API === "1" || pathname === "/setup" || pathname === "/sign-in" || pathname.startsWith("/sign-in/") || pathname.startsWith("/invite/");

  if (!open && !getSessionCookie(request)) {
    const url = request.nextUrl.clone();
    const next = pathname + request.nextUrl.search;
    url.pathname = "/sign-in";
    url.search = next && next !== "/" ? `?next=${encodeURIComponent(next)}` : "";
    return NextResponse.redirect(url);
  }
  if (api) return NextResponse.next();

  const csp = contentSecurityPolicy(newNonce(), { dev: process.env.NODE_ENV !== "production" });
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("content-security-policy", csp);
  if (requestIsHttps(request.url, request.headers.get("x-forwarded-proto"))) res.headers.set("cross-origin-opener-policy", "same-origin");
  return res;
}

export const config = {
  // Everything except the auth proxy, image webhooks (token-checked by the API), the JSON API (/api/v1: the API
  // answers 401 itself, and callers may use a token instead of a cookie), Next's assets and static files.
  // The live stream (/api/stream) answers 401 itself too: a redirect to an HTML page would just break EventSource.
  // Agent endpoints (/api/agent/*) are token-checked by the API: agents and kubectl never carry a session.
  matcher: ["/((?!api/auth|api/agent/|api/hooks/|api/v1/|api/stream|_next/|favicon\\.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt)$).*)"],
};
