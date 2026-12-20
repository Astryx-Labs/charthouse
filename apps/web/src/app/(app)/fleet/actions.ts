"use server";

import { ArgoClusterSettings, type Driver, type FleetSortKey, type ListFilter } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type RegisterState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | { status: "done"; clusterId: string; name: string; agentToken: string; direct?: { publicKey: string; clusterId: string } };

const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;

/** "team=payments, tier=edge" → { team: "payments", tier: "edge" } */
function parseLabels(raw: string): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const part of raw.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9._/-]{1,63})=([A-Za-z0-9._-]{0,63})$/.exec(part);
    if (!m) return `"${part}" isn't key=value`;
    out[m[1]!] = m[2]!;
  }
  return out;
}

/** The Argo CD settings a form carries as JSON (components/argocd-settings), or why they're not valid. Absent: the defaults. */
export async function parseArgoSettings(raw: FormDataEntryValue | null): Promise<{ argocd?: ArgoClusterSettings; error?: string }> {
  if (typeof raw !== "string" || !raw) return {};
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { error: "Argo CD settings: not readable" };
  }
  const parsed = ArgoClusterSettings.safeParse(json);
  return parsed.success ? { argocd: parsed.data } : { error: `Argo CD settings: ${parsed.error.issues[0]?.message ?? "not valid"}` };
}

