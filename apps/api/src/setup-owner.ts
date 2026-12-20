/**
 * The first owner, created from the browser at /setup instead of the
 * create-owner script. Only while no user exists, and only with the one-time
 * setup code the API logged at start (packages/domain/src/setup-code.ts).
 *
 * Sign-up stays closed: like invitations, a separate Better Auth instance with
 * sign-up on is used for this one call and is never mounted. After the first
 * owner exists every attempt is refused, whatever the code.
 */
import type { Db } from "@charthouse/db";
import { DomainError, setupCode } from "@charthouse/domain";

import { createAuth, type AuthConfig } from "./auth";

export type SetupOwnerInput = { code: string; name: string; email: string; password: string; organization: string };

export class SetupOwnerError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 409 | 410 | 429,
  ) {
    super(message);
  }
}

/** What the API needs for first-run setup; tests pass a fake. */
export type SetupOwnerService = {
  /** Public: only whether an owner is still needed. */
  needsOwner(): Promise<boolean>;
  /** Create the first owner and organization, sign them in, return the session cookies. */
  createOwner(input: SetupOwnerInput): Promise<string[]>;
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateOwnerInput(input: SetupOwnerInput): string | null {
  if (!input.code.trim()) return "Enter the setup code from the API's log";
  if (!input.name.trim() || input.name.length > 100) return "Enter your name";
  if (!EMAIL.test(input.email) || input.email.length > 254) return "Enter a valid email address";
  if (input.password.length < 12) return "Use a password of at least 12 characters";
  if (input.password.length > 128) return "Use a password of at most 128 characters";
  if (!input.organization.trim() || input.organization.length > 63) return "Name your organization (63 characters at most)";
  return null;
}

export const orgSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "org";

const REFUSAL_STATUS = { invalid: 403, used: 410, "owner-exists": 409 } as const;

export function createSetupOwnerService(db: Db, cfg: AuthConfig): SetupOwnerService {
  const signupAuth = createAuth(db, { ...cfg, allowSignUp: true });
  return {
    needsOwner: () => setupCode.needsOwner(db),

    async createOwner(input) {
      const problem = validateOwnerInput(input);
      if (problem) throw new SetupOwnerError(problem, 400);
      try {
        await setupCode.claimSetupCode(db, input.code);
      } catch (err) {
        if (err instanceof DomainError && err.code === "CONFLICT") {
          const reason = (err.data as { reason?: keyof typeof REFUSAL_STATUS } | undefined)?.reason ?? "invalid";
          throw new SetupOwnerError(err.message, REFUSAL_STATUS[reason]);
        }
        throw err;
      }
      try {
        const res = await signupAuth.api.signUpEmail({ body: { email: input.email.trim().toLowerCase(), password: input.password, name: input.name.trim() }, asResponse: true });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { message?: string } | null;
          throw new SetupOwnerError(body?.message ?? "Could not create the account", 400);
        }
        const cookies = res.headers.getSetCookie();
        const headers = new Headers({ cookie: cookies.map((c) => c.split(";")[0]).join("; ") });
        const session = await signupAuth.api.getSession({ headers });
        if (!session) throw new SetupOwnerError("Could not sign in the new owner", 400);
        const org = await signupAuth.api.createOrganization({ body: { name: input.organization.trim(), slug: orgSlug(input.organization), userId: session.user.id } });
        if (org?.id) await signupAuth.api.setActiveOrganization({ body: { organizationId: org.id }, headers });
        return cookies;
      } catch (err) {
        // Nobody was created (or only a half): let the operator try again with the same code.
        await setupCode.releaseSetupCodes(db).catch(() => {});
        throw err;
      }
    },
  };
}
