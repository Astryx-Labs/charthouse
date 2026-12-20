/**
 * Roles and access: the viewer's own capabilities (to disable buttons with a
 * reason), Check access, teams, role bindings and SSO group → team mappings.
 * Rules: core/access.ts. Merged into the main contract in ./index.ts.
 *
 * Reading your own access and checking yourself (or your own tokens) is any
 * member's; checking someone else is owners' and admins'. Teams, bindings and
 * mappings change only with the people capability (Owner), from a signed-in
 * session (never an API token), and every change is in the audit log.
 */
import { oc } from "@orpc/contract";
import { z } from "zod";

const base = oc.errors({
  UNAUTHORIZED: { status: 401, message: "Sign in required" },
  FORBIDDEN: { status: 403, message: "Not allowed" },
  NOT_FOUND: { status: 404, message: "Not found" },
  CONFLICT: { status: 409, message: "Conflict" },
});
const ok = z.object({ ok: z.literal(true) });

export const AccessRole = z.enum(["owner", "admin", "operator", "approver", "viewer"]);
export type AccessRole = z.infer<typeof AccessRole>;
export const BindableRole = z.enum(["admin", "operator", "approver", "viewer"]);
export const AccessAction = z.enum(["read", "plan", "approve", "deliver", "import", "author", "security", "clusters", "settings", "people"]);
export type AccessAction = z.infer<typeof AccessAction>;
export const TokenLevel = z.enum(["read", "plan", "deliver", "publish", "legacy"]);
export type TokenLevel = z.infer<typeof TokenLevel>;
export const NewTokenLevel = z.enum(["read", "plan", "deliver", "publish"]);

const LabelMap = z.record(z.string().min(1).max(253), z.string().max(63));
/** Where a grant applies: every condition set must hold; none = the whole organization. */
export const AccessScope = z.object({
  environment: z.string().max(63).nullish(),
  labels: LabelMap.nullish(),
  clusterId: z.uuid().nullish(),
});
export type AccessScope = z.infer<typeof AccessScope>;

export const AccessDecision = z.object({ allowed: z.boolean(), reason: z.string() });
export type AccessDecision = z.infer<typeof AccessDecision>;

export const ViewerAccess = z.object({
  roles: z.array(AccessRole),
  grants: z.array(z.object({ role: AccessRole, securityOnly: z.boolean(), scopeText: z.string(), from: z.string() })),
  /** Per action: allowed organization-wide (organization actions) or in some scope (cluster actions), with why. */
  can: z.record(AccessAction, AccessDecision),
  /** An API token is calling (tokens never manage access). */
  viaToken: z.boolean(),
});
export type ViewerAccess = z.infer<typeof ViewerAccess>;

export const AccessSubject = z.discriminatedUnion("kind", [z.object({ kind: z.literal("user"), userId: z.string().min(1) }), z.object({ kind: z.literal("token"), tokenId: z.uuid() })]);

export const AccessCheckResult = z.object({
  allowed: z.boolean(),
  summary: z.string(),
  clusters: z.array(AccessDecision.extend({ clusterId: z.uuid(), cluster: z.string(), environment: z.string().nullable() })),
  org: AccessDecision.nullable(),
  /** Rules that apply beyond roles ("nobody approves their own plan"). */
  rules: z.array(z.string()),
});
export type AccessCheckResult = z.infer<typeof AccessCheckResult>;

export const Team = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), source: z.enum(["manual", "sso"]) })),
  ssoGroups: z.array(z.string()),
});
export type Team = z.infer<typeof Team>;

export const RoleBinding = z.object({
  /** Null: an organization role (Better Auth membership), changed in People and roles. */
  id: z.uuid().nullable(),
  who: z.discriminatedUnion("kind", [z.object({ kind: z.literal("person"), userId: z.string(), name: z.string(), email: z.string() }), z.object({ kind: z.literal("team"), teamId: z.uuid(), name: z.string() })]),
  role: AccessRole,
  securityOnly: z.boolean(),
  scope: AccessScope,
  scopeText: z.string(),
  from: z.string(),
  createdAt: z.string().nullable(),
});
export type RoleBinding = z.infer<typeof RoleBinding>;

export const SsoMapping = z.object({ id: z.uuid(), group: z.string(), teamId: z.uuid(), team: z.string() });
export type SsoMapping = z.infer<typeof SsoMapping>;

export const accessContract = {
  access: {
    /** The caller's own grants and what they may do (person or token). */
    me: base.output(ViewerAccess),
    /** People and tokens the Check access panel offers: everyone for owners and admins, otherwise yourself and your tokens. */
    subjects: base.output(
      z.object({
        people: z.array(z.object({ id: z.string(), name: z.string(), email: z.string(), memberRole: z.string() })),
        tokens: z.array(z.object({ id: z.uuid(), name: z.string(), level: TokenLevel, creatorId: z.string(), creator: z.string() })),
      }),
    ),
    /**
     * Who can do what, and why: per cluster for cluster actions (a rollout target checks every cluster it touches
     * and the approval rules), organization-wide otherwise.
     */
    check: base
      .input(
        z.object({
          subject: AccessSubject,
          action: AccessAction,
          target: z.object({ clusterIds: z.array(z.uuid()).max(500).optional(), rolloutRef: z.string().max(40).optional(), environment: z.string().max(63).optional() }).optional(),
        }),
      )
      .output(AccessCheckResult),
    teams: base.output(z.array(Team)),
    createTeam: base.input(z.object({ name: z.string().min(1).max(63), description: z.string().max(300).nullish() })).output(z.object({ id: z.uuid() })),
    deleteTeam: base.input(z.object({ id: z.uuid() })).output(ok),
    addTeamMember: base.input(z.object({ teamId: z.uuid(), userId: z.string().min(1) })).output(ok),
    removeTeamMember: base.input(z.object({ teamId: z.uuid(), userId: z.string().min(1) })).output(ok),
    /** Everyone's access: organization roles, then team and person grants. */
    bindings: base.output(z.array(RoleBinding)),
    createBinding: base
      .input(z.object({ teamId: z.uuid().nullish(), userId: z.string().min(1).nullish(), role: BindableRole, scope: AccessScope.default({}), securityOnly: z.boolean().default(false) }))
      .output(z.object({ id: z.uuid() })),
    deleteBinding: base.input(z.object({ id: z.uuid() })).output(ok),
    /** SSO group → team. `configured`: an OIDC provider is set up on the API; `claim`: the ID token claim read at sign-in. */
    ssoMappings: base.output(z.object({ configured: z.boolean(), claim: z.string(), mappings: z.array(SsoMapping) })),
    createSsoMapping: base.input(z.object({ group: z.string().min(1).max(256), teamId: z.uuid() })).output(z.object({ id: z.uuid() })),
    deleteSsoMapping: base.input(z.object({ id: z.uuid() })).output(ok),
  },
};
