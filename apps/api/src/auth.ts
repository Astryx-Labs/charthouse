/**
 * Better Auth for Charthouse, served by the API at /api/auth and proxied by
 * the web app on its own origin (so cookies are first-party there).
 *
 * - Email + password, sign-up off by default: access is by invitation.
 * - Optional SSO over OIDC (generic OAuth, provider id "sso") when OIDC_* is set.
 *   SSO signs in existing accounts only: it never creates one (so it can't get
 *   around invitations, and on a fresh install it can't create a user before
 *   the first owner exists). At each SSO sign-in the ID token's groups claim
 *   (OIDC_GROUPS_CLAIM) updates the person's SSO-fed team memberships in the
 *   organizations they already belong to (domain access.syncSsoGroups); a
 *   mapped group never lets anyone in.
 * - Rate limits on every /api/auth route, strict on sign-in (in memory, per
 *   replica; keyed by the client address app.ts resolves, CLIENT_IP_HEADER).
 * - Organization plugin: members and their organization role (owner, admin,
 *   member, approver, viewer; core/access reads "member" as Operator). Only
 *   owners and admins manage members, as before: approver and viewer have
 *   member's (no) organization permissions here, and Charthouse's own checks
 *   (core/access) decide everything else. A user without a membership can sign
 *   in but can't use the API.
 * - Invitations: at most invitations.INVITES_PER_HOUR new ones per organization
 *   per hour. With SMTP configured (SMTP_*, mailer.ts) the link is emailed to the
 *   invited address in the background; the copy-the-link fallback always works.
 * - OAuth tokens are encrypted at rest; the auth secret and OIDC client
 *   secret come from env (a mounted secret), never the database.
 */
