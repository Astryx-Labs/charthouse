"use server";

import type { DriftDetail, DriftResponse, DriftSettingsView } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

/*
 * Release drift from the web: the Review panel's data, the three actions and the settings panel. Every call goes
 * through the API with the viewer's session (org-scoped, visible clusters only, role-checked there).
 */

export type DriftRef = { clusterId: string; namespace: string; name: string };
export type DriftResult = { ok: true; message: string; ref?: string | null } | { ok: false; error: string };
export type DriftPanelData = { ok: true; drift: DriftDetail } | { ok: false; error: string };
export type DriftSettingsData = { ok: true; settings: DriftSettingsView } | { ok: false; error: string };
export type SettingsScope = { kind: "cluster"; clusterId: string } | { kind: "environment"; environment: string };

const revalidate = () => {
  revalidatePath("/drift");
  revalidatePath("/issues");
  revalidatePath("/fleet", "layout");
};

/** `<clusterId>|<namespace>|<name>` → a reference (CRD rows have no panel). */
async function parseDriftKey(key: string): Promise<DriftRef | null> {
  const [clusterId, namespace, ...rest] = key.split("|");
  const name = rest.join("|");
  if (!clusterId || !namespace || !name || namespace === "crd") return null;
  return { clusterId, namespace, name };
}

export async function loadDriftPanel(key: string): Promise<DriftPanelData> {
  const ref = await parseDriftKey(key);
  if (!ref) return { ok: false, error: "CRD drift is reviewed on the CRD's page." };
  try {
    return { ok: true, drift: await api().drift.get(ref) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export async function restoreDrift(ref: DriftRef, reason: string): Promise<DriftResult> {
  try {
    const out = await api().drift.restore({ ...ref, reason });
    revalidate();
    return { ok: true, message: `Planned ${out.ref}: it waits for an approval before anything changes.`, ref: out.ref };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export async function acceptDrift(ref: DriftRef, reason: string): Promise<DriftResult> {
  try {
    const out = await api().drift.accept({ ...ref, reason });
    revalidate();
    return { ok: true, message: `Accepted as the new baseline. ${out.note}`, ref: out.ref };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export async function snoozeDrift(ref: DriftRef, reason: string, until: string): Promise<DriftResult> {
  try {
    await api().drift.snooze({ ...ref, reason, until });
    revalidate();
    return { ok: true, message: "Snoozed. It comes back on that date, or sooner if the drift changes." };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export async function loadDriftSettings(scope: SettingsScope): Promise<DriftSettingsData> {
  try {
    return { ok: true, settings: await api().drift.settings(scope) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export type SettingsChange = {
  enabled?: boolean | null;
  compareObjects?: boolean | null;
  response?: DriftResponse | null;
  addRule?: { kind: string | null; path: string; namespace: string | null; label: string | null; note: string | null };
  removeRuleId?: string;
};

export async function updateDriftSettings(scope: SettingsScope, change: SettingsChange): Promise<DriftSettingsData> {
  try {
    const settings = await api().drift.updateSettings({ scope, ...change });
    revalidate();
    return { ok: true, settings };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}
