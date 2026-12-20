import { createDb, schema } from "@charthouse/db";
import { commands, githubApp as githubAppConfig, images, operations, postgresBlobStore, system, setupCode, type SecurityDeps, registryCredentialCheck, registryCredentialSource, s3BlobStore, type BlobStore, type ImageWatchDeps, type OciDeps, type SourceDeps } from "@charthouse/domain";
import { eq, sql } from "drizzle-orm";

import { createApp } from "./app";
import { standardJobs } from "./automation-jobs";
import { tokenResolver } from "./gitops-secrets";
import { startJobs } from "./jobs";
import { notifySecretResolver } from "./notify-secrets";
import { registrySecretReader, sourceSecretReader } from "./registry-secrets";
import { createAuth, createInviteService, type AuthLike } from "./auth";
import { createSetupOwnerService } from "./setup-owner";
import { loadEnv } from "./env";
import { smtpConfigFromEnv, smtpMailer } from "./mailer";
import { commandSignerSource } from "./command-signing";
import { dbGaugeCollector, metrics } from "./metrics";
import { STREAM_PATH } from "./stream";
import { signatureKeyReader } from "./signature-keys";

const env = loadEnv();
const db = createDb(env.DATABASE_URL, { applicationName: "charthouse-api" });

const blobs: BlobStore =
  env.BLOB_STORE === "s3"
    ? s3BlobStore({
        endpoint: env.S3_ENDPOINT!,
        bucket: env.S3_BUCKET!,
        region: env.S3_REGION,
        accessKeyId: env.S3_ACCESS_KEY_ID!,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
      })
    : postgresBlobStore(db);

const sso =
  env.OIDC_DISCOVERY_URL && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
    ? { discoveryUrl: env.OIDC_DISCOVERY_URL, clientId: env.OIDC_CLIENT_ID, clientSecret: env.OIDC_CLIENT_SECRET, groupsClaim: env.OIDC_GROUPS_CLAIM }
    : undefined;
// SMTP (email notifications, invitation emails) from env and a mounted password file; null when not configured.
const smtp = smtpConfigFromEnv(env);
const mailer = smtp ? smtpMailer(smtp) : null;
if (smtp) console.log(`[api] Email via ${smtp.host}:${smtp.port} (${smtp.tls}) from ${smtp.from}`);
const authConfig = {
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.PUBLIC_URL,
  trustedOrigins: [env.PUBLIC_URL],
  allowSignUp: env.AUTH_ALLOW_SIGNUP,
  sso,
  mailer,
};
const auth = createAuth(db, authConfig);
const invites = createInviteService(db, authConfig);
// First run: while no user exists, a one-time setup code lets the operator create the first owner at /setup.
// Logged once per replica; only its hash is stored (any replica's code works).
const setupOwner = createSetupOwnerService(db, authConfig);
const firstRunCode = await setupCode.issueSetupCode(db);
if (firstRunCode) console.log(`[api] No users yet. Open ${env.PUBLIC_URL}/setup and enter this one-time setup code: ${firstRunCode}`);

// The GitHub App: its ID from GITHUB_APP_ID or the organization's settings; its private key from the mounted
// secret, re-read when the file changes (no restart) and kept in memory only. Neither is needed to start.
const githubAppSource = { envAppId: env.GITHUB_APP_ID ?? null, key: githubAppConfig.githubAppKeyFile(env.GITHUB_APP_PRIVATE_KEY_FILE) };
const githubApp = githubAppConfig.githubAppResolver(db, githubAppSource);

// Registry credentials, per provider (registry-auth.ts: GHCR, GAR, ACR, ECR, Chainguard, ...), from mounted secrets.
// Each secret is bound to registry hosts (its `hosts` key, else the provider's well-known hosts) and,
// with an `orgs` key, to organizations (ids or slugs): checked when a registry is saved and on every use.
const readRegistrySecret = registrySecretReader(env.OCI_SECRETS_DIR);
const orgSlug = async (orgId: string) => {
  const [row] = await db.select({ slug: schema.organization.slug }).from(schema.organization).where(eq(schema.organization.id, orgId));
  return row?.slug ?? null;
};
const registryCredentials = registryCredentialSource({ readSecret: readRegistrySecret, orgSlug });
const oci: OciDeps = { credentials: registryCredentials, checkCredentials: registryCredentialCheck({ readSecret: readRegistrySecret, orgSlug }) };
const imageDeps: ImageWatchDeps = { credentials: registryCredentials, oci };
const gitops = { resolveToken: tokenResolver(env.GITOPS_SECRETS_DIR), githubApiHosts: env.GITOPS_GITHUB_API_HOSTS, gitlabApiHosts: env.GITOPS_GITLAB_API_HOSTS, giteaApiHosts: env.GITOPS_GITEA_API_HOSTS, publicUrl: env.PUBLIC_URL, localRoot: env.GITOPS_LOCAL_ROOT ?? null, githubApp, githubAppSource };
// Chart sources: private Helm repo credentials and Git source tokens from mounted source secrets (hosts/orgs bound),
// Git forges limited to the GitOps API allow-lists, and the GitHub App for read-only installation tokens.
const sources: SourceDeps = {
  readSecret: sourceSecretReader(env.SOURCE_SECRETS_DIR),
  orgSlug,
  githubApiHosts: env.GITOPS_GITHUB_API_HOSTS,
  gitlabApiHosts: env.GITOPS_GITLAB_API_HOSTS,
  giteaApiHosts: env.GITOPS_GITEA_API_HOSTS,
  githubApp,
};
const notify = { resolveSecret: notifySecretResolver(env.NOTIFY_SECRETS_DIR, { allowEnv: env.NODE_ENV !== "production" }), publicUrl: env.PUBLIC_URL, mailer };

