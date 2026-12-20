"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type EnvState = { error: string | null; ok?: boolean };

const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;
const int = (form: FormData, k: string, fallback = 0) => {
  const n = Number(String(form.get(k) ?? "").trim());
  return Number.isFinite(n) && String(form.get(k) ?? "").trim() !== "" ? Math.round(n) : fallback;
};

export async function saveEnvironment(_prev: EnvState, form: FormData): Promise<EnvState> {
  const id = String(form.get("id") ?? "") || undefined;
  const approvals = String(form.get("approvals") ?? "").trim();
  const drivers = DRIVERS.filter((d) => form.get(`driver-${d}`) === "on");
  const promote = form.get("promote") === "on";
  try {
    await api().lifecycle.saveEnvironment({
      id,
      name: String(form.get("name") ?? "").trim(),
      approvalsRequired: approvals === "" ? null : int(form, "approvals"),
      bakeMinutes: int(form, "bakeMinutes"),
      allowedDrivers: drivers.length === DRIVERS.length ? null : drivers,
      promotion: promote
        ? { from: String(form.get("from") ?? "") || null, minClusters: Math.max(1, int(form, "minClusters", 1)), minHours: int(form, "minHours"), noFailures: form.get("noFailures") === "on" }
        : null,
      autoMergeKeepCurrent: form.get("autoMergeKeepCurrent") === "on",
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/environments");
  return { error: null, ok: true };
}

export async function environmentAction(_prev: EnvState, form: FormData): Promise<EnvState> {
  const id = String(form.get("id") ?? "");
  const action = String(form.get("action") ?? "");
  try {
    if (action === "delete") await api().lifecycle.deleteEnvironment({ id });
    else await api().lifecycle.moveEnvironment({ id, direction: action === "up" ? "up" : "down" });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/environments");
  return { error: null };
}
