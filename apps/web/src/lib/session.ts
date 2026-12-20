import "server-only";

import type { AccessAction, AccessDecision } from "@charthouse/contracts";

import { session as mockSession } from "@/mocks/fixtures";

import { api, sessionCookieHeader } from "./rpc";

export type ViewerSession = {
  user: { id: string; name: string; email: string; image: string | null };
  organizationId: string | null;
};

/** The signed-in viewer, from Better Auth on the API; null when signed out. */
export async function getSession(): Promise<ViewerSession | null> {
  if (process.env.MOCK_API === "1") {
    return { user: { ...mockSession.user, image: null }, organizationId: mockSession.organization.id };
  }
  const base = process.env.API_URL ?? "http://localhost:3001";
  const headers = await sessionCookieHeader();
  if (!headers.cookie) return null;
  try {
    const res = await fetch(`${base}/api/auth/get-session`, { headers, cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { user: ViewerSession["user"]; session: { activeOrganizationId?: string | null } } | null;
    if (!body?.user) return null;
    return { user: body.user, organizationId: body.session.activeOrganizationId ?? null };
  } catch {
    return null;
  }
}

export type OrgMember = { id: string; role: string; createdAt: string; user: { id: string; name: string; email: string; image: string | null } };
export type OrgInvitation = { id: string; email: string; role: string | null; status: string; expiresAt: string; createdAt?: string };
export type Organization = { id: string; name: string; slug: string; members: OrgMember[]; invitations?: OrgInvitation[] };

/** The viewer's active organization with its members (Better Auth organization plugin). */
export async function getOrganization(): Promise<Organization | null> {
  if (process.env.MOCK_API === "1") return null;
  const headers = await sessionCookieHeader();
  if (!headers.cookie) return null;
  try {
    const res = await fetch(`${process.env.API_URL ?? "http://localhost:3001"}/api/auth/organization/get-full-organization`, { headers, cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as Organization | null;
  } catch {
    return null;
  }
}

/** Which sign-in methods the API has turned on. */
export async function getAuthOptions(): Promise<{ sso: boolean; signUp: boolean }> {
  if (process.env.MOCK_API === "1") return { sso: true, signUp: false };
  try {
    const res = await fetch(`${process.env.API_URL ?? "http://localhost:3001"}/api/auth-options`, { cache: "no-store" });
    if (res.ok) return (await res.json()) as { sso: boolean; signUp: boolean };
  } catch {
    // fall through
  }
  return { sso: false, signUp: false };
}

export type Can = Record<AccessAction, AccessDecision>;

/** Nothing allowed (signed out, or the API couldn't say): every action says why. */
const NOTHING = (reason: string): Can => Object.fromEntries(["read", "plan", "approve", "deliver", "import", "author", "security", "clusters", "settings", "people"].map((a) => [a, { allowed: false, reason }])) as Can;

export type Viewer = {
  id: string | null;
  /** Settings work (GitOps repos, registries, secrets, policies, cluster changes): Owner or Admin. */
  canManage: boolean;
  isOwner: boolean;
  /**
   * Per action (core/access): allowed organization-wide, or for cluster actions in some scope, with the reason.
   * Disabled buttons show `reason` in a tooltip. Per-object decisions (a rollout's targets) come with the object.
   */
  can: Can;
};

/** The viewer and what they may do (API access.me: their organization role, teams and grants). */
export async function getViewer(): Promise<Viewer> {
  const session = await getSession();
  // Mock mode: MOCK_ROLE=owner|admin|member|approver|viewer (default member) decides (writes still return canned results).
  const me = await api()
    .access.me()
    .catch(() => null);
  const can = me?.can ?? NOTHING(session ? "Couldn't load your access from the API" : "Sign in first");
  return { id: session?.user.id ?? null, canManage: can.settings.allowed, isOwner: !!me?.roles.includes("owner"), can };
}

/** First run: does this install still need its first owner? Public (the API reveals nothing else). */
export async function getNeedsOwner(): Promise<boolean> {
  if (process.env.MOCK_API === "1") return false;
  try {
    const res = await fetch(`${process.env.API_URL ?? "http://localhost:3001"}/api/auth/setup/status`, { cache: "no-store" });
    if (res.ok) return ((await res.json()) as { needsOwner?: boolean }).needsOwner === true;
  } catch {
    // The API is unreachable: the page says so on its own.
  }
  return false;
}
