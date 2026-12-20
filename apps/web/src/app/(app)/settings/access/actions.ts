"use server";

import type { AccessAction, AccessCheckResult } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type AccessFormState = { error: string | null; done?: boolean };

const str = (form: FormData, key: string) => String(form.get(key) ?? "").trim();

/** "team=payments, region=eu" → { team: "payments", region: "eu" }; null when a pair isn't key=value. */
function parseLabels(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const part of text.split(/[,\n]/).map((p) => p.trim()).filter(Boolean)) {
    const i = part.indexOf("=");
    if (i <= 0) return null;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

async function act(fn: () => Promise<unknown>): Promise<AccessFormState> {
  try {
    await fn();
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/access");
  return { error: null, done: true };
}

export async function createTeam(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  return act(() => api().access.createTeam({ name: str(form, "name"), description: str(form, "description") || null }));
}

export async function deleteTeam(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  return act(() => api().access.deleteTeam({ id: str(form, "id") }));
}

export async function addTeamMember(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  const userId = str(form, "userId");
  if (!userId) return { error: "Pick a person." };
  return act(() => api().access.addTeamMember({ teamId: str(form, "teamId"), userId }));
}

export async function removeTeamMember(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  return act(() => api().access.removeTeamMember({ teamId: str(form, "teamId"), userId: str(form, "userId") }));
}

export async function grantAccess(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  const who = str(form, "who");
  const [kind, id] = [who.slice(0, who.indexOf(":")), who.slice(who.indexOf(":") + 1)];
  if (!id || (kind !== "team" && kind !== "user")) return { error: "Pick a team or a person." };
  const labels = parseLabels(str(form, "labels"));
  if (!labels) return { error: "Write labels as key=value, separated by commas (team=payments, region=eu)." };
  const role = str(form, "role") as "admin" | "operator" | "approver" | "viewer";
  return act(() =>
    api().access.createBinding({
      ...(kind === "team" ? { teamId: id } : { userId: id }),
      role,
      scope: { environment: str(form, "environment") || null, labels: Object.keys(labels).length ? labels : null, clusterId: str(form, "clusterId") || null },
      securityOnly: form.get("securityOnly") === "on",
    }),
  );
}

export async function revokeAccess(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  return act(() => api().access.deleteBinding({ id: str(form, "id") }));
}

export async function mapSsoGroup(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  const teamId = str(form, "teamId");
  if (!teamId) return { error: "Pick a team." };
  return act(() => api().access.createSsoMapping({ group: str(form, "group"), teamId }));
}

export async function unmapSsoGroup(_prev: AccessFormState, form: FormData): Promise<AccessFormState> {
  return act(() => api().access.deleteSsoMapping({ id: str(form, "id") }));
}

export type CheckState = { error: string | null; result: AccessCheckResult | null; asked: { who: string; action: string; on: string } | null };

/** Settings › Check access: who can do what, and why (API access.check). */
export async function checkAccess(_prev: CheckState, form: FormData): Promise<CheckState> {
  const who = str(form, "who");
  const [kind, id] = [who.slice(0, who.indexOf(":")), who.slice(who.indexOf(":") + 1)];
  if (!id || (kind !== "token" && kind !== "user")) return { error: "Pick a person or a token.", result: null, asked: null };
  const action = str(form, "action") as AccessAction;
  const on = str(form, "on");
  const [onKind, onValue] = [on.slice(0, on.indexOf(":")), on.slice(on.indexOf(":") + 1)];
  const target = onKind === "cluster" ? { clusterIds: [onValue] } : onKind === "environment" ? { environment: onValue } : onKind === "rollout" ? { rolloutRef: str(form, "rolloutRef") } : undefined;
  if (onKind === "rollout" && !str(form, "rolloutRef")) return { error: "Enter the rollout (e.g. R-12).", result: null, asked: null };
  try {
    const result = await api().access.check({ subject: kind === "user" ? { kind: "user", userId: id } : { kind: "token", tokenId: id }, action, ...(target ? { target } : {}) });
    return { error: null, result, asked: { who: str(form, "whoLabel"), action, on } };
  } catch (err) {
    return { error: errorMessage(err), result: null, asked: null };
  }
}
