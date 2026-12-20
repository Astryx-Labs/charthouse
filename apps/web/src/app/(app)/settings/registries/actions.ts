"use server";

import type { RegistryProvider } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type RegistryState = { error: string | null; ok?: boolean; message?: string };

const opt = (form: FormData, k: string) => String(form.get(k) ?? "").trim() || undefined;

export async function createRegistry(_prev: RegistryState, form: FormData): Promise<RegistryState> {
  try {
    const provider = opt(form, "provider") as RegistryProvider | undefined;
    const region = opt(form, "region");
    await api().registries.create({
      name: String(form.get("name") ?? "").trim(),
      url: String(form.get("url") ?? "").trim(),
      provider,
      options: provider === "ecr" && region ? { region } : undefined,
      credentialsRef: opt(form, "credentialsRef"),
      pullSecretName: opt(form, "pullSecretName"),
    });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/registries");
  return { error: null, ok: true };
}

export async function deleteRegistry(_prev: RegistryState, form: FormData): Promise<RegistryState> {
  try {
    await api().registries.delete({ id: String(form.get("id") ?? "") });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/registries");
  return { error: null };
}

export async function publishVersion(_prev: RegistryState, form: FormData): Promise<RegistryState> {
  const chartVersionId = String(form.get("chartVersionId") ?? "");
  try {
    const r = await api().registries.publish({ chartVersionId, registryId: String(form.get("registryId") ?? "") });
    revalidatePath(`/charts/${String(form.get("chartId") ?? "")}/versions/${chartVersionId}`);
    return { error: null, ok: true, message: r.existed ? `Already published at ${r.ref}` : `Published ${r.ref}${r.rebuilt ? " (archive rebuilt from stored files)" : ""}` };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export type CheckResult = { ok: boolean; message: string };

export async function checkRegistry(id: string, repository?: string): Promise<CheckResult> {
  try {
    return await api().registries.check({ id, repository: repository?.trim() || undefined });
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

export type TagsResult = { error: string | null; repository?: string; tags?: string[]; total?: number; truncated?: boolean };

export async function listRegistryTags(id: string, repository: string): Promise<TagsResult> {
  try {
    return { error: null, ...(await api().registries.tags({ id, repository: repository.trim() })) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export type DigestResult = { tag: string; digest: string | null; error: string | null };

/** Resolve digests for up to 20 tags (the newest the browser shows), four at a time. */
export async function resolveRegistryTags(id: string, repository: string, tags: string[]): Promise<DigestResult[]> {
  const queue = tags.slice(0, 20);
  const out: DigestResult[] = [];
  async function worker() {
    for (let tag = queue.shift(); tag !== undefined; tag = queue.shift()) {
      try {
        out.push({ tag, digest: (await api().registries.resolve({ id, repository, tag })).digest, error: null });
      } catch (err) {
        out.push({ tag, digest: null, error: errorMessage(err) });
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}
