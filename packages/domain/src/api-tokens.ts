/**
 * API tokens for CI and automation: `chk_` + 32 random bytes (base64url).
 * The token is shown once; only its sha256 is stored, with a short prefix to
 * recognise it by. A token acts for its creator in the organization it was
 * made for, limited to its access level and scope (core/access): on every call
 * the API checks level ∩ scope ∩ the creator's CURRENT grants, so demoting or
 * removing a member takes effect on their tokens immediately. A token can't
 * exceed its creator at creation either. Tokens made before levels existed are
 * "legacy" (their creator's access minus what no token may do) and are flagged.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { and, desc, eq, isNull } from "drizzle-orm";

import { describeScope, normalizeScope, tokenCreationProblem, type Scope, type TokenLevel } from "@charthouse/core/access";

import { operatorOrgSecurity, userGrants } from "./access";
import { DomainError } from "./errors";

const { apiTokens, member, user } = schema;

export const TOKEN_PREFIX = "chk_";
const TOKEN = /^chk_[A-Za-z0-9_-]{43}$/;
/** last_used_at is written at most this often per token, so busy CI doesn't write on every call. */
const TOUCH_EVERY_MS = 60_000;
const MAX_TOKENS_PER_USER = 50;

export function generateToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Shape check before any database lookup. */
export function looksLikeToken(value: string | null | undefined): value is string {
  return !!value && TOKEN.test(value);
}

/** Does `token` hash to `hash`? Constant time. */
export function verifyToken(token: string, hash: string): boolean {
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Can a stored token be used at `now`? */
export function tokenUsable(row: { revokedAt: Date | null; expiresAt: Date | null }, now = new Date()): boolean {
  return !row.revokedAt && (!row.expiresAt || row.expiresAt.getTime() > now.getTime());
}

export type ApiTokenView = {
  id: string;
  name: string;
  prefix: string;
  level: TokenLevel;
  scope: Scope;
  scopeText: string;
  /** Made before access levels: acts with its creator's access (minus what no token may do). Flagged in the list. */
  legacy: boolean;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  state: "active" | "expired" | "revoked";
};

const view = (r: typeof apiTokens.$inferSelect, now = new Date()): ApiTokenView => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  level: r.level as TokenLevel,
  scope: normalizeScope(r.scope),
  scopeText: r.level === "legacy" ? "as its creator" : describeScope(r.scope),
  legacy: r.level === "legacy",
  expiresAt: r.expiresAt?.toISOString() ?? null,
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  revokedAt: r.revokedAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
  state: r.revokedAt ? "revoked" : r.expiresAt && r.expiresAt.getTime() <= now.getTime() ? "expired" : "active",
});

export async function listTokens(db: Db, owner: { userId: string; organizationId: string }): Promise<ApiTokenView[]> {
  const rows = await db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.userId, owner.userId), eq(apiTokens.organizationId, owner.organizationId)))
    .orderBy(desc(apiTokens.createdAt));
  return rows.map((r) => view(r));
}

/**
 * Create a token; the plain value is returned once and never again. Its level and scope must not exceed the
 * creator's current access (core/access tokenCreationProblem); a scoped cluster must be the organization's.
 */
export async function createToken(db: Db, owner: { userId: string; organizationId: string }, input: { name: string; expiresInDays: number | null; level: Exclude<TokenLevel, "legacy">; scope?: Scope | null }) {
  const name = input.name.trim();
  if (!name) throw new DomainError("CONFLICT", "Name the token after what uses it (e.g. \"GitHub Actions: release\")");
  const scope = normalizeScope(input.scope);
  if (scope.clusterId) {
    const [c] = await db.select({ id: schema.clusters.id }).from(schema.clusters).where(and(eq(schema.clusters.id, scope.clusterId), eq(schema.clusters.organizationId, owner.organizationId), isNull(schema.clusters.deregisteredAt)));
    if (!c) throw new DomainError("NOT_FOUND", "Cluster not found");
  }
  const creator = await userGrants(db, owner.organizationId, owner.userId);
  if (!creator) throw new DomainError("NOT_FOUND", "Not a member of this organization");
  const problem = tokenCreationProblem(creator.grants, { level: input.level, scope }, { operatorOrgSecurity: await operatorOrgSecurity(db, owner.organizationId) });
  if (problem) throw new DomainError("FORBIDDEN", problem);
  const active = (await listTokens(db, owner)).filter((t) => t.state === "active");
  if (active.length >= MAX_TOKENS_PER_USER) throw new DomainError("CONFLICT", `You have ${active.length} active tokens; revoke some first`);
  const token = generateToken();
  const expiresAt = input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000) : null;
  const [row] = await db
    .insert(apiTokens)
    .values({ userId: owner.userId, organizationId: owner.organizationId, name, prefix: token.slice(0, TOKEN_PREFIX.length + 6), tokenHash: hashToken(token), expiresAt, level: input.level, scope })
    .returning();
  return { token, apiToken: view(row!) };
}

export async function revokeToken(db: Db, owner: { userId: string; organizationId: string }, id: string) {
  const done = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, owner.userId), eq(apiTokens.organizationId, owner.organizationId), isNull(apiTokens.revokedAt)))
    .returning({ id: apiTokens.id });
  if (!done.length) throw new DomainError("NOT_FOUND", "Token not found (or already revoked)");
}

export type TokenSession = { userId: string; email: string; name: string; organizationId: string; tokenId: string };

/**
 * The session a bearer token stands for, or null: unknown, revoked, expired,
 * or its creator is no longer a member of the token's organization.
 */
export async function authenticateToken(db: Db, token: string | null | undefined, now = new Date()): Promise<TokenSession | null> {
  if (!looksLikeToken(token)) return null;
  const [row] = await db
    .select({ t: apiTokens, email: user.email, name: user.name, memberId: member.id })
    .from(apiTokens)
    .innerJoin(user, eq(user.id, apiTokens.userId))
    .leftJoin(member, and(eq(member.userId, apiTokens.userId), eq(member.organizationId, apiTokens.organizationId)))
    .where(eq(apiTokens.tokenHash, hashToken(token)));
  if (!row || !row.memberId || !tokenUsable(row.t, now) || !verifyToken(token, row.t.tokenHash)) return null;
  if (!row.t.lastUsedAt || now.getTime() - row.t.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
    await db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.t.id));
  }
  return { userId: row.t.userId, email: row.email, name: row.name, organizationId: row.t.organizationId, tokenId: row.t.id };
}
