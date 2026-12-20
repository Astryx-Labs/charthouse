"use server";

import { checkPathPrefix, parseNamespaces } from "@charthouse/core/bootstrap";
import type { Driver, InstallSettings, SetupStepId, TeamSize } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { parseArgoSettings } from "../(app)/fleet/actions";

export type ActionState = { error: string | null; message?: string; ok?: boolean };

const str = (form: FormData, k: string) => String(form.get(k) ?? "").trim();

export async function skipStep(form: FormData): Promise<void> {
  const step = str(form, "step") as SetupStepId;
  const next = str(form, "next");
  await api().setup.skip({ step, skipped: form.get("undo") !== "1" });
  revalidatePath("/setup");
  if (next) redirect(`/setup?step=${encodeURIComponent(next)}`);
}

/** Hide the wizard (no more redirects after sign-in). Settings → Setup brings it back. */
export async function dismissSetup(form: FormData): Promise<void> {
  const dismissed = form.get("dismissed") !== "0";
  await api().setup.dismiss({ dismissed });
  revalidatePath("/setup");
  if (dismissed) redirect("/");
}

export async function saveGithubAppId(_prev: ActionState, form: FormData): Promise<ActionState> {
  try {
    await api().setup.saveGithubAppId({ appId: str(form, "appId") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/setup");
  return { error: null, ok: true, message: "Saved" };
}

const PROVIDERS = ["github", "gitlab", "gitea", "local"] as const;

/** Step 3: connect the repo (path prefix validated, default "charthouse"), then run Check access. */
export async function connectRepo(_prev: ActionState, form: FormData): Promise<ActionState> {
  const provider = PROVIDERS.find((p) => p === form.get("provider")) ?? "github";
  const auth = provider === "github" && form.get("auth") !== "token" ? "app" : "token";
  const prefix = checkPathPrefix(str(form, "pathPrefix"));
  if ("error" in prefix) return { error: `Path prefix: ${prefix.error}` };
  try {
    const { id } = await api().gitops.create({
      name: str(form, "name"),
      provider,
      url: str(form, "url"),
      apiUrl: str(form, "apiUrl") || undefined,
      baseBranch: str(form, "baseBranch") || undefined,
      pathPrefix: prefix.prefix,
      auth,
      credentialsRef: auth === "token" ? str(form, "credentialsRef") || undefined : undefined,
    });
    revalidatePath("/setup");
    const check = await api().gitops.check({ id });
    return check.ok ? { error: null, ok: true, message: `Connected. ${check.message}` } : { error: `Connected, but Check access failed: ${check.message}` };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function checkRepo(id: string): Promise<ActionState> {
  try {
    const r = await api().gitops.check({ id });
    return r.ok ? { error: null, ok: true, message: r.message } : { error: r.message };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

const DRIVERS = ["flux", "argocd", "helm", "managed"] as const;
const TEAM: TeamSize[] = ["solo", "team", "organization"];

/** Step 2: how the organization delivers and who uses it. Then on to the first step those choices need. */
export async function saveChoices(_prev: ActionState, form: FormData): Promise<ActionState> {
  const drivers = DRIVERS.filter((d) => form.getAll("driver").includes(d));
  const teamSize = TEAM.find((t) => t === form.get("teamSize"));
  if (!drivers.length) return { error: "Pick at least one way you deliver" };
  if (!teamSize) return { error: "Pick who will use Charthouse" };
  try {
    await api().setup.saveChoices({ drivers, teamSize, chartSecrets: form.get("chartSecrets") === "on", authoring: form.get("authoring") === "on", environmentTemplate: form.get("environmentTemplate") === "on" });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/setup");
  if (teamSize === "organization") redirect("/settings/setup");
  redirect(`/setup?step=${drivers.some((d) => d === "flux" || d === "argocd") ? "git" : "signing"}`);
}

/**
 * The cluster step: register the cluster from setup (Flux / Argo CD connected to the repo; its environment becomes a
 * pipeline stage when it's new). The agent install comes next, with a one-time token; no agent token is shown here.
 */
export async function registerSetupCluster(_prev: ActionState, form: FormData): Promise<ActionState> {
  const driver = DRIVERS.find((d) => d === form.get("driver")) as Driver | undefined;
  if (!driver) return { error: "Pick a delivery driver" };
  const argo = driver === "argocd" ? await parseArgoSettings(form.get("argocd")) : {};
  if (argo.error) return { error: argo.error };
  let id: string;
  try {
    const repoId = str(form, "repoId");
    const out = await api().setup.registerCluster({ name: str(form, "name"), environment: str(form, "environment") || undefined, driver, repoId: (driver === "flux" || driver === "argocd") && repoId ? repoId : undefined, ...(argo.argocd ? { argocd: argo.argocd } : {}) });
    id = out.id;
    revalidatePath("/fleet");
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/setup");
  redirect(`/setup?step=cluster&cluster=${id}`);
}

const lines = (v: string) =>
  v
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/** The cluster step's driver-specific settings: what the generated agent install includes (and the Flux source). */
export async function saveInstallSettings(_prev: ActionState, form: FormData): Promise<ActionState> {
  const clusterId = str(form, "clusterId");
  const has = (k: string) => form.has(k);
  const input: Partial<Omit<InstallSettings, "clusterId">> & { clusterId: string } = { clusterId };
  if (has("fluxSource")) {
    const [namespace, name] = str(form, "fluxSource").replace(/^GitRepository\s+/i, "").split("/");
    if (!namespace || !name) return { error: "Flux source: namespace/name, e.g. flux-system/flux-system" };
    input.fluxSource = { namespace: namespace.trim(), name: name.trim() };
  }
  if (has("sopsSecret")) input.sopsSecret = str(form, "sopsSecret") || null;
  if (has("namespaces")) input.namespaces = lines(str(form, "namespaces"));
  for (const k of ["applyCrds", "helmHistory", "migrateStorage", "sopsAgeKey", "inClusterHub"] as const) if (has(`${k}-present`)) input[k] = form.get(k) === "on";
  try {
    await api().setup.saveInstallSettings(input);
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/setup");
  return { error: null, ok: true, message: "Saved. Re-apply the agent install to pick it up." };
}

export type MintState = { error: string | null; applyCommand?: string; valuesYaml?: string; expiresAt?: string; clusterName?: string };

/** The agent step: a one-time install (1 hour, single use) with exactly the access the cluster's settings need. */
export async function mintAgentInstall(clusterId: string): Promise<MintState> {
  try {
    const out = await api().setup.mintAgentInstall({ clusterId });
    revalidatePath("/setup");
    return { error: null, applyCommand: out.applyCommand, valuesYaml: out.valuesYaml, expiresAt: out.expiresAt, clusterName: out.clusterName };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export type AdoptionResult = { error: string | null; planned?: { release: string; ref: string }[]; failed?: { release: string; message: string }[] };

/** Existing releases: plan an adoption for each chosen release through the existing adopt flow (each still needs its approvals). */
export async function planAdoptions(picks: { clusterId: string; namespace: string; name: string; managedBy: "helm" | "flux" | "argocd" }[]): Promise<AdoptionResult> {
  const planned: { release: string; ref: string }[] = [];
  const failed: { release: string; message: string }[] = [];
  for (const p of picks.slice(0, 50)) {
    const release = `${p.namespace}/${p.name}`;
    try {
      const { ref } = await api().adoption.create(p);
      planned.push({ release, ref });
    } catch (err) {
      failed.push({ release, message: errorMessage(err) });
    }
  }
  revalidatePath("/setup");
  revalidatePath("/rollouts");
  return { error: null, planned, failed };
}

export async function assignClusterRepo(_prev: ActionState, form: FormData): Promise<ActionState> {
  try {
    await api().gitops.assign({ clusterId: str(form, "clusterId"), repoId: str(form, "repoId") || null });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/setup");
  return { error: null, ok: true };
}

export type PreviewState = ActionState & { files?: { path: string; content: string; note: string }[]; rootLine?: string };

export async function previewBootstrap(clusterId: string, namespaces: string): Promise<PreviewState> {
  const ns = parseNamespaces(namespaces);
  if ("error" in ns) return { error: ns.error };
  try {
    const plan = await api().setup.bootstrapPreview({ clusterId, namespaces: ns.namespaces });
    return { error: null, files: plan.files, rootLine: plan.rootLine };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function openBootstrap(clusterId: string, namespaces: string): Promise<ActionState> {
  const ns = parseNamespaces(namespaces);
  if ("error" in ns) return { error: ns.error };
  try {
    const r = await api().setup.bootstrapOpen({ clusterId, namespaces: ns.namespaces });
    revalidatePath("/setup");
    return { error: null, ok: true, message: r.changed ? (r.prUrl ? "Pull request opened" : `Branch ${r.branch} pushed`) : "Already on the base branch: nothing to change" };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function confirmBootstrap(form: FormData): Promise<void> {
  await api().setup.bootstrapConfirm({ clusterId: str(form, "clusterId"), what: form.get("what") === "ready" ? "ready" : "merged" });
  revalidatePath("/setup");
}
