/**
 * Where a registry credential may be sent, and which organizations may use it.
 *
 * A registry secret (<OCI_SECRETS_DIR>/<ref>/) may carry two optional,
 * non-secret keys besides the credentials:
 *
 * - `hosts`: the registry hosts its credentials may go to, newline- or
 *   comma-separated. Exact host names (`ghcr.io`, `registry.example.com:5000`)
 *   or a `*.` prefix for any subdomain (`*.azurecr.io`). Without it, only the
 *   provider's own well-known hosts are allowed (ghcr: ghcr.io, Docker Hub:
 *   docker.io, ...); a generic or self-hosted provider (generic, harbor) gets
 *   no credentials at all until the operator lists its hosts.
 * - `orgs`: the organization ids or slugs allowed to use the secret. Without
 *   it any organization may (the single-tenant default); multi-org installs
 *   must set it on every registry secret.
 *
 * Checked when a registry is created (registry-auth.ts `registryCredentialCheck`)
 * and on every use: by the credential source before it reads the credentials,
 * and again by the registry client right before it sends them (Basic to the
 * registry, Basic to a token realm).
 */
import { isRegistryProvider, parseEcrHost, PROVIDER_INFO, suggestRegistryProvider, type RegistryProvider } from "@charthouse/core/registry";

import { DomainError } from "./errors";

const DOCKER_HUB = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);

/** Built-in host rules: what a provider's credentials may reach when the secret has no `hosts`. */
const PROVIDER_HOSTS: Record<RegistryProvider, { patterns: string[]; match: (hostname: string) => boolean }> = {
  generic: { patterns: [], match: () => false },
  harbor: { patterns: [], match: () => false },
  ghcr: { patterns: ["ghcr.io"], match: (h) => h === "ghcr.io" },
  chainguard: { patterns: ["cgr.dev"], match: (h) => h === "cgr.dev" },
  dockerhub: { patterns: ["docker.io", "registry-1.docker.io"], match: (h) => DOCKER_HUB.has(h) },
  quay: { patterns: ["quay.io"], match: (h) => h === "quay.io" },
  acr: { patterns: ["*.azurecr.io", "*.azurecr.cn", "*.azurecr.us"], match: (h) => /^[a-z0-9-]+\.azurecr\.(io|cn|us)$/.test(h) },
  gar: { patterns: ["*-docker.pkg.dev", "gcr.io", "*.gcr.io"], match: (h) => /^[a-z0-9-]+-docker\.pkg\.dev$/.test(h) || h === "gcr.io" || /^[a-z0-9-]+\.gcr\.io$/.test(h) },
  ecr: { patterns: ["*.dkr.ecr.*.amazonaws.com"], match: (h) => parseEcrHost(h) !== null },
};

/**
 * Token services (Bearer realms) a provider's registries send clients to,
 * besides the registry host itself.
 */
const PROVIDER_AUTH_HOSTS: Record<RegistryProvider, (hostname: string) => boolean> = {
  generic: () => false,
  harbor: () => false,
  ghcr: (h) => h === "ghcr.io",
  chainguard: (h) => h === "cgr.dev",
  dockerhub: (h) => h === "auth.docker.io",
  quay: (h) => h === "quay.io",
  acr: () => false, // realm on the registry host itself
  gar: () => false, // realm on the registry host itself
  ecr: () => false,
};

export type CredentialBinding = {
  /** Allowed registry host patterns from the secret's `hosts` key; null: the provider's well-known hosts. */
  hosts: string[] | null;
  /** Allowed organization ids/slugs from the secret's `orgs` key; null: any organization. */
  orgs: string[] | null;
};

