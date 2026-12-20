"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type TriageState = { error: string | null; done: string | null };

/** Snooze lengths offered, in hours. */
const SNOOZE_HOURS = new Set([1, 4, 24, 72, 168]);

/** One form, four actions (the clicked button's value): assign, snooze, acknowledge, reopen. */
export async function triageIssue(_prev: TriageState, form: FormData): Promise<TriageState> {
  const key = String(form.get("key") ?? "");
  const action = String(form.get("action") ?? "");
  const note = String(form.get("note") ?? "").trim() || undefined;
  let done: string;
  try {
    const issues = api().issues;
    if (action === "assign") {
      const userId = String(form.get("assignee") ?? "");
      await issues.assign({ key, userId: userId || null });
      done = userId ? "Assigned" : "Unassigned";
    } else if (action === "snooze") {
      const hours = Number(form.get("hours"));
      if (!SNOOZE_HOURS.has(hours)) return { error: "Pick how long to snooze", done: null };
      await issues.snooze({ key, until: new Date(Date.now() + hours * 3_600_000).toISOString(), note });
      done = "Snoozed";
    } else if (action === "acknowledge") {
      await issues.acknowledge({ key, note });
      done = "Acknowledged";
    } else if (action === "reopen") {
      await issues.reopen({ key });
      done = "Reopened";
    } else {
      return { error: "Unknown action", done: null };
    }
  } catch (err) {
    return { error: errorMessage(err), done: null };
  }
  revalidatePath("/issues");
  return { error: null, done };
}