// The sandboxed renderer: chart templates are only ever evaluated there (AGENTS.md).
const renderer = env.RENDERER_URL && env.RENDERER_TOKEN ? { url: env.RENDERER_URL, token: env.RENDERER_TOKEN, blobs } : null;
// Security scanning: images run through the scanner (apps/scanner) with pull credentials from the same
// registry secrets; KEV/EPSS feeds can come from internal URLs or a mounted directory (air-gapped).
const security: SecurityDeps = {
  scanner: env.SCANNER_URL && env.SCANNER_TOKEN ? { url: env.SCANNER_URL, token: env.SCANNER_TOKEN } : null,
  renderer,
  registry: { credentials: registryCredentials },
  feeds: { kevUrl: env.SECURITY_KEV_URL ?? null, epssUrl: env.SECURITY_EPSS_URL ?? null, dir: env.SECURITY_FEEDS_DIR ?? null },
  // Signature verification: key signers' public keys from mounted secrets, passed to the scanner per check.
  signatureKeys: signatureKeyReader(env.SIGNATURE_KEYS_DIR),
};
// Direct-driver commands are signed with this key; agents verify with its public half. The file is optional:
// missing or broken, the API runs with signing off (direct deliveries held) and picks it up when it changes.
const signerSource = commandSignerSource(env);
const commandSigner = () => signerSource.current();
commands.setSigningAvailability(() => signerSource.current() !== null);

// The generated agent install (setup): where agents reach this API, and the image they run (the hub's version).
const agentInstall = {
  hubUrl: env.AGENT_HUB_URL ?? env.PUBLIC_URL,
  internalHubUrl: env.AGENT_INTERNAL_URL ?? `http://charthouse-api.${env.POD_NAMESPACE || "charthouse"}.svc.cluster.local:3001`,
  image: env.AGENT_IMAGE ?? `ghcr.io/astryx-labs/charthouse:v${system.hubVersion()}-agent`,
};

// Prometheus (/metrics, METRICS_TOKEN): the hub version as build info, database gauges read at scrape time.
metrics.buildInfo.set({ version: system.hubVersion() }, 1);
const collectGauges = dbGaugeCollector(metrics, () => operations.operationalCounts(db));

let draining = false;
const app = createApp({
  db,
  blobs,
  oci,
  images: imageDeps,
  gitops,
  sources,
  notify,
  renderer,
  security,
  commandSigner,
  commandSigningStatus: () => signerSource.status(),
  agentInstall,
  auth: auth as unknown as AuthLike,
  invites,
  setupOwner,
  authOptions: { sso: !!sso, signUp: env.AUTH_ALLOW_SIGNUP },
  ssoGroups: { configured: !!sso, claim: env.OIDC_GROUPS_CLAIM },
  trustedOrigins: [env.PUBLIC_URL],
  trustedProxyHops: env.TRUSTED_PROXY_HOPS,
  checkDatabase: async () => {
    await db.execute(sql`select 1`);
  },
  isDraining: () => draining,
  // The live stream's one LISTEN connection for this process (postgres.js re-listens after a reconnect).
  listen: (channel, onMessage) => db.$client.listen(channel, onMessage),
  metrics: { token: env.METRICS_TOKEN ?? null, collect: collectGauges },
});

const server = Bun.serve({
  port: env.PORT,
  hostname: env.HOST,
  maxRequestBodySize: 32 * 1024 * 1024,
  fetch(request, bun) {
    // The live stream stays open for a long time: no idle timeout (Bun's default 10 s would cut it).
    if (new URL(request.url).pathname === STREAM_PATH) bun.timeout(request, 0);
    return app.fetch(request);
  },
});
console.log(`[api] Charthouse ${system.hubVersion()} listening on http://${server.hostname}:${server.port} (blobs: ${blobs.kind}${env.METRICS_TOKEN ? ", /metrics on" : ""})`);

// Periodic jobs (jobs.ts): one replica runs each, under a Postgres advisory lock. Off with JOBS=off.
// Image watches run as one of them (automation-jobs.ts), unless IMAGE_WATCH_POLL=false.
const retentionConfig = {
  rolloutDays: env.RETENTION_ROLLOUT_DAYS,
  scanDays: env.RETENTION_SCAN_DAYS,
  issueSnapshotDays: env.RETENTION_ISSUE_SNAPSHOT_DAYS,
  auditDays: env.RETENTION_AUDIT_DAYS ?? null,
  blobGc: env.RETENTION_BLOB_GC,
};
const jobs = startJobs(env, db, standardJobs({ db, blobs, gitops, oci, sources, notify, images: env.IMAGE_WATCH_POLL ? imageDeps : null, security, retention: retentionConfig }));

// SIGTERM drains: /ready turns 503 so the Service stops routing here, in-flight requests finish, the pool closes.
process.on("SIGTERM", async () => {
  draining = true;
  jobs?.stop();
  // Open streams would hold server.stop() forever; EventSource reconnects to another replica.
  app.streams.closeAll();
  await Bun.sleep(5_000);
  await server.stop();
  await db.$client.end({ timeout: 5 });
  process.exit(0);
});
