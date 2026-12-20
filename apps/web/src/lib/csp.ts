/**
 * The web app's Content-Security-Policy, built per request with a fresh nonce
 * (src/proxy.ts). Next reads the nonce from the request's CSP header and puts
 * it on its own scripts; 'strict-dynamic' lets those scripts load the rest
 * (Next's chunks, and Monaco's AMD loader and modules from the CDN).
 *
 * External origins, exactly:
 * - cdn.jsdelivr.net: Monaco (@monaco-editor/react loads monaco-editor from
 *   it): scripts, its CSS and codicon font, and its web workers (bootstrapped
 *   from a blob: URL that importScripts() the CDN).
 * - fonts.googleapis.com / fonts.gstatic.com: the Inter and JetBrains Mono
 *   stylesheet and fonts (src/app/layout.tsx).
 *
 * Styles allow 'unsafe-inline': React style attributes, Recharts and Monaco
 * set inline styles. Scripts never do. Development adds 'unsafe-eval' and
 * websocket connections (React's dev tooling and hot reload).
 */
export const MONACO_CDN = "https://cdn.jsdelivr.net";
const FONT_CSS = "https://fonts.googleapis.com";
const FONT_FILES = "https://fonts.gstatic.com";

export function contentSecurityPolicy(nonce: string, opts: { dev?: boolean } = {}): string {
  const dev = !!opts.dev;
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    // 'self' and the CDN are fallbacks for browsers without 'strict-dynamic' (CSP2); CSP3 browsers ignore them.
    "script-src": ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", MONACO_CDN, ...(dev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'", FONT_CSS, MONACO_CDN],
    "font-src": ["'self'", "data:", FONT_FILES, MONACO_CDN],
    "img-src": ["'self'", "data:", "blob:"],
    "worker-src": ["'self'", "blob:", MONACO_CDN],
    "connect-src": ["'self'", MONACO_CDN, ...(dev ? ["ws:", "wss:"] : [])],
    "frame-ancestors": ["'none'"],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "manifest-src": ["'self'"],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");
}

/** A fresh nonce: 128 random bits, base64. */
export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * Headers for every response (next.config.ts): no framing, no MIME sniffing,
 * referrers stay on this origin's paths, and browser features Charthouse
 * doesn't use are off. (Clipboard writes need no permission policy.)
 * Cross-Origin-Opener-Policy is set per request in proxy.ts, and only over
 * HTTPS: browsers ignore it on plain HTTP and log an error for every page.
 */
export const SECURITY_HEADERS: { key: string; value: string }[] = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=(), midi=(), interest-cohort=()" },
];

/** True when the page was requested over HTTPS (directly, or as the ingress reports it). */
export function requestIsHttps(url: string, forwardedProto: string | null): boolean {
  const proto = forwardedProto?.split(",")[0]?.trim().toLowerCase();
  return proto ? proto === "https" : url.startsWith("https:");
}
