/**
 * AWS Signature Version 4 for a single request (header signing, not
 * presigned URLs). Enough for JSON-1.1 APIs such as ECR's
 * GetAuthorizationToken; no SDK needed.
 *
 * Uses WebCrypto (crypto.subtle), so it runs in Bun, Node and browsers alike.
 * Follows https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
 */

export type SigV4Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

export type SigV4Request = { method: string; url: string; headers: Record<string, string>; body: string };

export type SigV4Scope = { region: string; service: string; now: Date };

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** 20150830T123600Z */
export const amzDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** RFC 3986 encoding as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ */
const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The canonical request (step 1) and the signed header list. */
export async function canonicalRequest(req: SigV4Request): Promise<{ canonical: string; signedHeaders: string }> {
  const url = new URL(req.url);
  const path = url.pathname === "" ? "/" : url.pathname.split("/").map((seg) => uriEncode(decodeURIComponent(seg))).join("/");
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const headers = new Map<string, string>();
  for (const [k, v] of Object.entries(req.headers)) headers.set(k.toLowerCase(), v.trim().replace(/\s+/g, " "));
  if (!headers.has("host")) headers.set("host", url.host);
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(";");
  const canonical = [req.method.toUpperCase(), path, query, names.map((n) => `${n}:${headers.get(n)}\n`).join(""), signedHeaders, await sha256Hex(req.body)].join("\n");
  return { canonical, signedHeaders };
}

export const credentialScope = (s: SigV4Scope) => `${amzDate(s.now).slice(0, 8)}/${s.region}/${s.service}/aws4_request`;

/** The string to sign (step 2). */
export async function stringToSign(canonical: string, scope: SigV4Scope): Promise<string> {
  return ["AWS4-HMAC-SHA256", amzDate(scope.now), credentialScope(scope), await sha256Hex(canonical)].join("\n");
}

/** The derived signing key (step 3): HMAC chain over date, region, service, "aws4_request". */
export async function signingKey(secretAccessKey: string, date: string, region: string, service: string): Promise<ArrayBuffer> {
  const kDate = await hmac(enc.encode(`AWS4${secretAccessKey}`), date);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

export const signingKeyHex = async (secretAccessKey: string, date: string, region: string, service: string) => hex(await signingKey(secretAccessKey, date, region, service));

/**
 * Sign a request: returns the headers to send (the given ones plus X-Amz-Date,
 * X-Amz-Security-Token for temporary credentials, and Authorization). If the
 * caller already set X-Amz-Date it must match `scope.now`.
 */
export async function signRequest(req: SigV4Request, creds: SigV4Credentials, scope: SigV4Scope): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...req.headers };
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "x-amz-date")) headers["X-Amz-Date"] = amzDate(scope.now);
  if (creds.sessionToken && !Object.keys(headers).some((k) => k.toLowerCase() === "x-amz-security-token")) headers["X-Amz-Security-Token"] = creds.sessionToken;
  const { canonical, signedHeaders } = await canonicalRequest({ ...req, headers });
  const toSign = await stringToSign(canonical, scope);
  const key = await signingKey(creds.secretAccessKey, amzDate(scope.now).slice(0, 8), scope.region, scope.service);
  const signature = hex(await hmac(key, toSign));
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${credentialScope(scope)}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}