export async function registerCluster(_prev: RegisterState, form: FormData): Promise<RegisterState> {
  const name = String(form.get("name") ?? "").trim();
  const driver = String(form.get("driver") ?? "") as Driver;
  if (!DRIVERS.includes(driver as (typeof DRIVERS)[number])) return { status: "error", message: "Pick a delivery driver." };
  const labels = parseLabels(String(form.get("labels") ?? ""));
  if (typeof labels === "string") return { status: "error", message: `Labels: ${labels}` };
  const argo = driver === "argocd" ? await parseArgoSettings(form.get("argocd")) : {};
  if (argo.error) return { status: "error", message: argo.error };
  try {
    const { cluster, agentToken } = await api().clusters.create({
      name,
      driver,
      environment: String(form.get("environment") ?? "").trim() || undefined,
      region: String(form.get("region") ?? "").trim() || undefined,
      labels,
      ...(argo.argocd ? { argocd: argo.argocd } : {}),
    });
    revalidatePath("/fleet");
    // helm / managed: the agent install snippet carries the hub's command signing public key.
    const signing = driver === "helm" || driver === "managed" ? await api().commands.signing().catch(() => null) : null;
    const direct = signing?.publicKey ? { publicKey: signing.publicKey, clusterId: cluster.id } : undefined;
    return { status: "done", clusterId: cluster.id, name: cluster.name, agentToken, direct };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

export type TokenState = { status: "idle" } | { status: "error"; message: string } | { status: "done"; agentToken: string };

export async function rotateToken(_prev: TokenState, form: FormData): Promise<TokenState> {
  try {
    const { agentToken } = await api().clusters.rotateToken({ id: String(form.get("id") ?? "") });
    return { status: "done", agentToken };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

export type OptInState = { status: "idle" } | { status: "error"; message: string } | { status: "done"; message: string };

const OPT_IN_LABEL = { directApply: "Direct apply", applyCrds: "Apply CRDs", migrateStorage: "Storage-version migrations" } as const;

/** Turn an agent opt-in (direct apply, apply CRDs, storage-version migrations) on or off (owners/admins; the API audits it). */
export async function setDirectOptIn(_prev: OptInState, form: FormData): Promise<OptInState> {
  const clusterId = String(form.get("clusterId") ?? "");
  const which = String(form.get("which") ?? "");
  const on = form.get("on") === "true";
  if (!(which in OPT_IN_LABEL)) return { status: "error", message: "Unknown setting" };
  try {
    await api().commands.setOptIn({ clusterId, [which]: on });
    revalidatePath(`/fleet/${clusterId}`);
    return { status: "done", message: `${OPT_IN_LABEL[which as keyof typeof OPT_IN_LABEL]} turned ${on ? "on" : "off"}` };
  } catch (err) {
    return { status: "error", message: errorMessage(err) };
  }
}

// ---------------------------------------------------------------------------
// Fleet table: bulk actions

export type BulkResult = { ok: true; message: string } | { ok: false; message: string };

/** Every cluster id matching the filter ("select all N matching"). */
export async function matchingClusterIds(filter: ListFilter): Promise<string[]> {
  const t = await api().fleet.table({ listFilter: filter, pageSize: 1, includeIds: true });
  return t.ids ?? [];
}

export async function addFleetLabel(target: { ids: string[] } | { filter: ListFilter }, label: string): Promise<BulkResult> {
  const m = /^([A-Za-z0-9._/-]{1,63})=([A-Za-z0-9._-]{0,63})$/.exec(label.trim());
  if (!m) return { ok: false, message: "Write the label as key=value" };
  try {
    const clusterIds = "ids" in target ? target.ids : await matchingClusterIds(target.filter);
    if (!clusterIds.length) return { ok: false, message: "No clusters selected" };
    const { updated } = await api().fleet.addLabel({ clusterIds, key: m[1]!, value: m[2]! });
    revalidatePath("/fleet");
    return { ok: true, message: `Set ${m[1]}=${m[2]} on ${updated} cluster${updated === 1 ? "" : "s"}` };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

/** New agent tokens for each cluster (owners/admins; at most 25); shown once, never stored. */
export async function rotateFleetTokens(ids: string[]): Promise<{ ok: true; tokens: { id: string; agentToken: string }[]; message: string | null } | { ok: false; message: string }> {
  if (ids.length > 25) return { ok: false, message: "Rotate at most 25 agent tokens at a time" };
  const tokens: { id: string; agentToken: string }[] = [];
  try {
    for (const id of ids) tokens.push({ id, agentToken: (await api().clusters.rotateToken({ id })).agentToken });
    return { ok: true, tokens, message: null };
  } catch (err) {
    // Tokens already rotated must still be shown: their old ones no longer work.
    return tokens.length ? { ok: true, tokens, message: `Stopped after ${tokens.length}: ${errorMessage(err)}` } : { ok: false, message: errorMessage(err) };
  }
}

/** Every matching row (up to 5000), for the browser to turn into CSV. */
export async function fleetRowsForExport(filter: ListFilter, sort: FleetSortKey, dir: "asc" | "desc") {
  return (await api().fleet.table({ listFilter: filter, sort, dir, pageSize: 5000 })).rows;
}

// ---------------------------------------------------------------------------
// Cluster settings (owners/admins; the API audits each change)

export type ClusterEdit = {
  environment?: string | null;
  region?: string | null;
  removeLabels?: string[];
  driver?: Driver;
  gitopsRepoId?: string | null;
  /** Argo CD clusters: Argo CD's namespace, project, destination and sync policy (null: the defaults). */
  argocd?: ArgoClusterSettings | null;
};

/** Edit a cluster's environment, region, labels or driver (clusters.update). */
export async function updateClusterSettings(id: string, edit: ClusterEdit, done: string): Promise<BulkResult> {
  if (edit.driver && !DRIVERS.includes(edit.driver)) return { ok: false, message: "Pick a delivery driver." };
  try {
    await api().clusters.update({ id, ...edit });
    revalidatePath(`/fleet/${id}`);
    revalidatePath("/fleet");
    return { ok: true, message: done };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

/** Deregister a cluster (clusters.deregister): `confirmName` must be its name. */
export async function deregisterCluster(id: string, confirmName: string): Promise<BulkResult> {
  try {
    await api().clusters.deregister({ id, confirmName });
    revalidatePath("/fleet");
    return { ok: true, message: `Deregistered ${confirmName}` };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}