/** A `hosts`/`orgs` value: newline/comma/space separated, lowercased, empty entries dropped. Null when the key is absent. */
export function parseBindingList(text: string | null | undefined): string[] | null {
  if (text === null || text === undefined) return null;
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const splitHost = (host: string) => {
  const h = host.trim().toLowerCase();
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(h);
  return { hostname: m?.[1] ?? h, port: m?.[2] ?? null };
};

/** Docker Hub's names are one registry: docker.io, index.docker.io and registry-1.docker.io. */
const canonical = (hostname: string) => (DOCKER_HUB.has(hostname) ? "docker.io" : hostname);

/**
 * Does `host` (host[:port]) match a `hosts` entry? Exact names, or `*.suffix`
 * for any subdomain of suffix (not the suffix itself). An entry with a port
 * matches only that port; one without matches any port.
 */
export function hostMatches(host: string, pattern: string): boolean {
  const target = splitHost(host);
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  if (p.startsWith("*.")) {
    const rest = splitHost(p.slice(2));
    if (rest.port && rest.port !== target.port) return false;
    return target.hostname.endsWith(`.${rest.hostname}`) && target.hostname.length > rest.hostname.length + 1;
  }
  const want = splitHost(p);
  if (want.port && want.port !== target.port) return false;
  return canonical(want.hostname) === canonical(target.hostname);
}

/**
 * The provider whose well-known hosts apply: the registry's provider, or for a
 * generic (or unknown) one the provider its host belongs to (a ghcr.io registry
 * saved as generic is still GitHub's). Unknown hosts stay generic.
 */
export function effectiveProvider(provider: string, registryHost: string): RegistryProvider {
  if (isRegistryProvider(provider) && provider !== "generic") return provider;
  return suggestRegistryProvider(registryHost);
}

/** May a credential with these `hosts` (null: provider defaults) be sent to the registry `host`? */
export function registryHostAllowed(host: string, hosts: readonly string[] | null | undefined, provider: string, registryHost = host): boolean {
  if (hosts) return hosts.some((p) => hostMatches(host, p));
  return PROVIDER_HOSTS[effectiveProvider(provider, registryHost)].match(splitHost(host).hostname);
}

/**
 * May Basic credentials go to this token realm? Only the registry host itself,
 * a known token service of the provider (auth.docker.io for Docker Hub), or a
 * host the secret's `hosts` lists.
 */
export function realmHostAllowed(realmHost: string, registryHost: string, hosts: readonly string[] | null | undefined, provider: string): boolean {
  const realm = splitHost(realmHost);
  const registry = splitHost(registryHost);
  if (realm.hostname === registry.hostname && realm.port === registry.port) return true;
  if (PROVIDER_AUTH_HOSTS[effectiveProvider(provider, registryHost)](realm.hostname)) return true;
  return !!hosts && hosts.some((p) => hostMatches(realmHost, p));
}

/** Refuse (INVALID_CHART when `asProblem`, else SOURCE_UNREACHABLE) a registry host the credential isn't allowed for. */
export function assertRegistryHost(ref: string, binding: Pick<CredentialBinding, "hosts">, provider: string, host: string, asProblem = false): void {
  if (registryHostAllowed(host, binding.hosts, provider)) return;
  const eff = effectiveProvider(provider, host);
  const defaults = PROVIDER_HOSTS[eff].patterns;
  let message: string;
  if (binding.hosts) {
    message = `Secret ${ref} may not be sent to ${host}: its hosts key allows ${binding.hosts.length ? binding.hosts.join(", ") : "no hosts"}. Add ${host} to the secret's hosts key if it belongs there.`;
  } else if (!defaults.length) {
    message = `Secret ${ref} has no hosts key, so it can't be used for a ${PROVIDER_INFO[eff].label} registry. Add a hosts key to the secret listing the registry hosts its credentials may be sent to (e.g. ${host}).`;
  } else {
    message = `Secret ${ref} may not be sent to ${host}: without a hosts key, ${PROVIDER_INFO[eff].label} credentials only go to ${defaults.join(", ")}. Add a hosts key to the secret to allow other hosts.`;
  }
  if (asProblem) throw new DomainError("INVALID_CHART", message, { problems: [{ field: "credentialsRef", message }] });
  throw new DomainError("SOURCE_UNREACHABLE", message);
}

/**
 * Refuse an organization the secret's `orgs` key doesn't list, as if the
 * secret didn't exist. No organization (a connection built without one) is
 * refused whenever `orgs` is set.
 */
export async function assertOrgAllowed(ref: string, binding: Pick<CredentialBinding, "orgs">, orgId: string | null | undefined, orgSlug?: (orgId: string) => Promise<string | null>): Promise<void> {
  if (!binding.orgs) return;
  if (orgId) {
    if (binding.orgs.includes(orgId.toLowerCase())) return;
    const slug = orgSlug ? await orgSlug(orgId) : null;
    if (slug && binding.orgs.includes(slug.toLowerCase())) return;
  }
  throw new DomainError("NOT_FOUND", `Secret ${ref} not found`);
}
