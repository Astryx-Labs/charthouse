"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type BackupState = { error: string | null; message?: string };

export async function saveBackup(_prev: BackupState, form: FormData): Promise<BackupState> {
  try {
    await api().backup.save({
      repoId: String(form.get("repoId") ?? ""),
      pathPrefix: String(form.get("pathPrefix") ?? "").trim(),
      intervalMinutes: Number(form.get("intervalMinutes") ?? 1440),
      enabled: form.get("enabled") === "on",
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/backup");
  return { error: null, message: "Saved" };
}

export async function runBackup(_prev: BackupState): Promise<BackupState> {
  try {
    const out = await api().backup.run();
    revalidatePath("/settings/backup");
    return { error: null, message: out.changed ? `Committed ${out.commit?.slice(0, 12)} (${out.files} files)` : `No changes (${out.files} files)` };
  } catch (err) {
    revalidatePath("/settings/backup");
    return { error: errorMessage(err) };
  }
}

export async function deleteBackup(_prev: BackupState): Promise<BackupState> {
  try {
    await api().backup.delete();
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/backup");
  return { error: null, message: "Backup turned off" };
}
