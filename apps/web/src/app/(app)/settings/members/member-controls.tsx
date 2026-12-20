"use client";

import { useActionState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import { removeMember, updateRole, type MemberActionState } from "./actions";
import { MEMBER_ROLE_OPTIONS } from "./roles";

export function RoleSelect({ memberId, role, name, disabled }: { memberId: string; role: string; name: string; disabled: boolean }) {
  const [state, action, pending] = useActionState<MemberActionState, FormData>(updateRole, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="memberId" value={memberId} />
      <select
        name="role"
        aria-label={`Role for ${name}`}
        defaultValue={role}
        disabled={disabled || pending}
        onChange={(e) => e.currentTarget.form?.requestSubmit()}
        className={`${inputClass.replace("w-full", "w-auto")} py-1`}
      >
        {MEMBER_ROLE_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}

export function RemoveButton({ memberId, name }: { memberId: string; name: string }) {
  const [state, action, pending] = useActionState<MemberActionState, FormData>(removeMember, { error: null });
  return (
    <form action={action} className="inline-flex flex-col items-end">
      <input type="hidden" name="memberId" value={memberId} />
      <ConfirmSubmit
        disabled={pending}
        confirm={{ body: `Remove ${name} from the organization? They lose access right away.`, confirmLabel: "Remove" }}
        className="text-muted hover:text-break disabled:opacity-60"
      >
        {pending ? "Removing…" : "Remove"}
      </ConfirmSubmit>
      {state.error && <span className="text-xs text-break">{state.error}</span>}
    </form>
  );
}
