"use server";

import type { AcceptInput, ExceptionDetail, ExceptionPolicy, ReasonKind } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

/*
 * Exceptions ("accept with a reason") from the web: the acceptance panel's data and the in-page dialogs' writes.
 * Every call goes through the API with the viewer's session (org-scoped, role-checked there).
 */

export type ExceptionResult = { error: string | null; ok?: boolean; message?: string };

const revalidate = () => {
  revalidatePath("/misconfigurations");
  revalidatePath("/settings/security/exceptions");
  revalidatePath("/issues");
};

export type ExceptionPanelData = { ok: true; exception: ExceptionDetail } | { ok: false; error: string };

export async function loadExceptionPanel(id: string): Promise<ExceptionPanelData> {
  try {
    return { ok: true, exception: await api().exceptions.get({ id }) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export type Expiry = { days?: number; expiresAt?: string };

export async function acceptFinding(input: AcceptInput): Promise<ExceptionResult> {
  try {
    const out = await api().exceptions.accept(input);
    revalidate();
    return {
      error: null,
      ok: true,
      message: out.status === "pending_approval" ? "Waiting for a second owner or admin to approve it." : out.soloOwner ? "Recorded as a solo-owner acceptance." : "Accepted.",
    };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function approveException(id: string): Promise<ExceptionResult> {
  try {
    const out = await api().exceptions.approve({ id });
    revalidate();
    return { error: null, ok: true, message: out.soloOwner ? "Approved as the organization's only member." : "Approved." };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function renewException(input: { id: string; reasonKind: ReasonKind; reason: string } & Expiry): Promise<ExceptionResult> {
  try {
    const out = await api().exceptions.renew(input);
    revalidate();
    return { error: null, ok: true, message: out.pendingApproval ? "Renewal waiting for a second owner or admin; the current acceptance applies until it expires." : "Renewed." };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function revokeException(id: string, note: string): Promise<ExceptionResult> {
  try {
    await api().exceptions.revoke({ id, note });
    revalidate();
    return { error: null, ok: true, message: "Revoked." };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function saveExceptionPolicy(_prev: ExceptionResult, form: FormData): Promise<ExceptionResult> {
  const policy: ExceptionPolicy = {
    maxDaysHigh: Number(form.get("maxDaysHigh") ?? 90),
    maxDaysOther: Number(form.get("maxDaysOther") ?? 180),
    secondApprover: (["high_in_production", "high_everywhere", "never"] as const).find((v) => v === form.get("secondApprover")) ?? "high_in_production",
    chartScope: form.get("chartScope") === "members" ? "members" : "admins",
  };
  try {
    await api().exceptions.savePolicy(policy);
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate();
  return { error: null, ok: true };
}
