import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";

import { Badge, Initials, PageHeader, Panel, PreviewNotice, Table, fmtDate } from "@/components/ui";
import { api } from "@/lib/rpc";
import { getOrganization, getSession } from "@/lib/session";
import { members as mockMembers, session as mockSession } from "@/mocks/fixtures";

import { CancelInvitation, CopyLink, InviteForm } from "./invite-controls";
import { RemoveButton, RoleSelect } from "./member-controls";
import { memberRoleLabel } from "./roles";
import { SingleOperatorPanel } from "./single-operator";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "People and roles" };

const ROLES = [
  { role: "Owner", can: "Everything, including members, teams, roles, SSO and tokens" },
  { role: "Admin", can: "Everything but people: approve, deliver, clusters, drivers, opt-ins, repos, registries, secrets, policies" },
  { role: "Operator", can: "Plan, start and roll back rollouts; author and publish charts; security decisions in its scope (today's members)" },
  { role: "Approver", can: "Approve rollouts and make security decisions" },
  { role: "Viewer", can: "See everything in its scope" },
];

const ago = (iso: string) => {
  const d = Math.round((Date.now() - new Date(iso).getTime()) / 86_400_000);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`;
};

export default async function MembersPage() {
  const mock = process.env.MOCK_API === "1";
  // Whether invitations are emailed (SMTP on the API); null if the API can't say: the form then only offers the link.
  const [viewer, org, smtp, singleOperator] = await Promise.all([getSession(), getOrganization(), api().notifications.smtp().catch(() => null), api().commands.singleOperator().catch(() => null)]);

  const orgName = mock ? mockSession.organization.name : org?.name;
  const rows = mock
    ? mockMembers.map((m) => ({ id: m.id, role: m.role as string, createdAt: m.user.createdAt, user: { ...m.user } }))
    : (org?.members ?? []).map((m) => ({ id: m.id, role: m.role, createdAt: m.createdAt, user: m.user }));
  const myRole = rows.find((m) => m.user.id === viewer?.user.id)?.role;
  const canManage = myRole === "owner" || myRole === "admin";
  const pending = (org?.invitations ?? []).filter((i) => i.status === "pending" && new Date(i.expiresAt).getTime() > Date.now());
  // Invite links point at this web app, as the viewer reached it.
  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host")}`;

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="People and roles"
        subtitle={orgName ? `People in ${orgName} and their organization role. Teams and scoped grants (an environment, cluster labels, one cluster) add to it in Teams and access; Charthouse checks them on every action.` : undefined}
      />
      {mock && <PreviewNotice>Sample members (MOCK_API=1).</PreviewNotice>}
      {!mock && !org && (
        <Panel>
          <p className="text-muted">You&apos;re not in an organization yet.</p>
        </Panel>
      )}

      {rows.length > 0 && (
        <div className="flex flex-wrap items-start gap-6">
          <Panel className="min-w-0 flex-[999_1_36rem]" flush>
            <Table head={["Name", "Role", "Joined", ""]}>
              {rows.map((m) => {
                const isMe = m.user.id === viewer?.user.id;
                return (
                  <tr key={m.id}>
                    <td>
                      <span className="flex items-center gap-2.5">
                        <Initials name={m.user.name} />
                        <span>
                          <span className="block font-medium">
                            {m.user.name} {isMe && <span className="font-normal text-muted">(you)</span>}
                          </span>
                          <span className="block text-xs text-muted">{m.user.email}</span>
                        </span>
                      </span>
                    </td>
                    <td>
                      {m.role === "owner" || !canManage || isMe || mock ? (
                        <Badge tone={m.role === "owner" ? "brass" : "muted"}>{memberRoleLabel(m.role)}</Badge>
                      ) : (
                        <RoleSelect memberId={m.id} role={m.role} name={m.user.name} disabled={false} />
                      )}
                    </td>
                    <td className="text-muted">{ago(m.createdAt)}</td>
                    <td className="text-right">{canManage && !isMe && m.role !== "owner" && !mock && <RemoveButton memberId={m.id} name={m.user.name} />}</td>
                  </tr>
                );
              })}
            </Table>
            {pending.length > 0 && (
              <div className="border-t border-line">
                <h2 className="px-4 pt-3 pb-1 font-medium">Pending invitations</h2>
                <Table head={["Email", "Role", "Expires", ""]}>
                  {pending.map((i) => (
                    <tr key={i.id}>
                      <td>{i.email}</td>
                      <td>
                        <Badge>{memberRoleLabel(i.role ?? "member")}</Badge>
                      </td>
                      <td className="text-muted">{fmtDate(i.expiresAt)}</td>
                      <td className="text-right whitespace-nowrap">
                        <span className="inline-flex items-start gap-4">
                          <CopyLink url={`${origin}/invite/${i.id}`} />
                          {canManage && <CancelInvitation invitationId={i.id} />}
                        </span>
                      </td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}
          </Panel>

          <aside className="flex-[1_1_20rem] space-y-6">
            {canManage && !mock && (
              <Panel title="Invite">
                <InviteForm smtp={smtp} />
              </Panel>
            )}
            {singleOperator && (singleOperator.members === 1 || singleOperator.enabled || singleOperator.offReason) && (
              <Panel title="Single-operator mode">
                <SingleOperatorPanel mode={singleOperator} isOwner={myRole === "owner" || (mock && process.env.MOCK_ROLE === "owner")} />
              </Panel>
            )}
            <Panel title="Roles">
              <dl className="space-y-2.5">
                {ROLES.map((r) => (
                  <div key={r.role}>
                    <dt className="font-medium">{r.role}</dt>
                    <dd className="text-muted">{r.can}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-3 text-sm">
                <Link href="/settings/roles" className="text-brass hover:underline">
                  The full matrix and the rules
                </Link>{" "}
                ·{" "}
                <Link href="/settings/access" className="text-brass hover:underline">
                  Teams and access
                </Link>
              </p>
            </Panel>
          </aside>
        </div>
      )}
    </div>
  );
}
