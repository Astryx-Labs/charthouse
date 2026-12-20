"use server";

import type { PromotionCheck } from "@charthouse/contracts";
import { parsePromotePanelId } from "@charthouse/core/panel-stack";

import { errorMessage, isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

export type PromotePanelData = { ok: true; check: PromotionCheck; canManage: boolean } | { ok: false; error: string };

/** The promote panel: what promoting the version will meet, through the API with the viewer's session (org-scoped there). */
export async function loadPromotePanel(id: string): Promise<PromotePanelData> {
  const ref = typeof id === "string" ? parsePromotePanelId(id) : null;
  if (!ref) return { ok: false, error: "That promotion link isn't valid." };
  try {
    const [check, viewer] = await Promise.all([api().promotions.check(ref), getViewer()]);
    return { ok: true, check, canManage: viewer.canManage };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? "That chart version or environment doesn't exist (or isn't in your organization)." : errorMessage(err) };
  }
}
