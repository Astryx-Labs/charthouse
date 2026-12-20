"use server";

import type { LayerScope } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type LayerState = { status: "idle" | "saved"; error: string | null };

export async function saveLayer(_prev: LayerState, form: FormData): Promise<LayerState> {
  const chartId = String(form.get("chartId") ?? "");
  const kind = String(form.get("kind") ?? "") as LayerScope["kind"];
  const value = String(form.get("value") ?? "").trim();
  if (!value) return { status: "idle", error: "Pick what this layer applies to." };
  try {
    await api().values.save({ chartId, scope: { kind, value } as LayerScope, valuesYaml: String(form.get("valuesYaml") ?? "") });
    revalidatePath(`/charts/${chartId}`);
    return { status: "saved", error: null };
  } catch (err) {
    return { status: "idle", error: errorMessage(err) };
  }
}

export async function deleteLayer(_prev: LayerState, form: FormData): Promise<LayerState> {
  const chartId = String(form.get("chartId") ?? "");
  try {
    await api().values.delete({ id: String(form.get("id") ?? "") });
    revalidatePath(`/charts/${chartId}`);
    return { status: "idle", error: null };
  } catch (err) {
    return { status: "idle", error: errorMessage(err) };
  }
}