import { schema, type Db } from "@charthouse/db";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { genericOAuth, organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "better-auth/plugins/organization/access";
import { access, apiTokens, audit, invitations, singleOperator, type Mailer } from "@charthouse/domain";
import { and, asc, eq } from "drizzle-orm";

/**
 * The client address Better Auth rate-limits by. The API sets it on every
 * /api/auth request from the trusted end of X-Forwarded-For (app.ts,
 * clientIp) after dropping whatever the caller sent under this name.
 */
/** Better Auth organization roles: its defaults plus approver and viewer, which (like member) manage nothing there. */
const orgAc = createAccessControl(defaultStatements);

export const CLIENT_IP_HEADER = "x-charthouse-client-ip";

/**
 * Better Auth's limits, per client address and path. In memory: Charthouse
 * runs one API replica, and there's no shared store (with more replicas each
 * keeps its own counters, so the effective limit multiplies).
 */
export const AUTH_RATE_LIMIT = {
  enabled: true,
  storage: "memory" as const,
  window: 60,
  max: 100,
  customRules: {
    // Password guessing: 5 tries per minute per address (Better Auth's default is 3 per 10 s, i.e. 18/min).
    "/sign-in/email": { window: 60, max: 5 },
    // SSO start and callback: a person clicks this a few times at most.
    "/sign-in/social": { window: 60, max: 10 },
    "/sign-in/oauth2": { window: 60, max: 10 },
    "/oauth2/callback/*": { window: 60, max: 10 },
    "/sign-up/email": { window: 60, max: 5 },
    "/change-password": { window: 60, max: 5 },
    // Invitations (and resends, which email again): a person invites a few people at a time.
    "/organization/invite-member": { window: 60, max: 10 },
  },
};

/**
 * The SSO provider. `disableSignUp` (not `disableImplicitSignUp`, which the
 * browser can override with `requestSignUp: true`) makes Better Auth refuse
 * to create a user for an identity it doesn't know; invited people accept
 * their invitation first, then SSO signs them in (linked by verified email).
 */
export function ssoProvider(sso: NonNullable<AuthConfig["sso"]>) {
  return {
    providerId: "sso",
    discoveryUrl: sso.discoveryUrl,
    clientId: sso.clientId,
    clientSecret: sso.clientSecret,
    scopes: ["openid", "email", "profile"],
    disableSignUp: true,
    disableImplicitSignUp: true,
  };
}

export type AuthConfig = {
  secret: string;
  /** The web app's origin: Better Auth's callbacks and redirects go through it. */
  baseURL: string;
  trustedOrigins: string[];
  allowSignUp: boolean;
  sso?: { discoveryUrl: string; clientId: string; clientSecret: string; groupsClaim?: string };
  /** SMTP for invitation emails; null or absent: links are copied by hand. */
  mailer?: Mailer | null;
};

export function createAuth(db: Db, cfg: AuthConfig) {
  const inviteMail = { mailer: cfg.mailer ?? null, publicUrl: cfg.baseURL, limiter: invitations.inviteEmailLimiter() };
  return betterAuth({
    secret: cfg.secret,
    baseURL: cfg.baseURL,
    basePath: "/api/auth",
    trustedOrigins: cfg.trustedOrigins,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        organization: schema.organization,
        member: schema.member,
        invitation: schema.invitation,
      },
    }),
    emailAndPassword: { enabled: true, disableSignUp: !cfg.allowSignUp, minPasswordLength: 12 },
    account: { encryptOAuthTokens: true },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    rateLimit: AUTH_RATE_LIMIT,
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
    plugins: [
      organization({
        allowUserToCreateOrganization: false,
        ac: orgAc,
        roles: { owner: ownerAc, admin: adminAc, member: memberAc, approver: orgAc.newRole(memberAc.statements), viewer: orgAc.newRole(memberAc.statements) },
        // Email the link when SMTP is configured, in the background (the invitation never waits on, or fails
        // because of, mail). The outcome goes to the audit log; the link stays copyable in Settings > Members.
        ...(cfg.mailer
          ? {
              sendInvitationEmail: async (data: { id: string; email: string; role: string; organization: { id: string; name: string }; invitation: { expiresAt: Date }; inviter: { user: { id: string; name: string } } }) => {
                void (async () => {
                  const out = await invitations.sendInvitationEmail(inviteMail, {
                    id: data.id,
                    email: data.email,
                    role: data.role,
                    organizationId: data.organization.id,
                    organizationName: data.organization.name,
                    inviterName: data.inviter.user.name,
                    expiresAt: new Date(data.invitation.expiresAt),
                  });
                  await audit.tryRecordAudit(db, data.organization.id, {
                    actor: { kind: "person", id: data.inviter.user.id, label: data.inviter.user.name },
                    action: "member.invite_email",
                    resourceType: "member",
                    resourceId: data.id,
                    resourceLabel: data.email,
                    summary: out.emailed ? `Emailed the invitation to ${data.email}` : `Couldn't email the invitation to ${data.email}: ${out.message}`,
                    after: { emailed: out.emailed },
                  });
                })().catch((err) => console.error("[auth] invitation email", (err as Error).message));
              },
            }
          : {}),
        // Membership changes go to the audit log (emails and roles only).
        organizationHooks: {
          // Per-organization invitation rate limit (Better Auth's own limits are per client address).
          beforeCreateInvitation: async ({ organization: o }) => {
            if (!(await invitations.invitationAllowed(db, o.id))) throw new APIError("TOO_MANY_REQUESTS", { message: `At most ${invitations.INVITES_PER_HOUR} invitations per hour per organization; try again later` });
          },
          afterCreateInvitation: async ({ invitation, inviter, organization: o }) => {
            await audit.tryRecordAudit(db, o.id, { actor: { kind: "person", id: inviter.id, label: inviter.name }, action: "member.invite", resourceType: "member", resourceId: invitation.id, resourceLabel: invitation.email, summary: `Invited ${invitation.email} as ${invitation.role}`, after: { email: invitation.email, role: invitation.role } });
            // A second person is coming: single-operator mode ends (they can approve direct plans).
            await singleOperator.turnOffForNewMember(db, o.id, `${inviter.name} invited ${invitation.email}`, { kind: "person", id: inviter.id, label: inviter.name });
          },
          afterAcceptInvitation: async ({ user, member, organization: o }) => {
            await audit.tryRecordAudit(db, o.id, { actor: { kind: "person", id: user.id, label: user.name }, action: "member.join", resourceType: "member", resourceId: member.id, resourceLabel: user.email, summary: `${user.email} accepted the invitation and joined as ${member.role}` });
            await singleOperator.turnOffForNewMember(db, o.id, `${user.email} joined the organization`, { kind: "person", id: user.id, label: user.name });
          },
          afterUpdateMemberRole: async ({ member, previousRole, user, organization: o }) =>
            audit.tryRecordAudit(db, o.id, { actor: { kind: "person", id: null, label: "an owner or admin" }, action: "member.role", resourceType: "member", resourceId: member.id, resourceLabel: user.email, summary: `Changed ${user.email}'s role from ${previousRole} to ${member.role}`, before: { role: previousRole }, after: { role: member.role } }),
          afterRemoveMember: async ({ member, user, organization: o }) =>
            audit.tryRecordAudit(db, o.id, { actor: { kind: "person", id: null, label: "an owner or admin" }, action: "member.remove", resourceType: "member", resourceId: member.id, resourceLabel: user.email, summary: `Removed ${user.email} (${member.role}) from the organization`, before: { email: user.email, role: member.role } }),
        },
      }),
      ...(cfg.sso
        ? [
            genericOAuth({ config: [ssoProvider(cfg.sso)] }),
          ]
        : []),
    ],
    databaseHooks: {
      // SSO sign-in (Better Auth writes the account with the fresh ID token): refresh SSO-fed team memberships.
      account: {
        create: { after: async (a) => syncSsoTeams(db, a as SsoAccount, cfg.sso?.groupsClaim) },
        update: { after: async (a) => syncSsoTeams(db, a as SsoAccount, cfg.sso?.groupsClaim) },
      },
      session: {
        create: {
          // Start every session in the user's first organization, so the API knows whose data it is.
          before: async (s) => {
            const [m] = await db
              .select({ organizationId: schema.member.organizationId })
              .from(schema.member)
              .where(eq(schema.member.userId, s.userId))
              .orderBy(asc(schema.member.createdAt))
              .limit(1);
            return { data: { ...s, activeOrganizationId: m?.organizationId ?? null } };
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

type SsoAccount = { providerId?: string; userId?: string; idToken?: string | null } | null;

/**
 * Team memberships from the SSO groups claim, at sign-in only (an account write with an ID token from the
 * "sso" provider). Never creates a user or a membership, never fails the sign-in; each change is audited.
 */
export async function syncSsoTeams(db: Db, a: SsoAccount, claim = "groups"): Promise<void> {
  if (!a || a.providerId !== "sso" || !a.userId) return;
  const groups = access.groupsFromIdToken(a.idToken, claim);
  if (!groups) return;
  try {
    const changes = await access.syncSsoGroups(db, a.userId, groups);
    for (const c of changes) {
      await audit.tryRecordAudit(db, c.organizationId, {
        actor: { kind: "automation", id: null, label: "SSO sign-in" },
        action: "team.sso_sync",
        resourceType: "member",
        resourceId: a.userId,
        summary: `SSO groups at sign-in: ${[c.added.length ? `added to ${c.added.map((t) => `team ${t}`).join(", ")}` : "", c.removed.length ? `removed from ${c.removed.map((t) => `team ${t}`).join(", ")}` : ""].filter(Boolean).join("; ")}`,
        after: { added: c.added, removed: c.removed },
      });
    }
  } catch (err) {
    console.error("[auth] SSO group sync", (err as Error).message);
  }
}

/** What the API needs from Better Auth; tests pass a fake. */
export type AuthLike = {
  handler: (req: Request) => Promise<Response>;
  api: {
    getSession: (opts: { headers: Headers }) => Promise<{ user: { id: string; email: string; name: string }; session: { activeOrganizationId?: string | null; createdAt?: Date | string } } | null>;
    /** Better Auth's /verify-password (the signed-in user's password); throws when it's wrong. */
    verifyPassword?: (opts: { headers: Headers; body: { password: string } }) => Promise<unknown>;
  };
};

/** Without a password (SSO), a sign-in this recent confirms instead. */
export const REAUTH_FRESH_MS = 10 * 60_000;
/** Wrong passwords per person per window before re-authentication is refused for a while. */
const defaultReauthFailures = singleOperator.reauthLimiter();

/**
 * Re-authenticate the signed-in person on this request (single-operator approvals): their password, checked by
 * Better Auth and never stored or logged; or, for an account without a password, a session started in the last
 * REAUTH_FRESH_MS. Never for API tokens. A few wrong passwords lock it for a while.
 */
export async function reauthenticate(
  auth: AuthLike,
  db: Db,
  headers: Headers,
  password: string | undefined,
  opts: { now?: Date; hasPassword?: (userId: string) => Promise<boolean>; limiter?: ReturnType<typeof singleOperator.reauthLimiter> } = {},
): Promise<boolean> {
  if (/^Bearer\s+/i.test(headers.get("authorization") ?? "")) return false;
  const s = await auth.api.getSession({ headers });
  if (!s) return false;
  const now = opts.now ?? new Date();
  const reauthFailures = opts.limiter ?? defaultReauthFailures;
  if (await (opts.hasPassword ?? ((id: string) => singleOperator.hasPassword(db, id)))(s.user.id)) {
    if (!password || !auth.api.verifyPassword || !reauthFailures.allowed(s.user.id)) return false;
    try {
      await auth.api.verifyPassword({ headers, body: { password } });
      return true;
    } catch {
      reauthFailures.fail(s.user.id);
      return false;
    }
  }
  const created = s.session.createdAt ? new Date(s.session.createdAt) : null;
  return !!created && now.getTime() - created.getTime() <= REAUTH_FRESH_MS;
}

/** `via: "token"`: an API token (`Authorization: Bearer chk_…`) standing in for its creator. */
export type SessionInfo = { userId: string; email: string; name: string; organizationId: string | null; via?: "session" | "token"; /** The API token (via "token"): its level and scope bound every check. */ tokenId?: string };

// ---------------------------------------------------------------------------
// Invitations

export type InvitationView = {
  id: string;
  organizationName: string;
  email: string;
  role: string;
  status: "pending" | "accepted" | "rejected" | "canceled" | "expired";
  /** Whether an account with the invited email already exists (then: sign in and accept). */
  accountExists: boolean;
};

export class InviteError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 410,
  ) {
    super(message);
  }
}

/** What the API needs for invitations; tests pass a fake. */
export type InviteService = {
  get(id: string): Promise<InvitationView | null>;
  /** Create the invited account, join the organization, and return the session cookies. */
  acceptAsNewUser(id: string, input: { name: string; password: string }): Promise<string[]>;
};

/**
 * Sign-up stays closed: the only way to create an account is to hold a valid
 * invitation, and the account's email is the invited one. A separate auth
 * instance with sign-up on is used for that one call and is never mounted.
 */
export function createInviteService(db: Db, cfg: AuthConfig): InviteService {
  const signupAuth = createAuth(db, { ...cfg, allowSignUp: true });

  async function load(id: string) {
    const [row] = await db
      .select({
        id: schema.invitation.id,
        email: schema.invitation.email,
        role: schema.invitation.role,
        status: schema.invitation.status,
        expiresAt: schema.invitation.expiresAt,
        organizationId: schema.invitation.organizationId,
        organizationName: schema.organization.name,
      })
      .from(schema.invitation)
      .innerJoin(schema.organization, eq(schema.organization.id, schema.invitation.organizationId))
      .where(eq(schema.invitation.id, id));
    return row ?? null;
  }

  async function accountExists(email: string) {
    const [u] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email.toLowerCase()));
    return !!u;
  }

  return {
    async get(id) {
      const row = await load(id);
      if (!row) return null;
      const expired = row.status === "pending" && row.expiresAt.getTime() < Date.now();
      return {
        id: row.id,
        organizationName: row.organizationName,
        email: row.email,
        role: row.role ?? "member",
        status: expired ? "expired" : (row.status as InvitationView["status"]),
        accountExists: await accountExists(row.email),
      };
    },

    async acceptAsNewUser(id, { name, password }) {
      const row = await load(id);
      if (!row) throw new InviteError("Invitation not found", 404);
      if (row.status !== "pending") throw new InviteError(`This invitation was already ${row.status}`, 410);
      if (row.expiresAt.getTime() < Date.now()) throw new InviteError("This invitation has expired; ask for a new one", 410);
      if (!name.trim()) throw new InviteError("Enter your name", 400);
      if (password.length < 12) throw new InviteError("Use a password of at least 12 characters", 400);
      if (await accountExists(row.email)) throw new InviteError("An account with this email already exists: sign in, then open the link again", 409);

      const res = await signupAuth.api.signUpEmail({ body: { email: row.email, password, name: name.trim() }, asResponse: true });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new InviteError(body?.message ?? "Could not create the account", 400);
      }
      const cookies = res.headers.getSetCookie();
      const headers = new Headers({ cookie: cookies.map((c) => c.split(";")[0]).join("; ") });
      await signupAuth.api.acceptInvitation({ body: { invitationId: id }, headers });
      await signupAuth.api.setActiveOrganization({ body: { organizationId: row.organizationId }, headers });
      return cookies;
    },
  };
}

