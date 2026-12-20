"use server";

import type { DraftChanges, DraftRender, LintProblem } from "@charthouse/contracts";
import { isDefinedError, ORPCError } from "@orpc/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

type Result<T> = { ok: true; value: T } | { ok: false; message: string; problems?: { field: string; message: string }[] };

async function attempt<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    if (err instanceof ORPCError && isDefinedError(err) && err.code === "INVALID_CHART") {
      return { ok: false, message: err.message, problems: (err.data as { problems?: { field: string; message: string }[] } | undefined)?.problems };
    }
    return { ok: false, message: errorMessage(err) };
  }
}

// New chart ------------------------------------------------------------------

export type CreateState = { error: string | null };

export async function createChart(_prev: CreateState, form: FormData): Promise<CreateState> {
  const port = Number(form.get("port") ?? "");
  const result = await attempt(() =>
    api().charts.create({
      template: String(form.get("template") ?? "web") as "web" | "worker" | "cron" | "operator" | "library",
      name: String(form.get("name") ?? "").trim(),
      description: String(form.get("description") ?? "").trim() || undefined,
      appVersion: String(form.get("appVersion") ?? "").trim() || undefined,
      image: String(form.get("image") ?? "").trim() || undefined,
      port: Number.isInteger(port) && port > 0 ? port : undefined,
      include: form.getAll("include").map(String) as ("httproute" | "hpa" | "pdb" | "servicemonitor" | "externalsecret")[],
    }),
  );
  if (!result.ok) return { error: result.message };
  revalidatePath("/charts");
  redirect(`/charts/${result.value.chartId}/edit`);
}

// Drafts ---------------------------------------------------------------------

export async function startDraft(chartId: string, fromVersionId?: string): Promise<Result<{ draftId: string }>> {
  const r = await attempt(() => api().charts.newDraft({ chartId, fromVersionId }));
  if (r.ok) revalidatePath(`/charts/${chartId}`);
  return r;
}

export async function saveFile(draftId: string, path: string, content: string): Promise<Result<true>> {
  return attempt(async () => (await api().charts.saveFile({ draftId, path, content }), true as const));
}

export async function deleteFile(draftId: string, path: string): Promise<Result<true>> {
  return attempt(async () => (await api().charts.deleteFile({ draftId, path }), true as const));
}

export async function lintAndChanges(draftId: string): Promise<Result<{ problems: LintProblem[]; changes: DraftChanges }>> {
  return attempt(async () => {
    const [problems, changes] = await Promise.all([api().charts.lint({ draftId }), api().charts.changes({ draftId })]);
    return { problems, changes };
  });
}

/** Render the draft in the sandboxed renderer (with helm lint and the checks on the result). Nothing is stored. */
export async function renderDraft(draftId: string, target: { clusterId?: string; kubeVersion?: string }): Promise<Result<DraftRender>> {
  return attempt(() => api().charts.renderDraft({ draftId, ...target }));
}

export async function publish(chartId: string, draftId: string, bump: "patch" | "minor" | "major"): Promise<Result<{ chartVersionId: string; version: string; notes: string[] }>> {
  const r = await attempt(() => api().charts.publish({ draftId, bump }));
  if (r.ok) {
    revalidatePath(`/charts/${chartId}`);
    revalidatePath("/charts");
  }
  return r;
}

export async function discard(chartId: string, draftId: string): Promise<Result<{ chartDeleted: boolean }>> {
  const r = await attempt(() => api().charts.discard({ draftId }));
  if (r.ok) {
    revalidatePath(`/charts/${chartId}`);
    revalidatePath("/charts");
  }
  return r;
}
