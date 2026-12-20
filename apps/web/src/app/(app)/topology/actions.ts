"use server";

import type { ClusterDetail } from "@charthouse/contracts";
import { parseClusterPanelId } from "@charthouse/core/panel-stack";

import { errorMessage, isNotFound } from "@/lib/errors";
import { getHubVersion } from "@/lib/hub-version";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

export type ClusterPanelData = { ok: true; cluster: ClusterDetail; canManage: boolean; hubVersion: string | null } | { ok: false; error: string };

/** A cluster's slide-in panel on the topology map: its detail, through the API with the viewer's session (org-scoped there). */
export async function loadClusterPanel(id: string): Promise<ClusterPanelData> {
  const clusterId = typeof id === "string" ? parseClusterPanelId(id) : null;
  if (!clusterId) return { ok: false, error: "That cluster link isn't valid." };
  try {
    const [cluster, viewer, hubVersion] = await Promise.all([api().clusters.get({ id: clusterId }), getViewer(), getHubVersion()]);
    return { ok: true, cluster, canManage: viewer.canManage, hubVersion };
  } catch (err) {
    return { ok: false, error: isNotFound(err) ? "That cluster doesn't exist (or isn't in your organization)." : errorMessage(err) };
  }
}
