"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type CreateTokenState = { status: "idle" } | { status: "error"; message: string } | { status: "done"; token: string; name: string };
export type RevokeState = { error: string | null };

export async function createToken(_prev: CreateTokenState, form: FormData): Promise<CreateTokenState> {
  const days = String(form.get("expiresInDays") ?? "");
  const level = String(form.get("level") ?? "read") as "read" | "plan" | "deliver" | "publish";
  const labels: Record<string, string> = {};
  for (const part of String(form.get("labels") ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i <= 0) return { status: "error", message: "Write labels as key=value, separated by commas (team=payments)." };
    labels[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  const environment = String(form.get("environment") ?? "").trim();
  const clusterId = String(form.get("clusterId") ?? "").trim();
  try {
    const out = await api().tokens.create({
      name: String(form.get("name") ?? "").trim(),
      expiresInDays: days ? Number(days) : null,
      level,
      scope: { environment: environment || null, labels: Object.keys(labels).length ? labels : null, clusterId: clusterId || null },
    });
    revalidatePath("/settings/api-tokens");
    return { status: "done", token: out.token, name: out.apiToken.name };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

export async function revokeToken(_prev: RevokeState, form: FormData): Promise<RevokeState> {
  try {
    await api().tokens.revoke({ id: String(form.get("id") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/api-tokens");
  return { error: null };
}
