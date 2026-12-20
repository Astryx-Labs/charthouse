import type { Db } from "@charthouse/db";
import { AgentCapabilities, AgentCommandProgress, AgentCommandResult, AgentPreflightResults, AgentReport } from "@charthouse/contracts";
import { agentInstall, charts, clusters, commands, DomainError, images, preflight, releaseDrift, rollouts, setupCode, type SecurityDeps, type BlobStore, type CommandSigner, type GitOpsDeps, type ImageWatchDeps, type NotifyDeps, type OciDeps, type RendererDeps, type SourceDeps } from "@charthouse/domain";
import { onError } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { RPCHandler } from "@orpc/server/fetch";
import { Scalar } from "@scalar/hono-api-reference";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";

import { CLIENT_IP_HEADER, InviteError, reauthenticate, type AuthLike, type InviteService } from "./auth";
import { methodLabel, metrics as defaultMetrics, metricsAuthorized, routeGroup, type Metrics } from "./metrics";
import { OPENAPI_PREFIX, openApiSpec } from "./openapi";
import { SetupOwnerError, type SetupOwnerService } from "./setup-owner";
import { appRouter } from "./rpc";
import { sessionResolver, type ResolveSession } from "./session";
import { mountStream, type Listen } from "./stream";

/**
 * HTTP surface:
 *
 *   GET  /health                           liveness
 *   GET  /ready                            readiness (database reachable, not draining)
 *   *    /api/auth/*                       Better Auth (sign-in, sessions, organizations)
 *   GET  /api/auth-options                 which sign-in methods are on (public)
 *   GET  /api/auth/invitations/:id         an invitation, for its link (public; the id is the secret)
 *   POST /api/auth/invitations/:id/accept  create the invited account, join, sign in
 *   GET  /api/auth/setup/status            first run: { needsOwner } only (public)
 *   POST /api/auth/setup/owner             first run: create the first owner with the one-time setup code (public, rate-limited)
 *   POST /api/rpc/*                        the app API (oRPC, @charthouse/contracts); needs a session or an API token (Bearer chk_…)
 *   POST /api/v1/*                         the same procedures as plain JSON (OpenAPI); same session / token check
 *   GET  /api/openapi.json                 the OpenAPI document of the contract (public)
 *   GET  /api/reference                    Scalar API reference for it (public; calls need a session or token)
 *   GET  /api/charts/versions/:id/archive  chart version download; needs a session in the chart's organization
 *   GET  /api/stream                       live update signals (server-sent events) for the caller's organization; same session / token check
 *   GET  /api/agent/install/:clusterId.yaml the generated agent install (?token= one-time bootstrap token, 1 hour)
 *   POST /api/agent/bootstrap              exchange a bootstrap token (Bearer chboot_…) for the cluster's agent token, once
 *   POST /api/agent/report                 spoke agent inventory; per-cluster bearer token
 *   GET  /api/agent/preflight              target CRD schemas to check live objects against; same token
 *   POST /api/agent/preflight              live object check results (counts and field paths); same token
 *   POST /api/agent/capabilities           what the agent can do (command key, helm, RBAC); same token
 *   GET  /api/agent/commands               lease signed commands for the token's cluster (direct drivers); same token
 *   POST /api/agent/commands/:id/result    a leased command's outcome (exit code, redacted output tails); same token
 *   POST /api/agent/commands/:id/progress  a running storage-version migration's progress (objects rewritten / total); same token
 *   GET  /api/agent/commands/:id/archive   the chart archive of a leased helm-upgrade, while its lease lasts; same token
 *   POST /api/hooks/images/:watchId        registry webhook: check an image watch now; X-Charthouse-Token
 *   GET  /metrics                          Prometheus metrics (metrics.ts); Bearer METRICS_TOKEN, 404 without one. Not proxied by the web app.
 *
 * Tenant data is scoped per organization: RPC calls act in the session's
 * organization, agents in their cluster's (the token identifies it), and the
 * image-watch webhook in its watch's chart's.
 *
 * The web app proxies /api/auth on its own origin; the API itself sits on the
 * cluster network.
 */
