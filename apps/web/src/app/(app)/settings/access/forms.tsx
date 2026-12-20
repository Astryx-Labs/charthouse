"use client";

import { useActionState, useEffect, useRef, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { Field, inputClass } from "@/components/ui";

import { addTeamMember, createTeam, deleteTeam, grantAccess, mapSsoGroup, removeTeamMember, revokeAccess, unmapSsoGroup, type AccessFormState } from "./actions";

const btn = "inline-flex min-h-10 items-center rounded-md px-3.5 font-medium disabled:opacity-60";
const primary = `${btn} bg-accent text-on-accent hover:bg-accent/90`;
const quiet = "text-muted hover:text-break disabled:opacity-60";
const initial: AccessFormState = { error: null };

/** Reset a form after it went through. */
function useResetOnDone(state: AccessFormState, pending: boolean) {
  const ref = useRef<HTMLFormElement>(null);
  const [submitted, setSubmitted] = useState(false);
  useEffect(() => {
    if (submitted && !pending && state.done) ref.current?.reset();
  }, [submitted, pending, state.done]);
  return { ref, onSubmit: () => setSubmitted(true) };
}

export function CreateTeamForm() {
  const [state, action, pending] = useActionState(createTeam, initial);
  const reset = useResetOnDone(state, pending);
  return (
    <form ref={reset.ref} action={action} onSubmit={reset.onSubmit} className="space-y-3">
      <Field label="Name" htmlFor="team-name" hint="Lowercase letters, digits and dashes">
        <input id="team-name" name="name" required maxLength={63} placeholder="payments-leads" className={inputClass} />
      </Field>
      <Field label="Description (optional)" htmlFor="team-description">
        <input id="team-description" name="description" maxLength={300} className={inputClass} />
      </Field>
      {state.error && <p className="text-sm text-break">{state.error}</p>}
      <button type="submit" disabled={pending} className={primary}>
        {pending ? "Creating…" : "Create team"}
      </button>
    </form>
  );
}

export type Option = { value: string; label: string };

export function GrantForm({ who, environments, clusters }: { who: { teams: Option[]; people: Option[] }; environments: string[]; clusters: Option[] }) {
  const [state, action, pending] = useActionState(grantAccess, initial);
  const reset = useResetOnDone(state, pending);
  const [role, setRole] = useState("operator");
  const orgWide = role === "admin";
  return (
    <form ref={reset.ref} action={action} onSubmit={reset.onSubmit} className="space-y-3">
      <Field label="Who" htmlFor="grant-who">
        <select id="grant-who" name="who" required defaultValue="" className={inputClass}>
          <option value="" disabled>
            Pick a team or a person
          </option>
          {who.teams.length > 0 && (
            <optgroup label="Teams">
              {who.teams.map((t) => (
                <option key={t.value} value={`team:${t.value}`}>
                  {t.label}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="People">
            {who.people.map((p) => (
              <option key={p.value} value={`user:${p.value}`}>
                {p.label}
              </option>
            ))}
          </optgroup>
        </select>
      </Field>
      <Field label="Role" htmlFor="grant-role" hint={orgWide ? "Admin is organization-wide" : "Scoped below; leave the scope empty for the whole organization"}>
        <select id="grant-role" name="role" value={role} onChange={(e) => setRole(e.target.value)} className={inputClass}>
          <option value="viewer">Viewer</option>
          <option value="approver">Approver</option>
          <option value="operator">Operator</option>
          <option value="admin">Admin</option>
        </select>
      </Field>
      {!orgWide && (
        <fieldset className="space-y-3 rounded-md border border-line p-3">
          <legend className="px-1 text-xs text-muted">Scope (every condition must hold)</legend>
          <Field label="Environment" htmlFor="grant-env">
            <select id="grant-env" name="environment" defaultValue="" className={inputClass}>
              <option value="">any</option>
              {environments.map((e) => (
                <option key={e} value={e}>
                  {e}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Cluster labels" htmlFor="grant-labels" hint="key=value, separated by commas">
            <input id="grant-labels" name="labels" placeholder="team=payments" className={inputClass} />
          </Field>
          <Field label="One cluster" htmlFor="grant-cluster">
            <select id="grant-cluster" name="clusterId" defaultValue="" className={inputClass}>
              <option value="">any</option>
              {clusters.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </Field>
          {role === "approver" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="securityOnly" /> Security decisions only (no rollout approvals)
            </label>
          )}
        </fieldset>
      )}
      {state.error && <p className="text-sm text-break">{state.error}</p>}
      <button type="submit" disabled={pending} className={primary}>
        {pending ? "Granting…" : "Grant access"}
      </button>
    </form>
  );
}

export function RevokeButton({ id, label }: { id: string; label: string }) {
  const [state, action, pending] = useActionState(revokeAccess, initial);
  return (
    <form action={action} className="inline-flex flex-col items-end">
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit disabled={pending} confirm={{ body: `Remove ${label}? It takes effect on their next request; recorded in the audit log.`, confirmLabel: "Remove" }} className={quiet}>
        {pending ? "Removing…" : "Remove"}
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function DeleteTeamButton({ id, name, members, grants }: { id: string; name: string; members: number; grants: number }) {
  const [state, action, pending] = useActionState(deleteTeam, initial);
  return (
    <form action={action} className="inline-flex flex-col items-end">
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit
        disabled={pending}
        confirm={{ title: `Delete team ${name}?`, body: `Its ${members} ${members === 1 ? "member loses" : "members lose"} the team's ${grants} ${grants === 1 ? "grant" : "grants"}, and its SSO group mappings go too. Their own organization roles stay.`, confirmLabel: "Delete team" }}
        className={quiet}
      >
        {pending ? "Deleting…" : "Delete team"}
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function AddMemberForm({ teamId, people }: { teamId: string; people: Option[] }) {
  const [state, action, pending] = useActionState(addTeamMember, initial);
  if (!people.length) return <p className="text-xs text-muted">Everyone in the organization is in this team.</p>;
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="teamId" value={teamId} />
      <select name="userId" aria-label="Person to add" defaultValue="" className={`${inputClass.replace("w-full", "w-auto")} py-1`}>
        <option value="" disabled>
          Add a person
        </option>
        {people.map((p) => (
          <option key={p.value} value={p.value}>
            {p.label}
          </option>
        ))}
      </select>
      <button type="submit" disabled={pending} className="text-brass hover:underline disabled:opacity-60">
        {pending ? "Adding…" : "Add"}
      </button>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function RemoveMemberButton({ teamId, userId, name, sso }: { teamId: string; userId: string; name: string; sso: boolean }) {
  const [state, action, pending] = useActionState(removeTeamMember, initial);
  return (
    <form action={action} className="inline-flex flex-col items-end">
      <input type="hidden" name="teamId" value={teamId} />
      <input type="hidden" name="userId" value={userId} />
      <ConfirmSubmit
        disabled={pending}
        confirm={{ body: `Take ${name} out of this team?${sso ? " They came from an SSO group: their next SSO sign-in adds them back while the group still maps here." : ""}`, confirmLabel: "Remove" }}
        className={quiet}
      >
        {pending ? "…" : "Remove"}
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function SsoMappingForm({ teams }: { teams: Option[] }) {
  const [state, action, pending] = useActionState(mapSsoGroup, initial);
  const reset = useResetOnDone(state, pending);
  if (!teams.length) return <p className="text-sm text-muted">Create a team first, then map a group to it.</p>;
  return (
    <form ref={reset.ref} action={action} onSubmit={reset.onSubmit} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <Field label="Group" htmlFor="sso-group">
        <input id="sso-group" name="group" required maxLength={256} placeholder="payments-eng" className={inputClass} />
      </Field>
      <Field label="Team" htmlFor="sso-team">
        <select id="sso-team" name="teamId" defaultValue="" className={inputClass}>
          <option value="" disabled>
            Pick a team
          </option>
          {teams.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      </Field>
      <button type="submit" disabled={pending} className={primary}>
        {pending ? "Mapping…" : "Map"}
      </button>
      {state.error && <p className="text-sm text-break sm:col-span-3">{state.error}</p>}
    </form>
  );
}

export function UnmapButton({ id, group, team }: { id: string; group: string; team: string }) {
  const [state, action, pending] = useActionState(unmapSsoGroup, initial);
  return (
    <form action={action} className="inline-flex flex-col items-end">
      <input type="hidden" name="id" value={id} />
      <ConfirmSubmit disabled={pending} confirm={{ body: `Stop mapping ${group} to team ${team}? Memberships it added end at each person's next SSO sign-in.`, confirmLabel: "Unmap" }} className={quiet}>
        {pending ? "…" : "Unmap"}
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}
