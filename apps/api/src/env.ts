import { parseAllowList } from "@charthouse/core/net-address";
import { z } from "zod";

/**
 * Every secret the API reads from its environment. The development defaults shipped in compose.full.yaml (and
 * any copied from it) contain DEV_SECRET_MARKER; with NODE_ENV=production the API refuses to start with one,
 * unless CHARTHOUSE_INSECURE_DEV_SECRETS=1 says this is a throwaway local install.
 */
export const SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "OIDC_CLIENT_SECRET",
  "S3_SECRET_ACCESS_KEY",
  "SMTP_URL",
  "METRICS_TOKEN",
  "RENDERER_TOKEN",
  "SCANNER_TOKEN",
] as const;
export const DEV_SECRET_MARKER = "dev-only";

const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  /** The web app's origin, allowed by CORS. */
  PUBLIC_URL: z.url().default("http://localhost:3000"),
  /**
   * Proxies in front of the web app that append to X-Forwarded-For (an ingress controller: 1). The client address
   * for rate limits and the audit log is that many entries from the right; anything left of it is client-supplied.
   */
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(1).max(10).default(1),
  /** Better Auth's signing/encryption secret. From a mounted secret; `openssl rand -base64 32`. */
  BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  /** Open sign-up. Off by default: people get in by invitation (or the create-owner script). */
  AUTH_ALLOW_SIGNUP: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  /** Optional SSO (OIDC). All three or none. */
  OIDC_DISCOVERY_URL: z.url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  /** The ID token claim with the person's groups, read at each SSO sign-in for SSO group → team mappings. */
  OIDC_GROUPS_CLAIM: z.string().min(1).max(100).default("groups"),
  /** Where original chart archives are kept: Postgres (default) or S3-compatible storage such as SeaweedFS. */
  BLOB_STORE: z.enum(["postgres", "s3"]).default("postgres"),
  S3_ENDPOINT: z.url().optional(),
  S3_BUCKET: z.string().min(1).optional(),
  S3_REGION: z.string().min(1).optional(),
  /** From a Kubernetes/SOPS secret mounted as env; never stored in the database. */
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  /** GitOps tokens: <dir>/<credentialsRef>/token, from mounted Kubernetes/SOPS secrets. */
  GITOPS_SECRETS_DIR: z.string().default("/var/run/secrets/charthouse/gitops"),
  /** Extra GitHub Enterprise API hosts Charthouse may call (comma-separated); api.github.com is always allowed. */
  GITOPS_GITHUB_API_HOSTS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((h) => h.trim()).filter(Boolean)),
  /** Self-managed GitLab API hosts Charthouse may call (comma-separated); gitlab.com is always allowed. */
  GITOPS_GITLAB_API_HOSTS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((h) => h.trim()).filter(Boolean)),
  /** Gitea / Forgejo API hosts Charthouse may call (comma-separated); none by default. */
  GITOPS_GITEA_API_HOSTS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((h) => h.trim()).filter(Boolean)),
  /** Registry credentials: <dir>/<credentialsRef>/<key> from mounted secrets (username/password, key.json, access_key_id/secret_access_key per provider). */
  OCI_SECRETS_DIR: z.string().default("/var/run/secrets/charthouse/oci"),
  /** Key signers' public keys (signature verification): <dir>/<secret>/<key>, mounted Kubernetes secrets. */
  SIGNATURE_KEYS_DIR: z.string().default("/var/run/secrets/charthouse/signature-keys"),
  /**
   * Chart source credentials: <dir>/<credentialsRef>/<key> from mounted secrets. Private Helm repos: username +
   * password or token, optional ca.crt; Git sources: token. Every source secret needs a `hosts` key (and may have
   * `orgs`): packages/domain/src/source-credentials.ts.
   */
  SOURCE_SECRETS_DIR: z.string().default("/var/run/secrets/charthouse/sources"),
  /** Poll image watches every minute (one replica at a time). "false" leaves only webhooks and "Check now". */
  IMAGE_WATCH_POLL: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  /**
   * Charthouse's GitHub App (recommended for GitOps repos). The ID is optional here: it can also be saved per
   * organization (setup wizard; this wins when set). The private key file is read on first use and re-read when
   * it changes (mtime), so mounting or rotating the secret needs no restart; a missing file means "not configured yet".
   */
  GITHUB_APP_ID: z.string().regex(/^\d+$/, "GITHUB_APP_ID is the numeric App ID").optional(),
  GITHUB_APP_PRIVATE_KEY_FILE: z.string().min(1).default("/var/run/secrets/charthouse/github-app/private-key.pem"),
  /** Notification channel secrets: <dir>/<secretRef>/url (and /secret, the webhook HMAC key), from mounted secrets. */
  NOTIFY_SECRETS_DIR: z.string().default("/var/run/secrets/charthouse/notify"),
  /**
   * SMTP for email notifications and invitation emails (apps/api/src/mailer.ts). Unset: no email; invite links are
   * copied by hand. SMTP_URL (smtp:// = STARTTLS, smtps:// = TLS; may carry user:password, so set it from a secret),
   * or SMTP_HOST/SMTP_PORT/SMTP_USER with the password in SMTP_PASSWORD_FILE (a mounted secret). SMTP_FROM is required
   * with either. Never stored in the database.
   */
  SMTP_URL: z
    .string()
    .regex(/^smtps?:\/\//, "SMTP_URL must start with smtp:// or smtps://")
    .optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASSWORD_FILE: z.string().min(1).optional(),
  SMTP_TLS: z.enum(["tls", "starttls", "none"]).optional(),
  SMTP_FROM: z.string().min(3).max(320).optional(),
  /** Periodic jobs (apps/api/src/jobs.ts): on by default, `off` to run none in this process. Never run when NODE_ENV=test. */
  JOBS: z.enum(["on", "off"]).default("on"),
  /**
   * Data retention (packages/domain/src/retention.ts), days; 0 keeps forever. The daily `retention` job applies them.
   * Rollout events and finished commands of rollouts that ended this long ago; superseded image scans; the
   * Overview's issue snapshots. The audit log (audit_events, command_audit) is kept forever unless RETENTION_AUDIT_DAYS is set.
   */
  RETENTION_ROLLOUT_DAYS: z.coerce.number().int().min(0).default(180),
  RETENTION_SCAN_DAYS: z.coerce.number().int().min(0).default(90),
  RETENTION_ISSUE_SNAPSHOT_DAYS: z.coerce.number().int().min(0).default(90),
  RETENTION_AUDIT_DAYS: z.coerce.number().int().min(1).optional(),
  /** Blob store garbage collection of archives no chart version references (7-day grace): log only, delete, or off. */
  RETENTION_BLOB_GC: z.enum(["dry-run", "delete", "off"]).default("dry-run"),
  /**
   * GET /metrics (Prometheus) needs `Authorization: Bearer <METRICS_TOKEN>`; unset, /metrics is 404. From a secret.
   * The web app never proxies /metrics, so it is only reachable on the cluster network.
   */
  METRICS_TOKEN: z.string().min(32, "METRICS_TOKEN must be at least 32 characters").optional(),
  /** The sandboxed renderer (apps/renderer), e.g. http://charthouse-renderer:8090. Unset: rendered checks are off. */
  RENDERER_URL: z.url().optional(),
  /** Shared with the renderer; from a mounted secret. */
  RENDERER_TOKEN: z.string().min(32, "RENDERER_TOKEN must be at least 32 characters").optional(),
  /** The image scanner (apps/scanner), e.g. http://charthouse-scanner:8091. Unset: versions list images and misconfigurations, nothing is scanned. */
  SCANNER_URL: z.url().optional(),
  /** Shared with the scanner; from a mounted secret. */
  SCANNER_TOKEN: z.string().min(32, "SCANNER_TOKEN must be at least 32 characters").optional(),
  /** Feed overrides for air-gapped installs: internal copies of the CISA KEV JSON and FIRST EPSS CSV(.gz)... */
  SECURITY_KEV_URL: z.url().optional(),
  SECURITY_EPSS_URL: z.url().optional(),
  /** ...or a mounted directory with kev.json and epss.csv.gz (or epss.csv): nothing is downloaded then. */
  SECURITY_FEEDS_DIR: z.string().optional(),
  /**
   * Ed25519 private key (PKCS#8 PEM) that signs direct-driver agent commands, from a mounted secret.
   * Unset outside production: a dev key is generated into .dev/. Unset in production: direct commands stay queued.
   */
  COMMAND_SIGNING_KEY_FILE: z.string().optional(),
  /**
   * Where agents reach this API's /api/agent/* (the generated agent install points them here, and the install
   * command downloads the bundle from it). Default: PUBLIC_URL (the web app proxies /api/agent/*).
   */
  AGENT_HUB_URL: z.url().optional(),
  /** The in-cluster address of this API, for an agent in the cluster Charthouse runs in. Default: http://charthouse-api.<POD_NAMESPACE or charthouse>.svc.cluster.local:3001. */
  AGENT_INTERNAL_URL: z.url().optional(),
  POD_NAMESPACE: z.string().optional(),
  /** The agent image the generated install uses. Default: ghcr.io/astryx-labs/charthouse:v<hub version>-agent. */
  AGENT_IMAGE: z.string().min(1).optional(),
  /** Development only: bare repos under this directory can be used as GitOps repos (provider "local"). */
  GITOPS_LOCAL_ROOT: z.string().optional(),
  /**
   * The SSRF guard's allow-list (packages/domain/src/safe-fetch.ts reads it from the environment): host names
   * (`*.corp.example` for subdomains), IPs and CIDRs that user-supplied URLs (Helm repos, registries, webhooks)
   * may reach although they resolve to private, loopback or link-local addresses. Empty: public addresses only.
   */
  CHARTHOUSE_FETCH_ALLOW_PRIVATE: z
    .string()
    .default("")
    .refine((v) => parseAllowList(v).invalid.length === 0, { message: "CHARTHOUSE_FETCH_ALLOW_PRIVATE: every item must be a host name, IP or CIDR" }),
  /** "1": allow the known development secrets under NODE_ENV=production (compose.full.yaml only; never a real install). */
  CHARTHOUSE_INSECURE_DEV_SECRETS: z.enum(["0", "1"]).default("0").transform((v) => v === "1"),
}).superRefine((e, ctx) => {
  if (e.NODE_ENV === "production" && !e.CHARTHOUSE_INSECURE_DEV_SECRETS) {
    for (const k of SECRET_ENV_KEYS) {
      if (e[k]?.includes(DEV_SECRET_MARKER)) {
        ctx.addIssue({ code: "custom", path: [k], message: `${k} is a development value ("${DEV_SECRET_MARKER}"); set a real secret, or CHARTHOUSE_INSECURE_DEV_SECRETS=1 for a local throwaway install` });
      }
    }
  }
  const oidc = [e.OIDC_DISCOVERY_URL, e.OIDC_CLIENT_ID, e.OIDC_CLIENT_SECRET].filter(Boolean).length;
  if (oidc > 0 && oidc < 3) ctx.addIssue({ code: "custom", path: ["OIDC_DISCOVERY_URL"], message: "Set OIDC_DISCOVERY_URL, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET together" });
  if (e.GITOPS_LOCAL_ROOT && e.NODE_ENV === "production") ctx.addIssue({ code: "custom", path: ["GITOPS_LOCAL_ROOT"], message: "Local GitOps repos are for development only" });
  if (!!e.SCANNER_URL !== !!e.SCANNER_TOKEN) ctx.addIssue({ code: "custom", path: ["SCANNER_URL"], message: "Set SCANNER_URL and SCANNER_TOKEN together" });
  if (!!e.RENDERER_URL !== !!e.RENDERER_TOKEN) ctx.addIssue({ code: "custom", path: ["RENDERER_URL"], message: "Set RENDERER_URL and RENDERER_TOKEN together" });
  if (e.SMTP_URL && e.SMTP_HOST) ctx.addIssue({ code: "custom", path: ["SMTP_URL"], message: "Set SMTP_URL or SMTP_HOST, not both" });
  if ((e.SMTP_URL || e.SMTP_HOST) && !e.SMTP_FROM) ctx.addIssue({ code: "custom", path: ["SMTP_FROM"], message: "SMTP_FROM is required when SMTP is configured" });
  if (e.SMTP_FROM && /[\r\n]/.test(e.SMTP_FROM)) ctx.addIssue({ code: "custom", path: ["SMTP_FROM"], message: "SMTP_FROM must be one line" });
  if (e.BLOB_STORE !== "s3") return;
  for (const k of ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const) {
    if (!e[k]) ctx.addIssue({ code: "custom", path: [k], message: `${k} is required when BLOB_STORE=s3` });
  }
});

export type Env = z.infer<typeof Env>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = Env.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${lines}`);
  }
  return parsed.data;
}