export type AppOptions = {
  db: Db;
  blobs: BlobStore;
  /** How rollouts reach GitOps repos. Without it, Git delivery is off. */
  gitops?: GitOpsDeps;
  /** Private Helm repo and Git source credentials (source secrets) and the Git forges allowed. Without it, sources are read anonymously from github.com/gitlab.com only. */
  sources?: SourceDeps;
  /** How chart versions are pushed to OCI registries. Without it, publishing has no credentials. */
  oci?: OciDeps;
  /** How image watches read registries (and push the charts they build). Without it, registries are read anonymously. */
  images?: ImageWatchDeps;
  /** Where notification channel secrets come from (for "Send test"; the jobs send the queue). */
  notify?: NotifyDeps;
  /** The sandboxed renderer (apps/renderer). Without it, rendered checks say "rendering not configured". */
  renderer?: RendererDeps | null;
  /** Security scanning (apps/scanner, registry credentials, feeds). Without a scanner, versions list images and misconfigurations only. */
  security?: SecurityDeps | null;
  /** Signs direct-driver agent commands (command-signing.ts). Without it, commands stay queued. */
  commandSigner?: CommandSigner | null | (() => CommandSigner | null);
  /** The signing key's state (command-signing.ts status): ok, dev, missing, unreadable, invalid or off, with a message. */
  commandSigningStatus?: () => SigningKeyStatus;
  /** The generated agent install: the agent-facing hub URL, the in-cluster one, and the agent image. */
  agentInstall?: AgentInstallConfig;
  auth: AuthLike;
  /** Who is calling, for /api/rpc, /api/v1 and downloads. Default: the Better Auth session cookie. */
  resolveSession?: ResolveSession;
  invites: InviteService;
  /** First-run setup (the first owner, with the setup code). Without it, setup says no owner is needed. */
  setupOwner?: SetupOwnerService;
  /** Attempts on the setup code (default: 5 per client and 30 in all per 15 minutes). */
  setupRateLimiter?: setupCode.SetupRateLimiter;
  authOptions: { sso: boolean; signUp: boolean };
  /** SSO group → team mappings: whether an OIDC provider is configured, and the claim read at sign-in. */
  ssoGroups?: { configured: boolean; claim: string };
  trustedOrigins: string[];
  /**
   * How many proxies in front of the web app append to X-Forwarded-For (the ingress: 1). The client address is
   * that many entries from the right; anything further left was written by the client. Default 1.
   */
  trustedProxyHops?: number;
  checkDatabase: () => Promise<void>;
  isDraining?: () => boolean;
  /** Postgres LISTEN for live updates (stream.ts). Without it, /api/stream only greets and pings (tests). */
  listen?: Listen;
  /**
   * GET /metrics: the bearer token (METRICS_TOKEN; null or unset: /metrics is 404), the registry (default: the
   * process-wide one) and the scrape-time database gauges.
   */
  metrics?: { token: string | null; registry?: Metrics; collect?: () => Promise<void> };
  /** Agent reports this process applies at once (default AGENT_REPORT_CONCURRENCY); more get 429 + Retry-After. */
  agentReportConcurrency?: number;
};

export type SigningKeyStatus = { state: "ok" | "missing" | "unreadable" | "invalid" | "off" | "dev"; message: string };
export type AgentInstallConfig = { hubUrl: string; internalHubUrl: string; image: string };
const DEFAULT_AGENT_INSTALL: AgentInstallConfig = { hubUrl: "http://localhost:3000", internalHubUrl: "http://charthouse-api.charthouse.svc.cluster.local:3001", image: "ghcr.io/astryx-labs/charthouse:v0.0.0-dev-agent" };
/** Agent reports applied at once per API process: each holds a transaction and a few pool connections. */
export const AGENT_REPORT_CONCURRENCY = 4;
/** Retry-After for a report turned away while the process is busy: 5–15 s (the agent adds its own jitter). */
const agentRetryAfter = () => String(5 + Math.floor(Math.random() * 11));

