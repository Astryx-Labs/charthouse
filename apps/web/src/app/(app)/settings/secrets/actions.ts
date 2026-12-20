"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

export type FormState = { error: string | null; ok?: boolean };
type Provider = "aws-secrets-manager" | "azure-keyvault" | "vault" | "gcp-secret-manager";

const scopeOf = (form: FormData) => ({ kind: form.get("scopeKind") === "cluster" ? ("cluster" as const) : ("environment" as const), value: String(form.get("scopeValue") ?? "").trim() });

async function act(fn: () => Promise<unknown>): Promise<FormState> {
  try {
    await fn();
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath("/settings/secrets");
  return { error: null, ok: true };
}

export async function addAgeKey(_prev: FormState, form: FormData): Promise<FormState> {
  return act(() => api().secrets.addAgeKey({ scope: scopeOf(form), name: String(form.get("name") ?? "").trim(), recipient: String(form.get("recipient") ?? "").trim() }));
}

export async function deleteAgeKey(_prev: FormState, form: FormData): Promise<FormState> {
  return act(() => api().secrets.deleteAgeKey({ id: String(form.get("id") ?? "") }));
}

export async function setStore(_prev: FormState, form: FormData): Promise<FormState> {
  return act(() =>
    api().secrets.setStore({
      scope: scopeOf(form),
      kind: form.get("kind") === "ClusterSecretStore" ? "ClusterSecretStore" : "SecretStore",
      nameTemplate: String(form.get("nameTemplate") ?? "").trim(),
      provider: String(form.get("provider") ?? "aws-secrets-manager") as Provider,
    }),
  );
}

export async function deleteStore(_prev: FormState, form: FormData): Promise<FormState> {
  return act(() => api().secrets.deleteStore({ id: String(form.get("id") ?? "") }));
}

export async function setCluster(_prev: FormState, form: FormData): Promise<FormState> {
  return act(() =>
    api().secrets.setCluster({
      clusterId: String(form.get("clusterId") ?? ""),
      decryptInCluster: form.get("decryptInCluster") === "on",
      readSecretsInCluster: form.get("readSecretsInCluster") === "on",
      argocdSopsPlugin: form.get("argocdSopsPlugin") === "on",
    }),
  );
}
