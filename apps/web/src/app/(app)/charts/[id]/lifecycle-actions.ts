"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type LifecycleResult = { ok: true; message: string } | { ok: false; message: string };

/** Archive or unarchive a chart (owners/admins; the API audits it). Archiving only hides it. */
export async function setArchived(id: string, archived: boolean): Promise<LifecycleResult> {
  try {
    const { runningReleases } = await api().charts.archive({ id, archived });
    revalidatePath(`/charts/${id}`);
    revalidatePath("/charts");
    if (!archived) return { ok: true, message: "Unarchived" };
    return { ok: true, message: runningReleases ? `Archived. ${runningReleases} release${runningReleases === 1 ? "" : "s"} still run it; nothing on the clusters changed.` : "Archived" };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

/** Delete a never-deployed chart (owners/admins): `confirmName` must be its name. */
export async function deleteChart(id: string, confirmName: string): Promise<LifecycleResult> {
  try {
    await api().charts.delete({ id, confirmName });
    revalidatePath("/charts");
    return { ok: true, message: `Deleted ${confirmName}` };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}
