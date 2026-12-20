import type { AccessCheckResult, ViewerAccess } from "@charthouse/contracts";
import { ACTIONS, decide, rolesFromMember, type Grant } from "@charthouse/core/access";

/** MOCK_API=1: the viewer is a member with MOCK_ROLE (owner, admin, member, approver, viewer; default member). */
function mockGrants(): Grant[] {
  const memberRole = process.env.MOCK_ROLE ?? "member";
  return rolesFromMember(memberRole).map((role) => ({ role, scope: {}, source: { kind: "member", memberRole } }));
}

export function mockViewerAccess(): ViewerAccess {
  const grants = mockGrants();
  const subject = { kind: "user" as const, name: "you", grants };
  return {
    roles: grants.map((g) => g.role),
    grants: grants.map((g) => ({ role: g.role, securityOnly: false, scopeText: "the whole organization", from: g.source.kind === "member" ? `organization role ${g.source.memberRole}` : "grant" })),
    can: Object.fromEntries(ACTIONS.map((a) => [a, decide(subject, a, null)])) as ViewerAccess["can"],
    viaToken: false,
  };
}

export function mockAccessCheck(action: (typeof ACTIONS)[number]): AccessCheckResult {
  const d = decide({ kind: "user", name: "you", grants: mockGrants() }, action, null);
  return { allowed: d.allowed, summary: d.allowed ? "Allowed" : "Not allowed", clusters: [], org: d, rules: [] };
}
