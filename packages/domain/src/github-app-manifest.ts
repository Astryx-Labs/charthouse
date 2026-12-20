/**
 * Create Charthouse's GitHub App from a manifest (GitHub's "app manifest"
 * flow), so owners don't click through the App settings by hand.
 *
 * 1. `startManifest`: an owner asks for a manifest. Charthouse returns the
 *    manifest (repository permissions contents:write, pull_requests:write,
 *    metadata:read; webhook off; no events), the github.com URL to post it to,
 *    and a random state value. Only the state's sha256 is stored, bound to
 *    the organization and the owner, single-use, expiring in 10 minutes.
 * 2. GitHub creates the App and redirects to Charthouse with `code` and
 *    `state`.
 * 3. `convertManifest`: the state is consumed (same organization and user,
 *    unused, unexpired), then the code is exchanged at
 *    `POST /app-manifests/{code}/conversions`. The App's id, slug and private
 *    key are returned to be shown once. Charthouse never stores the private
 *    key (nor the client or webhook secrets, which it drops): the owner puts
 *    it in the mounted secret behind GITHUB_APP_PRIVATE_KEY_FILE.
 */
import { createHash, randomBytes } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, eq, isNull, lt } from "drizzle-orm";

import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { githubAppManifestStates } = schema;

export const STATE_TTL_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const GITHUB = "https://github.com";
const GITHUB_API = "https://api.github.com";

export type ManifestDeps = {
  /** The web app's public origin (PUBLIC_URL): the App's homepage and the redirect back. */
  publicUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
};

/** Where GitHub sends the owner back to after creating the App (a page of the web app). */
export const CALLBACK_PATH = "/settings/gitops/github-app";
/** The setup wizard's own page for the same callback (step 2 continues there). */
export const SETUP_CALLBACK_PATH = "/setup/github-app";

const hash = (state: string) => createHash("sha256").update(state).digest("hex");

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export function buildManifest(publicUrl: string, name: string, returnTo: "settings" | "setup" = "settings") {
  const origin = publicUrl.replace(/\/+$/, "");
  return {
    name,
    url: origin,
    // No webhook: Charthouse only calls GitHub, GitHub never calls Charthouse.
    hook_attributes: { url: origin, active: false },
    redirect_url: `${origin}${returnTo === "setup" ? SETUP_CALLBACK_PATH : CALLBACK_PATH}`,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    default_events: [] as string[],
  };
}

/** Owners only (checked by the caller). */
export async function startManifest(db: Db, orgId: OrgId, deps: ManifestDeps, input: { userId: string; githubOrg?: string | null; name?: string | null; returnTo?: "settings" | "setup" }) {
  const githubOrg = input.githubOrg?.trim() || null;
  if (githubOrg && !GITHUB_LOGIN.test(githubOrg)) throw new DomainError("INVALID_CHART", "Not a GitHub organization name", { problems: [{ field: "githubOrg", message: "Letters, digits and single dashes" }] });
  const name = input.name?.trim() || "Charthouse";
  if (name.length > 34 || !/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)) throw new DomainError("INVALID_CHART", "App name: up to 34 letters, digits, spaces, dots, dashes", { problems: [{ field: "name", message: "Invalid App name" }] });

  const now = deps.now?.() ?? Date.now();
  // Housekeeping: expired flows are useless; drop them.
  await db.delete(githubAppManifestStates).where(lt(githubAppManifestStates.expiresAt, new Date(now)));

  const state = randomBytes(32).toString("base64url");
  await db.insert(githubAppManifestStates).values({ stateHash: hash(state), organizationId: orgId, userId: input.userId, githubOrg, createdAt: new Date(now), expiresAt: new Date(now + STATE_TTL_MS) });
  const target = githubOrg ? `${GITHUB}/organizations/${encodeURIComponent(githubOrg)}/settings/apps/new` : `${GITHUB}/settings/apps/new`;
  return { postUrl: `${target}?state=${encodeURIComponent(state)}`, state, manifest: JSON.stringify(buildManifest(deps.publicUrl, name, input.returnTo)) };
}

export type ConvertedApp = { appId: number; slug: string; name: string; htmlUrl: string; installUrl: string; owner: string | null; pem: string };

/** Owners only (checked by the caller). Consumes the state, then exchanges the code. */
export async function convertManifest(db: Db, orgId: OrgId, deps: ManifestDeps, input: { userId: string; code: string; state: string }): Promise<ConvertedApp> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(input.code)) throw new DomainError("CONFLICT", "Invalid code from GitHub");
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(input.state)) throw new DomainError("CONFLICT", "Invalid or expired state: start again from Settings → GitOps repos");

  const now = deps.now?.() ?? Date.now();
  // Single use: mark it used atomically, whatever happens next.
  const [row] = await db
    .update(githubAppManifestStates)
    .set({ usedAt: new Date(now) })
    .where(
      and(
        eq(githubAppManifestStates.stateHash, hash(input.state)),
        eq(githubAppManifestStates.organizationId, orgId),
        eq(githubAppManifestStates.userId, input.userId),
        isNull(githubAppManifestStates.usedAt),
      ),
    )
    .returning({ expiresAt: githubAppManifestStates.expiresAt });
  if (!row || row.expiresAt.getTime() <= now) throw new DomainError("CONFLICT", "Invalid, used or expired state: start again from Settings → GitOps repos");

  const doFetch = deps.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${GITHUB_API}/app-manifests/${input.code}/conversions`, {
      method: "POST",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "charthouse" },
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new DomainError("SOURCE_UNREACHABLE", `GitHub: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new DomainError("SOURCE_UNREACHABLE", "GitHub response too large");
  let data: { id?: number; slug?: string; name?: string; html_url?: string; pem?: string; owner?: { login?: string } | null; message?: string } = {};
  try {
    data = JSON.parse(text || "{}");
  } catch {
    // reported below
  }
  if (!res.ok) throw new DomainError("SOURCE_UNREACHABLE", `GitHub couldn't convert the manifest (${res.status} ${data.message ?? res.statusText}); the code is valid for one hour and once only`);
  if (typeof data.id !== "number" || !data.slug || !data.pem?.includes("PRIVATE KEY")) throw new DomainError("SOURCE_UNREACHABLE", "GitHub's answer has no App id, slug or private key");
  const htmlUrl = data.html_url?.startsWith(`${GITHUB}/`) ? data.html_url : `${GITHUB}/apps/${encodeURIComponent(data.slug)}`;
  // Only what the owner needs; the client and webhook secrets are dropped, the key is never stored.
  return { appId: data.id, slug: data.slug, name: data.name ?? data.slug, htmlUrl, installUrl: `${htmlUrl}/installations/new`, owner: data.owner?.login ?? null, pem: data.pem };
}
