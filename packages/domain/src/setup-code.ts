/**
 * The one-time setup code that lets the first person claim a fresh install.
 *
 * While no user exists, every API replica generates a random code at start
 * (`issueSetupCode`), logs it once and stores only its sha256. The code has 80
 * random bits, formatted `CHS-XXXX-XXXX-XXXX-XXXX` in Crockford base32 (no I,
 * L, O, U), so it can be read from a log and typed. Whoever holds a code can
 * create the first owner and organization (`claimSetupCode`, then Better Auth
 * on the API), exactly once: the claim consumes every code under a row lock,
 * and refuses as soon as any user exists. General sign-up stays off.
 *
 * Attempts are rate-limited per client address and globally
 * (`SetupRateLimiter`); comparisons are constant-time on the hashes.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { isNotNull } from "drizzle-orm";

import { DomainError } from "./errors";

const { setupCodes, user } = schema;

/** Crockford base32: no I, L, O, U, so codes survive being read aloud or retyped. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const SETUP_CODE_PREFIX = "CHS";
/** 16 characters of 5 bits: 80 random bits. */
const CODE_CHARS = 16;

/** A fresh code: `CHS-XXXX-XXXX-XXXX-XXXX` (80 random bits). */
export function generateSetupCode(): string {
  const bytes = randomBytes(10); // 80 bits
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  return `${SETUP_CODE_PREFIX}-${out.match(/.{4}/g)!.join("-")}`;
}

/** The code as typed (any case, dashes and spaces optional; O→0, I/L→1 as Crockford allows), or null when it can't be one. */
export function normalizeSetupCode(input: string): string | null {
  const s = input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  const body = s.length === SETUP_CODE_PREFIX.length + CODE_CHARS && s.startsWith(SETUP_CODE_PREFIX) ? s.slice(SETUP_CODE_PREFIX.length) : s;
  if (body.length !== CODE_CHARS || [...body].some((c) => !ALPHABET.includes(c))) return null;
  return body;
}

export const hashSetupCode = (normalized: string) => createHash("sha256").update(`charthouse-setup:${normalized}`).digest("hex");

/** Does this install still need its first owner (no user at all)? */
export async function needsOwner(db: Db): Promise<boolean> {
  const [u] = await db.select({ id: user.id }).from(user).limit(1);
  return !u;
}

/**
 * At API start: when no user exists, store a new code's hash and return the
 * code (to be logged once). When users exist, clear any leftover codes and
 * return null. Each replica issues its own; any unused one is accepted.
 */
export async function issueSetupCode(db: Db): Promise<string | null> {
  if (!(await needsOwner(db))) {
    await db.delete(setupCodes);
    return null;
  }
  const code = generateSetupCode();
  await db.insert(setupCodes).values({ codeHash: hashSetupCode(normalizeSetupCode(code)!) });
  return code;
}

export type SetupRefusal = "invalid" | "used" | "owner-exists";

const refuse = (reason: SetupRefusal, message: string) => new DomainError("CONFLICT", message, { reason });

/**
 * Check the code and consume every code, atomically: rows are locked, so two
 * concurrent claims can't both pass. Throws DomainError CONFLICT with
 * `data.reason` "invalid" (wrong code), "used" (already claimed) or
 * "owner-exists" (a user exists). Call `releaseSetupCodes` if creating the
 * owner then fails, so the operator can try again.
 */
export async function claimSetupCode(db: Db, code: string, now = new Date()): Promise<void> {
  const normalized = normalizeSetupCode(code);
  const wanted = Buffer.from(hashSetupCode(normalized ?? "-"), "hex");
  await db.transaction(async (tx) => {
    const rows = await tx.select().from(setupCodes).for("update");
    const [u] = await tx.select({ id: user.id }).from(user).limit(1);
    if (u) throw refuse("owner-exists", "This Charthouse already has an owner. Sign in, or ask an admin for an invitation.");
    // Compare against every row, so the time taken doesn't depend on which one matches.
    let match = false;
    for (const r of rows) match = timingSafeEqual(Buffer.from(r.codeHash, "hex"), wanted) || match;
    if (rows.some((r) => r.usedAt)) throw refuse("used", "The setup code was already used.");
    if (!normalized || !match) throw refuse("invalid", "That setup code doesn't match. Copy it from the API's log (it's printed once at start).");
    await tx.update(setupCodes).set({ usedAt: now });
  });
}

/** Undo a claim whose owner couldn't be created (bad input caught late, Better Auth refusal): the codes work again. */
export async function releaseSetupCodes(db: Db): Promise<void> {
  if (!(await needsOwner(db))) return;
  await db.update(setupCodes).set({ usedAt: null }).where(isNotNull(setupCodes.usedAt));
}

/**
 * Attempts per client address and in total, in a sliding window. In memory, per
 * replica: the 80-bit code is what keeps guessing hopeless; this keeps the log
 * and the database quiet.
 */
export class SetupRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private global: number[] = [];

  constructor(private readonly opts: { perClient: number; total: number; windowMs: number; now?: () => number } = { perClient: 5, total: 30, windowMs: 15 * 60_000 }) {}

  /** Record an attempt; false when it is over either limit (then it isn't counted). */
  allow(client: string | null): boolean {
    const now = this.opts.now?.() ?? Date.now();
    const since = now - this.opts.windowMs;
    this.global = this.global.filter((t) => t > since);
    const key = client ?? "unknown";
    const mine = (this.hits.get(key) ?? []).filter((t) => t > since);
    if (mine.length >= this.opts.perClient || this.global.length >= this.opts.total) {
      this.hits.set(key, mine);
      return false;
    }
    mine.push(now);
    this.hits.set(key, mine);
    this.global.push(now);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => t > since)) this.hits.delete(k);
    return true;
  }
}
