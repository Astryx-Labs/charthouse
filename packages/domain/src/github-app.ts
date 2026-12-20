/**
 * Charthouse's GitHub App configuration, without restarts.
 *
 * - The App ID is not a secret. It comes from GITHUB_APP_ID on the API when
 *   set (that wins), otherwise from the organization's saved setting
 *   (github_app_settings; the setup wizard and the manifest flow save it).
 * - The private key is never stored. It is read from the mounted secret file
 *   (GITHUB_APP_PRIVATE_KEY_FILE, default DEFAULT_GITHUB_APP_KEY_FILE) on
 *   first use and again whenever the file changes (mtime/size), and the parsed
 *   key is cached in memory. A missing file just means "not configured yet":
 *   the API starts without it, and picks the key up once the secret is
 *   mounted (Kubernetes updates mounted secrets in place).
 */
import { createPrivateKey } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { DomainError } from "./errors";
import type { OrgId } from "./scope";

const { githubAppSettings } = schema;

export const DEFAULT_GITHUB_APP_KEY_FILE = "/var/run/secrets/charthouse/github-app/private-key.pem";
/** A PEM key is a few KiB; anything much larger isn't one. */
const MAX_KEY_BYTES = 64 * 1024;

export type GithubAppCredentials = { appId: string; privateKey: string };

export type KeyState = "missing" | "unreadable" | "invalid" | "ok";
export type KeyStatus = { state: KeyState; path: string; message: string; privateKey: string | null };

export type GithubAppKeySource = { path: string; read(): Promise<KeyStatus> };

type FsDeps = { stat: (p: string) => Promise<{ mtimeMs: number; size: number }>; readFile: (p: string) => Promise<string> };
const nodeFs: FsDeps = { stat: (p) => stat(p), readFile: (p) => readFile(p, "utf8") };

/** Is this a PEM private key Node can sign RS256 with? */
export function parseGithubAppKey(pem: string): { ok: true } | { ok: false; message: string } {
  if (!pem.includes("PRIVATE KEY")) return { ok: false, message: "The file isn't a PEM private key" };
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") return { ok: false, message: `Expected an RSA key (GitHub App keys are RSA), got ${key.asymmetricKeyType}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, message: `The key doesn't parse: ${(err as Error).message}` };
  }
}

/**
 * The key file, re-read when it changes. `read()` stats the file each call
 * (cheap) and only reads and parses it again when mtime or size moved.
 */
export function githubAppKeyFile(path: string = DEFAULT_GITHUB_APP_KEY_FILE, fs: FsDeps = nodeFs): GithubAppKeySource {
  let cached: { mtimeMs: number; size: number; status: KeyStatus } | null = null;
  return {
    path,
    async read() {
      let st: { mtimeMs: number; size: number };
      try {
        st = await fs.stat(path);
      } catch (err) {
        cached = null;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing", path, message: `No key at ${path} yet: mount the secret there`, privateKey: null };
        return { state: "unreadable", path, message: `Can't read ${path}: ${(err as Error).message}`, privateKey: null };
      }
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.status;
      let status: KeyStatus;
      if (st.size > MAX_KEY_BYTES) status = { state: "invalid", path, message: `${path} is larger than a private key`, privateKey: null };
      else {
        try {
          const pem = await fs.readFile(path);
          const parsed = parseGithubAppKey(pem);
          status = parsed.ok ? { state: "ok", path, message: `Read the key at ${path}`, privateKey: pem } : { state: "invalid", path, message: parsed.message, privateKey: null };
        } catch (err) {
          status = { state: "unreadable", path, message: `Can't read ${path}: ${(err as Error).message}`, privateKey: null };
        }
      }
      cached = { mtimeMs: st.mtimeMs, size: st.size, status };
      return status;
    },
  };
}

/** A fixed key (tests, or a key given some other way). */
export function staticGithubAppKey(privateKey: string | null, path = "(in memory)"): GithubAppKeySource {
  return {
    path,
    read: async () => {
      if (!privateKey) return { state: "missing", path, message: "No key", privateKey: null };
      const parsed = parseGithubAppKey(privateKey);
      return parsed.ok ? { state: "ok", path, message: "Key loaded", privateKey } : { state: "invalid", path, message: parsed.message, privateKey: null };
    },
  };
}

/** What the API knows about the App: GITHUB_APP_ID (if set) and where the key file is. */
export type GithubAppSource = { envAppId: string | null; key: GithubAppKeySource };

const APP_ID = /^\d{1,12}$/;

/** The App ID that applies to the organization, and where it came from. */
export async function appIdFor(db: Db, orgId: OrgId, source: GithubAppSource): Promise<{ appId: string | null; from: "env" | "settings" | null; slug: string | null; htmlUrl: string | null }> {
  const [row] = await db.select().from(githubAppSettings).where(eq(githubAppSettings.organizationId, orgId));
  if (source.envAppId) return { appId: source.envAppId, from: "env", slug: row?.appId === source.envAppId ? row.slug : null, htmlUrl: row?.appId === source.envAppId ? row.htmlUrl : null };
  return row ? { appId: row.appId, from: "settings", slug: row.slug, htmlUrl: row.htmlUrl } : { appId: null, from: null, slug: null, htmlUrl: null };
}

/** Save the organization's App ID (owners/admins; checked by the caller). Not a secret. */
export async function saveAppId(db: Db, orgId: OrgId, input: { appId: string; slug?: string | null; htmlUrl?: string | null }, by: string) {
  const appId = input.appId.trim();
  if (!APP_ID.test(appId)) throw new DomainError("INVALID_CHART", "The App ID is a number (on the App's settings page on GitHub)", { problems: [{ field: "appId", message: "Digits only" }] });
  const slug = input.slug && /^[a-z0-9][a-z0-9-]{0,99}$/.test(input.slug) ? input.slug : null;
  const htmlUrl = input.htmlUrl?.startsWith("https://github.com/") ? input.htmlUrl : null;
  const values = { appId, slug, htmlUrl, updatedBy: by, updatedAt: new Date() };
  await db
    .insert(githubAppSettings)
    .values({ organizationId: orgId, ...values })
    .onConflictDoUpdate({ target: githubAppSettings.organizationId, set: values });
}

export async function clearAppId(db: Db, orgId: OrgId) {
  await db.delete(githubAppSettings).where(eq(githubAppSettings.organizationId, orgId));
}

/** Credentials for the organization's repos with auth "app", or null while either half is missing. */
export function githubAppResolver(db: Db, source: GithubAppSource): (orgId: OrgId) => Promise<GithubAppCredentials | null> {
  return async (orgId) => {
    const [{ appId }, key] = await Promise.all([appIdFor(db, orgId, source), source.key.read()]);
    return appId && key.privateKey ? { appId, privateKey: key.privateKey } : null;
  };
}

/** For the settings page and the setup wizard: is the App usable, and if not, which half is missing. */
export async function githubAppStatus(db: Db, orgId: OrgId, source: GithubAppSource) {
  const [id, key] = await Promise.all([appIdFor(db, orgId, source), source.key.read()]);
  return {
    appId: id.appId,
    appIdFrom: id.from,
    slug: id.slug,
    htmlUrl: id.htmlUrl,
    installUrl: id.htmlUrl ? `${id.htmlUrl}/installations/new` : id.slug ? `https://github.com/apps/${id.slug}/installations/new` : null,
    key: { state: key.state, path: key.path, message: key.message },
    configured: !!id.appId && key.state === "ok",
  };
}
