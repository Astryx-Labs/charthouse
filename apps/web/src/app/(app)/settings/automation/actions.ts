"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type AutomationState = { error: string | null; ok?: boolean };

const done = (): AutomationState => {
  revalidatePath("/settings/automation");
  return { error: null, ok: true };
};

export async function setJob(_prev: AutomationState, form: FormData): Promise<AutomationState> {
  try {
    await api().automation.setJob({ name: String(form.get("name") ?? ""), enabled: form.get("enabled") === "true" });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  return done();
}

export async function runJob(_prev: AutomationState, form: FormData): Promise<AutomationState> {
  try {
    await api().automation.runJob({ name: String(form.get("name") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  return done();
}

export async function setSource(_prev: AutomationState, form: FormData): Promise<AutomationState> {
  try {
    await api().automation.setSource({
      sourceId: String(form.get("sourceId") ?? ""),
      enabled: form.get("enabled") === "on",
      intervalMinutes: Math.round(Number(form.get("intervalHours") ?? 6) * 60),
      versionRange: String(form.get("versionRange") ?? "").trim() || null,
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  return done();
}

export async function setChart(_prev: AutomationState, form: FormData): Promise<AutomationState> {
  try {
    await api().automation.setChart({ chartId: String(form.get("chartId") ?? ""), autoPublishRegistryIds: form.getAll("registryIds").map(String) });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  return done();
}

/** Used from the rollout page. */
export async function setRolloutAutomation(_prev: AutomationState, form: FormData): Promise<AutomationState> {
  const ref = String(form.get("ref") ?? "");
  try {
    await api().automation.setRollout({ ref, autoAdvance: form.get("autoAdvance") === "on", autoStart: form.get("autoStart") === "on" });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/rollouts/${ref}`);
  return done();
}
