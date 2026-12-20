"use server";

import type { RolloutInstall, RolloutSlice } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type ActionState = { error: string | null };

export async function createRollout(_prev: ActionState, form: FormData): Promise<ActionState> {
  let ref: string;
  try {
    // The previewed slice, exactly as planned (the API validates it).
    const slice = JSON.parse(String(form.get("slice") ?? "{}")) as RolloutSlice;
    // The previewed first install, when ticked (the API validates the names).
    const rawInstall = form.get("install");
    const install = rawInstall ? (JSON.parse(String(rawInstall)) as RolloutInstall) : undefined;
    const supersede = form.get("supersede") === "on";
    const autoAdvance = form.get("autoAdvance") === "on";
    // Auto-start only means something together with auto-advance.
    const autoStart = autoAdvance && form.get("autoStart") === "on";
    ({ ref } = await api().rollouts.create({
      chartId: String(form.get("chartId")),
      toVersionId: String(form.get("toVersionId")),
      slice,
      ...(install ? { install } : {}),
      ...(supersede ? { supersede } : {}),
      ...(autoAdvance ? { autoAdvance, autoStart } : {}),
    }));
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/rollouts");
  redirect(`/rollouts/${ref}`);
}

export async function createRemoval(_prev: ActionState, form: FormData): Promise<ActionState> {
  let ref: string;
  try {
    // The previewed slice, exactly as planned (the API validates it).
    const slice = JSON.parse(String(form.get("slice") ?? "{}")) as RolloutSlice;
    const supersede = form.get("supersede") === "on";
    ({ ref } = await api().rollouts.createRemove({ chartId: String(form.get("chartId")), slice, ...(supersede ? { supersede } : {}) }));
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/rollouts");
  redirect(`/rollouts/${ref}`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function createRollback(_prev: ActionState, form: FormData): Promise<ActionState> {
  let ref: string;
  try {
    const raw = form.get("clusterIds");
    const clusterIds = raw ? (JSON.parse(String(raw)) as unknown[]).filter((x): x is string => typeof x === "string" && UUID.test(x)) : undefined;
    const supersede = form.get("supersede") === "on";
    ({ ref } = await api().rollouts.createRollback({ ref: String(form.get("ref") ?? ""), ...(clusterIds?.length ? { clusterIds } : {}), ...(supersede ? { supersede } : {}) }));
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/rollouts");
  redirect(`/rollouts/${ref}`);
}

export async function createAdoption(_prev: ActionState, form: FormData): Promise<ActionState> {
  let ref: string;
  try {
    const managedBy = String(form.get("managedBy"));
    if (managedBy !== "helm" && managedBy !== "flux" && managedBy !== "argocd") throw new Error("Unknown controller");
    const images = form.get("images");
    ({ ref } = await api().adoption.create({ clusterId: String(form.get("clusterId")), namespace: String(form.get("namespace")), name: String(form.get("name")), managedBy, ...(images === "update-path" || images === "hand-over" ? { images } : {}) }));
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/rollouts");
  redirect(`/rollouts/${ref}`);
}

const ACTIONS = ["acknowledge", "approve", "advance", "redeliver", "pause", "resume", "abort"] as const;
const ApproveConfirm = (form: FormData) => {
  // Single-operator approval: the typed cluster names and the password, passed straight to the API (never stored or logged here).
  const phrase = form.get("phrase");
  if (typeof phrase !== "string") return undefined;
  const password = form.get("password");
  return { phrase, ...(typeof password === "string" && password ? { password } : {}) };
};

export async function rolloutAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const ref = String(form.get("ref") ?? "");
  const raw = String(form.get("action") ?? "");
  // "revert:<wave>" reverts one delivered wave; "skip:<wave>" skips its held clusters.
  const revert = /^revert:(\d{1,4})$/.exec(raw);
  const skip = /^skip:(\d{1,4})$/.exec(raw);
  const action = raw as (typeof ACTIONS)[number];
  if (!revert && !skip && !ACTIONS.includes(action)) return { error: "Unknown action" };
  try {
    const r = api().rollouts;
    if (revert) await r.revertWave({ ref, wave: Number(revert[1]) });
    else if (skip) await r.skipHeld({ ref, wave: Number(skip[1]) });
    else if (action === "approve") {
      const confirm = ApproveConfirm(form);
      await r.approve({ ref, ...(confirm ? { confirm } : {}) });
    }
    else if (action === "pause" || action === "resume") await r.pause({ ref, paused: action === "pause" });
    else await r[action]({ ref });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/rollouts/${ref}`);
  revalidatePath("/rollouts");
  return { error: null };
}
