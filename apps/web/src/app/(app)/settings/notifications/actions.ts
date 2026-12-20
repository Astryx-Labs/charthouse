"use server";

import type { NotifyEventType } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type ChannelState = { error: string | null; ok?: boolean; message?: string };

export async function saveChannel(_prev: ChannelState, form: FormData): Promise<ChannelState> {
  try {
    const id = String(form.get("id") ?? "");
    const kind = form.get("kind") === "webhook" ? "webhook" : form.get("kind") === "email" ? "email" : "slack";
    await api().notifications.saveChannel({
      ...(id ? { id } : {}),
      name: String(form.get("name") ?? "").trim(),
      kind,
      ...(kind === "email"
        ? { secretRef: null, recipients: String(form.get("recipients") ?? "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) }
        : { secretRef: String(form.get("secretRef") ?? "").trim() }),
      events: form.getAll("events").map(String) as NotifyEventType[],
      enabled: form.get("enabled") === "on",
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/notifications");
  return { error: null, ok: true };
}

export async function deleteChannel(_prev: ChannelState, form: FormData): Promise<ChannelState> {
  try {
    await api().notifications.deleteChannel({ id: String(form.get("id") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/notifications");
  return { error: null };
}

export async function testChannel(_prev: ChannelState, form: FormData): Promise<ChannelState> {
  try {
    const out = await api().notifications.test({ id: String(form.get("id") ?? "") });
    return out.ok ? { error: null, ok: true, message: "Sent" } : { error: out.message };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}