export async function sessionFrom(auth: AuthLike, headers: Headers): Promise<SessionInfo | null> {
  const s = await auth.api.getSession({ headers });
  if (!s) return null;
  return { userId: s.user.id, email: s.user.email, name: s.user.name, organizationId: s.session.activeOrganizationId ?? null };
}

/**
 * The caller: an API token when the request carries `Authorization: Bearer chk_…`
 * (then cookies are ignored, and a bad token is simply no session), otherwise
 * the Better Auth session cookie.
 */
export async function sessionOrToken(auth: AuthLike, db: Db, headers: Headers): Promise<SessionInfo | null> {
  const bearer = headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (bearer?.startsWith(apiTokens.TOKEN_PREFIX)) {
    const t = await apiTokens.authenticateToken(db, bearer);
    return t ? { userId: t.userId, email: t.email, name: t.name, organizationId: t.organizationId, via: "token", tokenId: t.tokenId } : null;
  }
  const s = await sessionFrom(auth, headers);
  if (!s) return null;
  // The active organization scopes every read and write, so it must still be one the user belongs to
  // (a member removed after signing in keeps a session whose active organization is stale).
  if (s.organizationId) {
    const [m] = await db
      .select({ id: schema.member.id })
      .from(schema.member)
      .where(and(eq(schema.member.userId, s.userId), eq(schema.member.organizationId, s.organizationId)));
    if (!m) return { ...s, organizationId: null, via: "session" };
  }
  return { ...s, via: "session" };
}
