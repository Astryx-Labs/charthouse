"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { errorMessage } from "@/lib/errors";
import { api, sessionCookieHeader } from "@/lib/rpc";

import { MEMBER_ROLE_VALUES } from "./roles";

export type MemberActionState = { error: string | null };

/**
 * Better Auth organization calls, made server-side with the viewer's cookie.
 * Better Auth checks the request origin, so the browser's origin (Next has
 * already verified it for the server action) is passed along. Role checks
 * (only owners/admins may change members) are Better Auth's.
 */
async function orgCall(path: string, body: unknown): Promise<string | null> {
  const origin = (await headers()).get("origin") ?? "";
  const res = await fetch(`${process.env.API_URL ?? "http://localhost:3001"}/api/auth/organization/${path}`, {
    method: "POST",
    headers: { ...(await sessionCookieHeader()), "content-type": "application/json", origin },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (res.ok) return null;
  const err = (await res.json().catch(() => null)) as { message?: string } | null;
  return err?.message ?? `Request failed (${res.status})`;
}

/** Single-operator mode on or off (the owner; the API checks the role, the member count and audits it). */
export async function setSingleOperator(_prev: MemberActionState, form: FormData): Promise<MemberActionState> {
  try {
    await api().commands.setSingleOperator({ enabled: form.get("enabled") === "on" });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/members");
  return { error: null };
}

export async function updateRole(_prev: MemberActionState, form: FormData): Promise<MemberActionState> {
  const memberId = String(form.get("memberId") ?? "");
  const role = String(form.get("role") ?? "");
  if (!memberId || !MEMBER_ROLE_VALUES.includes(role)) return { error: "Pick a role." };
  const error = await orgCall("update-member-role", { memberId, role });
  revalidatePath("/settings/members");
  return { error };
}

export async function inviteMember(_prev: MemberActionState, form: FormData): Promise<MemberActionState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const role = String(form.get("role") ?? "member");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Enter an email address." };
  if (!MEMBER_ROLE_VALUES.includes(role)) return { error: "Pick a role." };
  const error = await orgCall("invite-member", { email, role });
  revalidatePath("/settings/members");
  return { error };
}

export async function cancelInvitation(_prev: MemberActionState, form: FormData): Promise<MemberActionState> {
  const invitationId = String(form.get("invitationId") ?? "");
  if (!invitationId) return { error: "No invitation chosen." };
  const error = await orgCall("cancel-invitation", { invitationId });
  revalidatePath("/settings/members");
  return { error };
}

export async function removeMember(_prev: MemberActionState, form: FormData): Promise<MemberActionState> {
  const memberId = String(form.get("memberId") ?? "");
  if (!memberId) return { error: "No member chosen." };
  const error = await orgCall("remove-member", { memberIdOrEmail: memberId });
  revalidatePath("/settings/members");
  return { error };
}
