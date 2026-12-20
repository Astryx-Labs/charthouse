"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type FreezeState = { error: string | null; ok?: boolean };

/** startsAt / endsAt arrive as ISO timestamps (the form converts the viewer's local time before sending). */
export async function createFreeze(_prev: FreezeState, form: FormData): Promise<FreezeState> {
  try {
    await api().lifecycle.createFreeze({
      environment: String(form.get("environment") ?? "") || null,
      startsAt: String(form.get("startsAt") ?? ""),
      endsAt: String(form.get("endsAt") ?? ""),
      reason: String(form.get("reason") ?? "").trim(),
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/freezes");
  revalidatePath("/");
  return { error: null, ok: true };
}

export async function deleteFreeze(_prev: FreezeState, form: FormData): Promise<FreezeState> {
  try {
    await api().lifecycle.deleteFreeze({ id: String(form.get("id") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/freezes");
  revalidatePath("/");
  return { error: null };
}
