"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type SecurityActionState = { error: string | null; ok?: boolean };

const revalidate = (path: FormDataEntryValue | null) => {
  revalidatePath("/vulnerabilities");
  revalidatePath("/settings/security");
  if (typeof path === "string" && path.startsWith("/")) revalidatePath(path.split("?")[0]!);
};

export async function rescanVersion(_prev: SecurityActionState, form: FormData): Promise<SecurityActionState> {
  try {
    await api().security.rescan({ chartVersionId: String(form.get("chartVersionId") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate(form.get("path"));
  return { error: null, ok: true };
}

export async function markNotAffected(_prev: SecurityActionState, form: FormData): Promise<SecurityActionState> {
  const scope = String(form.get("scope") ?? "chart") === "image" ? "image" : "chart";
  try {
    await api().security.markNotAffected({
      cve: String(form.get("cve") ?? ""),
      scope,
      ...(scope === "chart" ? { chartId: String(form.get("chartId") ?? "") } : { image: String(form.get("image") ?? "") }),
      reason: String(form.get("reason") ?? "").trim(),
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate(form.get("path"));
  return { error: null, ok: true };
}

export async function revokeNotAffected(_prev: SecurityActionState, form: FormData): Promise<SecurityActionState> {
  try {
    await api().security.revokeNotAffected({ id: String(form.get("id") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate(form.get("path"));
  return { error: null, ok: true };
}

const RULES = ["block-kev", "block-critical-without-fix", "block-critical", "block-epss", "block-misconfig-high"] as const;

export async function saveScanPolicy(_prev: SecurityActionState, form: FormData): Promise<SecurityActionState> {
  const pct = String(form.get("epssPercent") ?? "").trim();
  try {
    await api().security.savePolicy({
      environment: String(form.get("environment") ?? "").trim(),
      mode: form.get("mode") === "block" ? "block" : "warn",
      rules: RULES.filter((r) => form.get(r) === "on"),
      epssThreshold: pct ? Number(pct) / 100 : null,
      blockUnscanned: form.get("blockUnscanned") === "on",
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate(null);
  return { error: null, ok: true };
}

export async function deleteScanPolicy(_prev: SecurityActionState, form: FormData): Promise<SecurityActionState> {
  try {
    await api().security.deletePolicy({ environment: String(form.get("environment") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate(null);
  return { error: null, ok: true };
}

export async function refreshFeeds(_prev: SecurityActionState): Promise<SecurityActionState> {
  try {
    await api().security.refreshFeeds({});
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidate(null);
  return { error: null, ok: true };
}
