"use server";

import type { ImageCheckOutcome } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type WatchFormState = { error: string | null; ok?: boolean };
export type CheckState = { status: "idle" } | { status: "done"; outcome: ImageCheckOutcome } | { status: "error"; message: string };
export type WebhookTokenState = { status: "idle" } | { status: "done"; token: string } | { status: "error"; message: string };

const str = (form: FormData, k: string) => String(form.get(k) ?? "").trim();

export async function createWatch(_prev: WatchFormState, form: FormData): Promise<WatchFormState> {
  const chartId = str(form, "chartId");
  const kind = str(form, "policyKind");
  const match = str(form, "policyValue");
  const mode = str(form, "mode") === "split" ? "split" : "inline";
  const interval = Number(str(form, "intervalMinutes") || "15");
  if (!match) return { error: kind === "track" ? "Name the tag to track, like main or latest" : "Write a SemVer range, like >=1.0.0 <2" };
  try {
    await api().images.create({
      chartId,
      registryId: str(form, "registryId"),
      repository: str(form, "repository"),
      policy: kind === "track" ? { kind: "track", tag: match } : { kind: "semver", range: match },
      tagPath: str(form, "tagPath") || "image.tag",
      digestPath: str(form, "digestPath") || null,
      mode,
      setAppVersion: form.get("setAppVersion") === "on",
      bump: str(form, "bump") === "minor" ? "minor" : "patch",
      publishRegistryId: str(form, "publishRegistryId") || null,
      intervalMinutes: Number.isFinite(interval) ? Math.round(interval) : 15,
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/charts/${chartId}`);
  return { error: null, ok: true };
}

export async function checkWatchNow(_prev: CheckState, form: FormData): Promise<CheckState> {
  try {
    const outcome = await api().images.check({ id: str(form, "id") });
    revalidatePath(`/charts/${str(form, "chartId")}`);
    return { status: "done", outcome };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

export async function rotateWebhookToken(_prev: WebhookTokenState, form: FormData): Promise<WebhookTokenState> {
  try {
    const { token } = await api().images.rotateWebhookToken({ id: str(form, "id") });
    revalidatePath(`/charts/${str(form, "chartId")}`);
    return { status: "done", token };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

export async function setWatchEnabled(form: FormData): Promise<void> {
  await api().images.update({ id: str(form, "id"), enabled: str(form, "enabled") === "true" });
  revalidatePath(`/charts/${str(form, "chartId")}`);
}

export async function deleteWatch(form: FormData): Promise<void> {
  await api().images.delete({ id: str(form, "id") });
  revalidatePath(`/charts/${str(form, "chartId")}`);
}
