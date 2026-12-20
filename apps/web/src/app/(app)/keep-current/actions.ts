"use server";

import type { KeepCurrentPlanOutcome, KeepFollow, KeepMode, KeepReleaseState } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage, isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type KeepSaveResult = { chartId: string; chart: string; environment: string; error: string | null; behind: number; target: string | null; clusters: string[] };

/** Save the changed chart × environment policies (owners/admins; the API checks). Each row answers with its catch-up offer. */
export async function saveKeepCurrentRows(rows: { chartId: string; chart: string; environment: string; mode: KeepMode; follow: KeepFollow }[]): Promise<KeepSaveResult[]> {
  const out: KeepSaveResult[] = [];
  for (const r of rows.slice(0, 200)) {
    try {
      const res = await api().keepCurrent.save({ chartId: r.chartId, environment: r.environment, mode: r.mode, follow: r.follow });
      out.push({ chartId: r.chartId, chart: r.chart, environment: r.environment, error: null, ...res });
    } catch (err) {
      out.push({ chartId: r.chartId, chart: r.chart, environment: r.environment, error: errorMessage(err), behind: 0, target: null, clusters: [] });
    }
  }
  revalidatePath("/keep-current");
  revalidatePath(`/charts/${rows[0]?.chartId ?? ""}`);
  return out;
}

/** Plan the catch-up rollout for one chart × environment now, under its saved policy. */
export async function planKeepCurrentNow(input: { chartId: string; environment: string }): Promise<{ ok: true; outcome: KeepCurrentPlanOutcome } | { ok: false; error: string }> {
  try {
    const outcome = await api().keepCurrent.planNow(input);
    revalidatePath("/keep-current");
    return { ok: true, outcome };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

type ReleaseRef = { clusterId: string; namespace: string; name: string; managedBy: "helm" | "flux" | "argocd" };

/** The release state view (release panel): what runs, who changes it, the adopt-and-keep-current steps. */
export async function loadKeepState(input: ReleaseRef): Promise<{ ok: true; state: KeepReleaseState } | { ok: false; error: string }> {
  try {
    return { ok: true, state: await api().keepCurrent.release(input) };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? "That release isn't reported any more (or isn't in your organization)." : errorMessage(err) };
  }
}

/** Hand the release's image tags over to Charthouse (or back to image automation). */
export async function handOverImagesAction(input: ReleaseRef & { handOver: boolean }): Promise<{ ok: true; policies: string[] } | { ok: false; error: string }> {
  try {
    const out = await api().keepCurrent.handOverImages(input);
    revalidatePath("/keep-current");
    return { ok: true, policies: out.policies };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}
