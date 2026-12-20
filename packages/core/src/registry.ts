/**
 * Container registry providers: which one a host belongs to, which secret
 * keys each needs, which (non-secret) options each takes, and how tags sort.
 * Pure and client-safe: the web uses it for the provider picker and help.
 */
import { compareSemVer, parseSemVer } from "./semver";

export const REGISTRY_PROVIDERS = ["generic", "ghcr", "chainguard", "dockerhub", "harbor", "quay", "acr", "gar", "ecr"] as const;
export type RegistryProvider = (typeof REGISTRY_PROVIDERS)[number];

export type ProviderInfo = {
  label: string;
  /** Keys of the mounted secret (files under <OCI_SECRETS_DIR>/<credentialsRef>/). */
  secretKeys: string[];
  /** One-line help for the secret. */
  help: string;
  /** Option keys this provider accepts (never secrets). */
  options: string[];
};

const USER_PASS = ["username", "password"];

export const PROVIDER_INFO: Record<RegistryProvider, ProviderInfo> = {
  generic: { label: "Generic (OCI distribution)", secretKeys: USER_PASS, help: "username and password (or token) for the registry's Basic/token auth, and hosts: the registry hosts they may be sent to (required).", options: [] },
  ghcr: { label: "GitHub Container Registry", secretKeys: USER_PASS, help: "username: the GitHub user or bot; password: a token with read:packages (write:packages to publish).", options: [] },
  chainguard: { label: "Chainguard (cgr.dev)", secretKeys: USER_PASS, help: "A pull token: `chainctl auth configure-docker --pull-token` prints the username and password.", options: [] },
  dockerhub: { label: "Docker Hub", secretKeys: USER_PASS, help: "username: the Docker ID; password: a personal or organization access token.", options: [] },
  harbor: { label: "Harbor", secretKeys: USER_PASS, help: "A robot account: username robot$<name>, password its secret; hosts: the Harbor host (required).", options: [] },
  quay: { label: "Quay", secretKeys: USER_PASS, help: "A robot account: username <org>+<robot>, password its token.", options: [] },
  acr: { label: "Azure Container Registry", secretKeys: USER_PASS, help: "A service principal (username: its application/client id, password: a client secret) or a repository-scoped token (its name and password).", options: [] },
  gar: { label: "Google Artifact Registry", secretKeys: ["key.json"], help: "key.json: a service account key with Artifact Registry Reader (Writer to publish). Or access_token: a short-lived OAuth token.", options: [] },
  ecr: { label: "Amazon ECR", secretKeys: ["access_key_id", "secret_access_key"], help: "access_key_id and secret_access_key of an IAM user/role allowed ecr:GetAuthorizationToken and pulls (optional session_token). Charthouse exchanges them for a 12-hour registry token.", options: ["region"] },
};

export const isRegistryProvider = (p: string): p is RegistryProvider => (REGISTRY_PROVIDERS as readonly string[]).includes(p);

const ECR_HOST = /^(\d{12})\.dkr\.ecr(?:-fips)?\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com(?:\.cn)?$/;
export const ECR_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

/** The ECR account and region in a registry host, or null. */
export function parseEcrHost(host: string): { accountId: string; region: string } | null {
  const m = ECR_HOST.exec(host.toLowerCase().replace(/:\d+$/, ""));
  return m ? { accountId: m[1]!, region: m[2]! } : null;
}

/** Suggest a provider from a registry host (or an oci:// URL). Unknown hosts are generic. */
export function suggestRegistryProvider(hostOrUrl: string): RegistryProvider {
  const host = hostOrUrl.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split("/")[0]!.replace(/:\d+$/, "");
  if (host === "ghcr.io") return "ghcr";
  if (host === "cgr.dev") return "chainguard";
  if (host === "docker.io" || host === "registry-1.docker.io" || host === "index.docker.io") return "dockerhub";
  if (host === "quay.io") return "quay";
  if (host.endsWith(".azurecr.io") || host.endsWith(".azurecr.cn") || host.endsWith(".azurecr.us")) return "acr";
  if (host.endsWith(".pkg.dev") || host === "gcr.io" || host.endsWith(".gcr.io")) return "gar";
  if (parseEcrHost(host)) return "ecr";
  return "generic";
}

/** Option keys that look like they hold a secret: refused everywhere. */
const SECRETISH = /pass|secret|token|credential|auth|private|key/i;

/**
 * Validate a provider's options: only known keys, short strings, nothing that
 * looks secret. Returns problems (empty when fine).
 */
export function validateRegistryOptions(provider: RegistryProvider, options: Record<string, unknown>): { field: string; message: string }[] {
  const problems: { field: string; message: string }[] = [];
  const allowed = PROVIDER_INFO[provider].options;
  for (const [k, v] of Object.entries(options)) {
    if (SECRETISH.test(k)) problems.push({ field: `options.${k}`, message: `${k}: credentials never go in options; put them in the secret named by credentialsRef` });
    else if (!allowed.includes(k)) problems.push({ field: `options.${k}`, message: `${PROVIDER_INFO[provider].label} has no option ${k}` });
    else if (typeof v !== "string" || v.length > 100) problems.push({ field: `options.${k}`, message: `${k}: a short string` });
  }
  if (provider === "ecr" && options.region !== undefined && (typeof options.region !== "string" || !ECR_REGION.test(options.region))) {
    problems.push({ field: "options.region", message: "region: an AWS region such as eu-west-1" });
  }
  return problems;
}

/** Image tag versions: SemVer, or loose numeric (1.25, v3, 1.25.3-alpine). */
function looseVersion(tag: string): { nums: number[]; suffix: string } | null {
  const m = /^v?(\d+(?:\.\d+){0,3})(?:[-_+](.*))?$/.exec(tag);
  return m ? { nums: m[1]!.split(".").map(Number), suffix: m[2] ?? "" } : null;
}

/**
 * Newest first: SemVer tags by precedence, then loosely numeric tags by their
 * numbers (a bare 1.25 before 1.25-alpine), then everything else in reverse
 * lexical order (registries list tags lexically, not by date).
 */
export function sortTagsDesc(tags: string[]): string[] {
  return [...tags].sort((a, b) => {
    const sa = parseSemVer(a);
    const sb = parseSemVer(b);
    if (sa && sb) return compareSemVer(sb, sa) || (a < b ? 1 : a > b ? -1 : 0);
    const la = looseVersion(a);
    const lb = looseVersion(b);
    if (la && lb) {
      for (let i = 0; i < Math.max(la.nums.length, lb.nums.length); i++) {
        const d = (lb.nums[i] ?? -1) - (la.nums[i] ?? -1);
        if (d) return d;
      }
      if (!la.suffix !== !lb.suffix) return la.suffix ? 1 : -1;
      return la.suffix < lb.suffix ? 1 : la.suffix > lb.suffix ? -1 : 0;
    }
    if (la) return -1;
    if (lb) return 1;
    return a < b ? 1 : a > b ? -1 : 0;
  });
}
