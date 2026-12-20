import { ROLE_LABEL, rolesFromMember } from "@charthouse/core/access";

/**
 * Organization roles a person can be given here (Better Auth member.role). Operator is stored as Better Auth's
 * "member", so today's members are Operators and nobody's access changed on upgrade. Owner isn't offered:
 * there's one, from setup.
 */
export const MEMBER_ROLE_OPTIONS = [
  { value: "viewer", label: "Viewer" },
  { value: "approver", label: "Approver" },
  { value: "member", label: "Operator" },
  { value: "admin", label: "Admin" },
] as const;

export const MEMBER_ROLE_VALUES: readonly string[] = MEMBER_ROLE_OPTIONS.map((o) => o.value);

/** "Operator" for "member", "Owner" for "owner"… */
export const memberRoleLabel = (role: string | null | undefined) =>
  rolesFromMember(role)
    .map((r) => ROLE_LABEL[r])
    .join(", ") || (role ?? "member");
