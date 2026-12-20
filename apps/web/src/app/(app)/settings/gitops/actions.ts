"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type RepoState = { error: string | null; message?: string; ok?: boolean };

const opt = (form: FormData, k: string) => String(form.get(k) ?? "").trim() || undefined;

const PROVIDERS = ["github", "gitlab", "gitea", "local"] as const;

export async function createRepo(_prev: RepoState, form: FormData): Promise<RepoState> {
  const provider = PROVIDERS.find((p) => p === form.get("provider")) ?? "github";
  // The GitHub App is GitHub-only; GitLab and Gitea always use a token from a secret.
  const auth = provider === "github" && form.get("auth") !== "token" ? "app" : "token";
  try {
    await api().gitops.create({
      name: String(form.get("name") ?? "").trim(),
      provider,
      url: String(form.get("url") ?? "").trim(),
      apiUrl: opt(form, "apiUrl"),
      baseBranch: opt(form, "baseBranch"),
      pathPrefix: opt(form, "pathPrefix"),
      auth,
      credentialsRef: auth === "token" ? opt(form, "credentialsRef") : undefined,
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/gitops");
  return { error: null, ok: true };
}

export async function repoAction(_prev: RepoState, form: FormData): Promise<RepoState> {
  const id = String(form.get("id") ?? "");
  try {
    if (form.get("action") === "delete") {
      await api().gitops.delete({ id });
      revalidatePath("/settings/gitops");
      return { error: null };
    }
    const r = await api().gitops.check({ id });
    return { error: r.ok ? null : r.message, message: r.ok ? r.message : undefined, ok: r.ok };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export type GithubAppState = { error: string | null; postUrl?: string; manifest?: string };

/** Owners: start the GitHub App manifest flow. The client posts the manifest to GitHub. */
export async function startGithubApp(_prev: GithubAppState, form: FormData): Promise<GithubAppState> {
  try {
    const r = await api().gitops.githubAppManifest({ githubOrg: opt(form, "githubOrg"), name: opt(form, "appName"), returnTo: form.get("returnTo") === "setup" ? "setup" : "settings" });
    return { error: null, postUrl: r.postUrl, manifest: r.manifest };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function assignRepo(_prev: RepoState, form: FormData): Promise<RepoState> {
  const clusterId = String(form.get("clusterId") ?? "");
  const repoId = String(form.get("repoId") ?? "") || null;
  try {
    await api().gitops.assign({ clusterId, repoId });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/fleet/${clusterId}`);
  return { error: null, ok: true, message: repoId ? "Connected" : "Detached" };
}
