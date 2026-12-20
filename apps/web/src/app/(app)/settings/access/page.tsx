import type { RoleBinding, SsoMapping, Team } from "@charthouse/contracts";
import { ROLE_LABEL } from "@charthouse/core/access";
import type { Metadata } from "next";
import Link from "next/link";

import { DisabledReason } from "@/components/disabled-reason";
import { Badge, ErrorNotice, Initials, PageHeader, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { AddMemberForm, CreateTeamForm, DeleteTeamButton, GrantForm, RemoveMemberButton, RevokeButton, SsoMappingForm, UnmapButton } from "./forms";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Teams and access" };

/** Settings › Teams and access: organization roles, team and person grants (role × scope), teams, SSO group → team. */
export default async function AccessPage() {
  let bindings: RoleBinding[] = [];
  let teams: Team[] = [];
  let sso: { configured: boolean; claim: string; mappings: SsoMapping[] } = { configured: false, claim: "groups", mappings: [] };
  let clusters: { id: string; name: string; environment: string | null }[] = [];
  let error: string | null = null;
  const viewer = await getViewer();
  try {
    [bindings, teams, sso, clusters] = await Promise.all([api().access.bindings(), api().access.teams(), api().access.ssoMappings(), api().clusters.list()]);
  } catch (err) {
    error = errorMessage(err);
  }
  const canChange = viewer.can.people.allowed;
  const people = [...new Map(bindings.filter((b) => b.who.kind === "person").map((b) => [b.who.kind === "person" ? b.who.userId : "", b.who.kind === "person" ? { value: b.who.userId, label: `${b.who.name} (${b.who.email})` } : null])).values()].filter((p): p is { value: string; label: string } => !!p);
  const environments = [...new Set(clusters.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  const grantsByTeam = (id: string) => bindings.filter((b) => b.who.kind === "team" && b.who.teamId === id).length;

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Teams and access"
        subtitle="Give a team or a person a role within a scope. Teams can come from your identity provider's groups. Rights add up: a narrower grant never removes what a wider one gives."
        actions={
          <Link href="/settings/access/check" className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
            Check access
          </Link>
        }
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}

      <div className="flex flex-wrap items-start gap-6">
        <Panel className="min-w-0 flex-[999_1_36rem]" flush title={`Who has access (${bindings.length})`}>
          {bindings.length === 0 ? (
            <p className="p-4 text-muted">Nobody yet.</p>
          ) : (
            <Table head={["Who", "Role", "Scope", "From", ""]} minWidth={680}>
              {bindings.map((b, i) => (
                <tr key={b.id ?? `member-${i}`}>
                  <td>
                    {b.who.kind === "team" ? (
                      <span className="flex items-center gap-2">
                        <Badge>team</Badge>
                        <span className="font-medium">{b.who.name}</span>
                      </span>
                    ) : (
                      <span className="flex items-center gap-2.5">
                        <Initials name={b.who.name} size="sm" />
                        <span>
                          <span className="block font-medium">
                            {b.who.name} {b.who.userId === viewer.id && <span className="font-normal text-muted">(you)</span>}
                          </span>
                          <span className="block text-xs text-muted">{b.who.email}</span>
                        </span>
                      </span>
                    )}
                  </td>
                  <td>
                    <Badge tone={b.role === "owner" ? "brass" : "muted"}>{ROLE_LABEL[b.role]}</Badge>
                    {b.securityOnly && <span className="ml-1 text-xs text-muted">security decisions only</span>}
                  </td>
                  <td className="text-fg-2">{b.scopeText}</td>
                  <td className="text-muted">{b.from}</td>
                  <td className="text-right">
                    {b.id ? (
                      canChange && <RevokeButton id={b.id} label={`${b.who.name}'s ${ROLE_LABEL[b.role]} on ${b.scopeText}`} />
                    ) : (
                      <Link href="/settings/members" className="text-xs text-brass hover:underline">
                        People and roles
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </Panel>

        <aside className="flex-[1_1_20rem] space-y-6">
          <Panel title="Grant access">
            {canChange ? (
              <GrantForm
                who={{ teams: teams.map((t) => ({ value: t.id, label: t.name })), people }}
                environments={environments}
                clusters={clusters.map((c) => ({ value: c.id, label: c.name }))}
              />
            ) : (
              <DisabledReason reason={viewer.can.people.reason}>Grant access…</DisabledReason>
            )}
          </Panel>
          <Panel title="New team">{canChange ? <CreateTeamForm /> : <DisabledReason reason={viewer.can.people.reason}>New team</DisabledReason>}</Panel>
        </aside>
      </div>

      <Panel title={`Teams (${teams.length})`} flush>
        {teams.length === 0 ? (
          <p className="p-4 text-muted">No teams yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {teams.map((t) => (
              <li key={t.id} className="space-y-2 px-4 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <span className="font-medium">{t.name}</span>
                    {t.description && <span className="ml-2 text-sm text-muted">{t.description}</span>}
                    {t.ssoGroups.length > 0 && <span className="ml-2 text-xs text-muted">SSO group {t.ssoGroups.join(", ")}</span>}
                  </div>
                  {canChange && <DeleteTeamButton id={t.id} name={t.name} members={t.members.length} grants={grantsByTeam(t.id)} />}
                </div>
                {t.members.length === 0 ? (
                  <p className="text-sm text-muted">No members.</p>
                ) : (
                  <ul className="flex flex-wrap gap-2">
                    {t.members.map((m) => (
                      <li key={m.userId} className="flex items-center gap-2 rounded-md border border-line px-2 py-1 text-sm">
                        <span>{m.name}</span>
                        {m.source === "sso" && <Badge>SSO</Badge>}
                        {canChange && <RemoveMemberButton teamId={t.id} userId={m.userId} name={m.name} sso={m.source === "sso"} />}
                      </li>
                    ))}
                  </ul>
                )}
                {canChange && <AddMemberForm teamId={t.id} people={people.filter((p) => !t.members.some((m) => m.userId === p.value))} />}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Single sign-on groups">
        <div className="space-y-3">
          <p className="text-fg-2">
            Map an OIDC group claim to a team. Membership updates at each SSO sign-in: people removed from the group lose the team&apos;s access at their next SSO sign-in. Unmapped users can&apos;t sign in: invitation only stays the default, and a mapping never lets anyone in.
          </p>
          <p className="text-sm text-muted">
            Group claim: <code className="font-mono">{sso.claim}</code>
            {sso.configured ? "" : " · No SSO provider is configured on the API (OIDC_*): mappings take effect once one is."}
          </p>
          {sso.mappings.length > 0 && (
            <Table head={["Group", "Team", ""]} minWidth={420}>
              {sso.mappings.map((m) => (
                <tr key={m.id}>
                  <td className="font-mono text-sm">{m.group}</td>
                  <td>team {m.team}</td>
                  <td className="text-right">{canChange && <UnmapButton id={m.id} group={m.group} team={m.team} />}</td>
                </tr>
              ))}
            </Table>
          )}
          {canChange && <SsoMappingForm teams={teams.map((t) => ({ value: t.id, label: t.name }))} />}
        </div>
      </Panel>

      <Panel title="Scopes">
        <p className="text-fg-2">
          Environment (prod, staging…), cluster labels (team=payments, region=eu), or a single cluster; every condition must hold. Owner and Admin are organization-wide; Approver can be narrowed to security decisions only. Every grant and change is in the
          audit log.
        </p>
      </Panel>
    </div>
  );
}