const NO_GITOPS: GitOpsDeps = { resolveToken: async () => null, localRoot: null };
const NO_OCI: OciDeps = { resolveCredentials: async () => null };
const NO_IMAGES: ImageWatchDeps = { credentials: async () => null, oci: NO_OCI };
const NO_NOTIFY: NotifyDeps = { resolveSecret: async () => null, publicUrl: "http://localhost:3000" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chart archives arrive base64 in the RPC body; leave room above the 20 MiB archive cap. */
const RPC_BODY_LIMIT = 30 * 1024 * 1024;
/** An agent report: thousands of releases and CRDs of metadata, no manifests. */
const AGENT_BODY_LIMIT = 8 * 1024 * 1024;
/** Preflight results: at most 500 CRDs × 20 paths. */
const PREFLIGHT_BODY_LIMIT = 1024 * 1024;
/** One webhook-triggered check per watch per this many milliseconds. */
const WEBHOOK_INTERVAL_MS = 30_000;

/**
 * The client's address: the X-Forwarded-For entry the trusted proxies appended, `hops` from the right (the web
 * app passes the ingress-built chain through, apps/web/src/lib/forwarded.ts). Entries further left are whatever
 * the client sent, so they're never used while there are enough entries. With fewer entries than hops (or none),
 * the leftmost entry, then X-Real-IP; null without either. For rate limits and the audit log only.
 */
export function clientIp(req: Request, hops = 1): string | null {
  const chain = (req.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const n = Math.max(1, Math.floor(hops));
  const ip = (chain.length >= n ? chain[chain.length - n] : chain[0]) || req.headers.get("x-real-ip")?.trim() || null;
  return ip ? ip.slice(0, 64) : null;
}

/** For the audit log's context: where a call came from (the web app forwards the browser's). Never credentials. */
function requestMeta(req: Request, hops?: number) {
  return { ip: clientIp(req, hops), userAgent: req.headers.get("user-agent")?.slice(0, 300) ?? null };
}

/**
 * CSRF guard for cookie-authenticated writes: the request's Origin (or, without one, its Referer's origin) must
 * be a trusted origin (PUBLIC_URL). An opaque "null" Origin, or neither header, is refused. Safe methods and
 * API-token calls (`Authorization: Bearer chk_…`, which ignore cookies) don't need it; nor do requests without
 * cookies (they have no session to ride on).
 */
export function crossSiteWrite(req: Request, trustedOrigins: string[]): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return false;
  if (/^Bearer\s+chk_/i.test(req.headers.get("authorization") ?? "")) return false;
  if (!req.headers.get("cookie")) return false;
  const origin = req.headers.get("origin");
  if (origin) return !trustedOrigins.includes(origin);
  const referer = req.headers.get("referer");
  if (!referer) return true;
  try {
    return !trustedOrigins.includes(new URL(referer).origin);
  } catch {
    return true;
  }
}

export function createApp(opts: AppOptions) {
  const app = new Hono();
  const rpc = new RPCHandler(appRouter, {
    interceptors: [
      onError((error) => {
        console.error("[rpc]", error);
      }),
    ],
  });
  const openapi = new OpenAPIHandler(appRouter, {
    interceptors: [
      onError((error) => {
        console.error("[v1]", error);
      }),
    ],
  });
  const resolveSession = opts.resolveSession ?? sessionResolver(opts.auth, opts.db);
  // The signer as it is now: a function re-reads a rotated or late-mounted key file (command-signing.ts).
  const currentSigner = (): CommandSigner | null => (typeof opts.commandSigner === "function" ? opts.commandSigner() : (opts.commandSigner ?? null));
  const hops = opts.trustedProxyHops ?? 1;
  // The command public key follows the signing key (it can be reloaded), so it's read per request.
  const agentInstallDeps = (): agentInstall.AgentInstallDeps => ({ ...(opts.agentInstall ?? DEFAULT_AGENT_INSTALL), commandPublicKey: commands.signingInfo(currentSigner()).publicKey });
  const rpcContext = async (req: Request) => ({ db: opts.db, blobs: opts.blobs, gitops: opts.gitops ?? NO_GITOPS, sources: opts.sources ?? {}, oci: opts.oci ?? NO_OCI, images: opts.images ?? NO_IMAGES, notify: opts.notify ?? NO_NOTIFY, renderer: opts.renderer ?? null, security: opts.security ?? null, signing: commands.signingInfo(currentSigner()), agentInstall: agentInstallDeps(), signingStatus: opts.commandSigningStatus?.() ?? null, session: await resolveSession(req), request: requestMeta(req, hops), reauth: (password: string | undefined) => reauthenticate(opts.auth, opts.db, req.headers, password), sso: opts.ssoGroups ?? { configured: opts.authOptions.sso, claim: "groups" } });

  // Request counts and durations by route group (metrics.ts), before anything can answer early.
  const reg = opts.metrics?.registry ?? defaultMetrics;
  app.use(async (c, next) => {
    const started = performance.now();
    await next();
    const group = routeGroup(c.req.path);
    reg.httpRequests.inc({ group, method: methodLabel(c.req.method), status: String(c.res.status) });
    reg.httpDuration.observe({ group }, (performance.now() - started) / 1000);
  });
  app.use(secureHeaders());

  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/ready", async (c) => {
    if (opts.isDraining?.()) return c.json({ status: "draining" }, 503);
    try {
      await opts.checkDatabase();
      return c.json({ status: "ready" });
    } catch {
      return c.json({ status: "database unavailable" }, 503);
    }
  });

  // Prometheus: only with METRICS_TOKEN configured and presented; otherwise it isn't there.
  app.get("/metrics", async (c) => {
    if (!opts.metrics?.token) return c.notFound();
    if (!metricsAuthorized(c.req.header("authorization"), opts.metrics.token)) return c.json({ error: "Unauthorized" }, 401, { "www-authenticate": 'Bearer realm="metrics"' });
    await opts.metrics.collect?.();
    return c.body(reg.render(), 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
  });

  app.get("/api/auth-options", (c) => c.json(opts.authOptions));

  // Invitations (ours, under /api/auth so the web app's auth proxy covers them). Registered before
  // Better Auth's catch-all. The id is the secret: it's a 32-character random token in the invite link.
  app.get("/api/auth/invitations/:id", async (c) => {
    const view = await opts.invites.get(c.req.param("id"));
    return view ? c.json(view) : c.json({ message: "Invitation not found" }, 404);
  });
  app.post("/api/auth/invitations/:id/accept", bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    const origin = c.req.header("origin");
    if (!origin || !opts.trustedOrigins.includes(origin)) return c.json({ message: "Invalid origin" }, 403);
    const body = (await c.req.json().catch(() => null)) as { name?: unknown; password?: unknown } | null;
    if (typeof body?.name !== "string" || typeof body?.password !== "string") return c.json({ message: "Name and password are required" }, 400);
    try {
      const cookies = await opts.invites.acceptAsNewUser(c.req.param("id"), { name: body.name, password: body.password });
      const res = c.json({ ok: true });
      for (const cookie of cookies) res.headers.append("set-cookie", cookie);
      return res;
    } catch (err) {
      if (err instanceof InviteError) return c.json({ message: err.message }, err.status);
      console.error("[invite]", err);
      return c.json({ message: "Could not accept the invitation" }, 500);
    }
  });

  // First run: the setup status reveals only whether an owner is still needed. Creating the owner needs the
  // one-time code from the API's log, works once, and only while no user exists (setup-owner.ts).
  const setupLimiter = opts.setupRateLimiter ?? new setupCode.SetupRateLimiter();
  app.get("/api/auth/setup/status", async (c) => {
    c.header("cache-control", "no-store");
    return c.json({ needsOwner: opts.setupOwner ? await opts.setupOwner.needsOwner() : false });
  });
  app.post("/api/auth/setup/owner", bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    const origin = c.req.header("origin");
    if (!origin || !opts.trustedOrigins.includes(origin)) return c.json({ message: "Invalid origin" }, 403);
    if (!opts.setupOwner) return c.json({ message: "This Charthouse already has an owner" }, 409);
    if (!setupLimiter.allow(clientIp(c.req.raw, hops))) return c.json({ message: "Too many attempts. Wait a few minutes, then try again." }, 429);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const field = (k: string) => (typeof body?.[k] === "string" ? (body[k] as string) : "");
    try {
      const cookies = await opts.setupOwner.createOwner({ code: field("code"), name: field("name"), email: field("email"), password: field("password"), organization: field("organization") });
      const res = c.json({ ok: true });
      for (const cookie of cookies) res.headers.append("set-cookie", cookie);
      return res;
    } catch (err) {
      if (err instanceof SetupOwnerError) return c.json({ message: err.message }, err.status);
      console.error("[setup]", err);
      return c.json({ message: "Could not create the owner" }, 500);
    }
  });

  // Better Auth rate-limits by CLIENT_IP_HEADER (auth.ts): set it from the trusted end of X-Forwarded-For,
  // replacing anything the caller sent under that name.
  app.on(["GET", "POST"], "/api/auth/*", (c) => {
    const req = new Request(c.req.raw);
    req.headers.delete(CLIENT_IP_HEADER);
    const ip = clientIp(req, hops);
    if (ip) req.headers.set(CLIENT_IP_HEADER, ip);
    return opts.auth.handler(req);
  });

  for (const path of ["/api/rpc/*", `${OPENAPI_PREFIX}/*`]) {
    app.use(
      path,
      cors({ origin: opts.trustedOrigins, credentials: true, allowHeaders: ["content-type", "authorization"], allowMethods: ["GET", "POST", "OPTIONS"] }),
      bodyLimit({ maxSize: RPC_BODY_LIMIT, onError: (c) => c.json({ error: "Request body too large" }, 413) }),
      async (c, next) => {
        if (crossSiteWrite(c.req.raw, opts.trustedOrigins)) return c.json({ error: "Invalid origin" }, 403);
        await next();
      },
    );
  }
  app.all("/api/rpc/*", async (c) => {
    const { matched, response } = await rpc.handle(c.req.raw, { prefix: "/api/rpc", context: await rpcContext(c.req.raw) });
    return matched ? response : c.notFound();
  });
  app.all(`${OPENAPI_PREFIX}/*`, async (c) => {
    const { matched, response } = await openapi.handle(c.req.raw, { prefix: OPENAPI_PREFIX, context: await rpcContext(c.req.raw) });
    return matched ? response : c.notFound();
  });

  // API documentation: the contract as OpenAPI, and Scalar's reference over it (theme follows the system).
  app.get("/api/openapi.json", async (c) => c.json(await openApiSpec()));
  // showDeveloperTools never: no Scalar toolbar or hosted-product prompts inside Charthouse.
  app.get("/api/reference", Scalar({ url: "/api/openapi.json", pageTitle: "Charthouse API", showDeveloperTools: "never" }));

  // The generated agent install: a live one-time bootstrap token of this cluster unlocks it (minted from setup by an
  // owner/admin). Downloading doesn't use the token up; the agent's exchange does. 401 for anything else, alike.
  app.get("/api/agent/install/:file", async (c) => {
    const id = c.req.param("file").replace(/\.ya?ml$/, "");
    const denied = () => c.json({ error: "Unknown, used or expired install token: mint a new install from Charthouse" }, 401);
    if (!UUID.test(id)) return denied();
    const bundle = await agentInstall.installBundle(opts.db, id, c.req.query("token") ?? c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1], agentInstallDeps());
    if (!bundle) return denied();
    return new Response(bundle.yaml, { headers: { "content-type": "application/yaml; charset=utf-8", "cache-control": "private, no-store", "content-disposition": `inline; filename="charthouse-agent-${bundle.clusterName}.yaml"` } });
  });
  // First contact: the agent trades its bootstrap token for the cluster's long-lived token. Single use.
  app.post("/api/agent/bootstrap", bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "Too large" }, 413) }), async (c) => {
    const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
    const out = await agentInstall.exchangeBootstrapToken(opts.db, token);
    if (!out) return c.json({ error: "Unknown, used or expired bootstrap token: mint a new install from Charthouse" }, 401);
    console.log(`[agent] cluster ${out.clusterId} exchanged its bootstrap token for an agent token`);
    return c.json({ token: out.agentToken, clusterId: out.clusterId });
  });

    // Spoke agents report here with their per-cluster token (not a user session). At most
  // agentReportConcurrency at once per process: the rest are told to come back (429 + Retry-After).
  const reportSlots = Math.max(1, opts.agentReportConcurrency ?? AGENT_REPORT_CONCURRENCY);
  let reportsInFlight = 0;
  app.post("/api/agent/report", bodyLimit({ maxSize: AGENT_BODY_LIMIT, onError: (c) => c.json({ error: "Report too large" }, 413) }), async (c) => {
    if (reportsInFlight >= reportSlots) {
      reg.agentReports.inc({ result: "busy" });
      return c.json({ error: "Busy: try again after Retry-After seconds" }, 429, { "retry-after": agentRetryAfter() });
    }
    reportsInFlight++;
    try {
      const token = c.req.header("authorization")?.match(/^Bearer (.+)$/)?.[1];
      const agent = await clusters.authenticateAgent(opts.db, token);
      if (!agent) {
        reg.agentReports.inc({ result: "unauthorized" });
        return c.json({ error: "Unknown or revoked agent token" }, 401);
      }
      const { clusterId } = agent;
      const parsed = AgentReport.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        reg.agentReports.inc({ result: "invalid" });
        return c.json({ error: "Invalid report", issues: parsed.error.issues.slice(0, 5) }, 400);
      }
      // In-cluster vulnerabilities are one of the report's sections: only what changed is written.
      const { changed } = await clusters.ingestReport(opts.db, clusterId, parsed.data);
      reg.agentReports.inc({ result: changed.length ? "ok" : "unchanged" });
      // Drift settings for agents that compare objects (the Go agent); older agents ignore the extra field.
      const drift = await releaseDrift.agentDriftConfig(opts.db, clusterId).catch(() => null);
      return c.json({ ok: true, clusterId, releases: parsed.data.releases.length, crds: parsed.data.crds.length, changed, ...(drift ? { drift } : {}) });
    } finally {
      reportsInFlight--;
    }
  });

  // Preflight: the agent fetches target CRD schemas of active rollouts, validates live objects
  // locally, and posts back counts and field paths only. The token's cluster (and so its organization) scopes both.
  const agentCluster = async (authorization: string | undefined) => (await clusters.authenticateAgent(opts.db, authorization?.match(/^Bearer (.+)$/)?.[1]))?.clusterId ?? null;
  app.get("/api/agent/preflight", async (c) => {
    const clusterId = await agentCluster(c.req.header("authorization"));
    if (!clusterId) return c.json({ error: "Unknown or revoked agent token" }, 401);
    return c.json(await preflight.preflightTargets(opts.db, clusterId));
  });
  app.post("/api/agent/preflight", bodyLimit({ maxSize: PREFLIGHT_BODY_LIMIT, onError: (c) => c.json({ error: "Results too large" }, 413) }), async (c) => {
    const clusterId = await agentCluster(c.req.header("authorization"));
    if (!clusterId) return c.json({ error: "Unknown or revoked agent token" }, 401);
    const parsed = AgentPreflightResults.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid preflight results", issues: parsed.error.issues.slice(0, 5) }, 400);
    const stored = await preflight.ingestPreflight(opts.db, clusterId, parsed.data);
    return c.json({ ok: true, clusterId, stored });
  });

  // Direct delivery (helm / managed drivers): the agent reports what it can do, leases signed commands for its
  // own cluster (the token decides which), downloads the chart of a leased upgrade, and posts results.
  const agentIdentity = (authorization: string | undefined) => clusters.authenticateAgent(opts.db, authorization?.match(/^Bearer (.+)$/)?.[1]);
  const domainStatus = (err: unknown) => (err instanceof DomainError ? ({ NOT_FOUND: 404, CONFLICT: 409, INVALID_CHART: 422, SOURCE_UNREACHABLE: 502, FORBIDDEN: 403 } as const)[err.code] : null);
  app.post("/api/agent/capabilities", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Too large" }, 413) }), async (c) => {
    const agent = await agentIdentity(c.req.header("authorization"));
    if (!agent) return c.json({ error: "Unknown or revoked agent token" }, 401);
    const parsed = AgentCapabilities.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid capabilities", issues: parsed.error.issues.slice(0, 5) }, 400);
    await commands.ingestCapabilities(opts.db, agent.clusterId, parsed.data);
    return c.json({ ok: true, clusterId: agent.clusterId, organizationId: agent.organizationId });
  });
  app.get("/api/agent/commands", async (c) => {
    const agent = await agentIdentity(c.req.header("authorization"));
    if (!agent) return c.json({ error: "Unknown or revoked agent token" }, 401);
    const signer = currentSigner();
    if (!signer) return c.json({ error: "The hub has no command signing key (COMMAND_SIGNING_KEY_FILE)", clusterId: agent.clusterId, organizationId: agent.organizationId, pending: 0, commands: [] }, 503);
    const limit = Number(c.req.query("limit") ?? 5);
    return c.json(await commands.leaseCommands(opts.db, agent, signer, opts.blobs, { limit: Number.isFinite(limit) ? limit : 5 }));
  });
  app.post("/api/agent/commands/:id/result", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Result too large" }, 413) }), async (c) => {
    const agent = await agentIdentity(c.req.header("authorization"));
    if (!agent) return c.json({ error: "Unknown or revoked agent token" }, 401);
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Not found" }, 404);
    const parsed = AgentCommandResult.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid result", issues: parsed.error.issues.slice(0, 5) }, 400);
    try {
      const { followUp, ...out } = await commands.recordResult(opts.db, agent, id, parsed.data);
      // A GitOps target's storage-version migrations are done: propose its change now (a failure here leaves it for a re-deliver).
      if (followUp) {
        await rollouts.deliverAfterMigration(opts.db, opts.gitops ?? NO_GITOPS, followUp).catch((err) => console.error("[agent] proposing after a storage migration failed", followUp, err));
      }
      return c.json({ ok: true, ...out });
    } catch (err) {
      const status = domainStatus(err);
      if (status) return c.json({ error: (err as Error).message }, status);
      throw err;
    }
  });
  app.post("/api/agent/commands/:id/progress", bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: "Progress too large" }, 413) }), async (c) => {
    const agent = await agentIdentity(c.req.header("authorization"));
    if (!agent) return c.json({ error: "Unknown or revoked agent token" }, 401);
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Not found" }, 404);
    const parsed = AgentCommandProgress.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Invalid progress", issues: parsed.error.issues.slice(0, 5) }, 400);
    try {
      return c.json(await commands.recordProgress(opts.db, agent, id, parsed.data));
    } catch (err) {
      const status = domainStatus(err);
      if (status) return c.json({ error: (err as Error).message }, status);
      throw err;
    }
  });
  app.get("/api/agent/commands/:id/archive", async (c) => {
    const agent = await agentIdentity(c.req.header("authorization"));
    if (!agent) return c.json({ error: "Unknown or revoked agent token" }, 401);
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Not found" }, 404);
    try {
      const archive = await commands.commandArchive(opts.db, agent, opts.blobs, id);
      return new Response(archive.bytes as BodyInit, { headers: { "content-type": "application/gzip", "content-length": String(archive.bytes.byteLength), "cache-control": "private, no-store" } });
    } catch (err) {
      const status = domainStatus(err);
      if (status) return c.json({ error: (err as Error).message }, status);
      throw err;
    }
  });

  // Registry webhooks (Harbor, GHCR, Docker Hub, CI): "this image changed, check now". The per-watch token
  // replaces a session; only its hash is stored. The check runs after the response, so slow registries
  // don't time the sender out; the payload is ignored (the registry is asked, not believed).
  const lastWebhook = new Map<string, number>();
  app.post("/api/hooks/images/:watchId", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "Payload too large" }, 413) }), async (c) => {
    const id = c.req.param("watchId");
    const verdict = UUID.test(id) ? await images.verifyWebhookToken(opts.db, id, c.req.header("x-charthouse-token")) : "invalid";
    if (verdict === "invalid") return c.json({ error: "Unknown watch or wrong token" }, 401);
    if (verdict === "paused") return c.json({ ok: true, accepted: false, reason: "watch is paused" }, 202);
    const now = Date.now();
    if (now - (lastWebhook.get(id) ?? 0) < WEBHOOK_INTERVAL_MS) return c.json({ error: "Checked less than 30 s ago; try again shortly" }, 429);
    for (const [k, at] of lastWebhook) if (now - at > WEBHOOK_INTERVAL_MS) lastWebhook.delete(k);
    lastWebhook.set(id, now);
    // The watch's organization (its chart's) scopes the check; the webhook carries no session.
    void (async () => {
      const orgId = await images.watchOrganization(opts.db, id);
      if (orgId) await images.checkWatch(opts.db, orgId, opts.blobs, opts.images ?? NO_IMAGES, id, { actor: "webhook" });
    })().catch((err) => console.error("[images] webhook check", err));
    return c.json({ ok: true, accepted: true }, 202);
  });

  // Binary download, so it lives outside the JSON RPC: the chart version as an installable .tgz.
  app.get("/api/charts/versions/:id/archive", async (c) => {
    const id = c.req.param("id");
    if (!UUID.test(id)) return c.json({ error: "Not found" }, 404);
    const session = await resolveSession(c.req.raw);
    if (!session) return c.json({ error: "Sign in required" }, 401);
    if (!session.organizationId) return c.json({ error: "Not a member of an organization" }, 403);
    try {
      // Only a version of a chart in the caller's organization; anything else is a 404.
      const archive = await charts.exportChartVersion(opts.db, session.organizationId, opts.blobs, id);
      return new Response(archive.bytes as BodyInit, {
        headers: {
          "content-type": "application/gzip",
          "content-length": String(archive.bytes.byteLength),
          "content-disposition": `attachment; filename="${archive.filename.replace(/[^\w.+-]/g, "_")}"`,
          "x-charthouse-archive": archive.source,
          "cache-control": "private, no-store",
        },
      });
    } catch (err) {
      if (err instanceof DomainError && err.code === "NOT_FOUND") return c.json({ error: err.message }, 404);
      console.error("[archive]", err);
      return c.json({ error: "Export failed" }, 500);
    }
  });

  // Live updates: one LISTEN per process, fanned out to the organization's open streams.
  const streams = mountStream(app, { resolveSession, listen: opts.listen });

  return Object.assign(app, { streams });
}
