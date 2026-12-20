"use server";

import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

type Scope = { kind: "environment" | "label" | "cluster"; value: string };
type ExternalScope = { keys: string[]; prefixTemplate?: string | null; nameTemplate?: string | null };
export type SecretsResult = { error: string | null; ok?: boolean };

/** Keys and editors. */
export async function saveSecretSettings(input: { chartId: string; keys: { key: string; mode: "values" | "secret"; valuePath: string | null }[]; editors: { name: string; recipient: string }[] }): Promise<SecretsResult> {
  try {
    await api().secrets.setChart(input);
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/charts/${input.chartId}`);
  return { error: null, ok: true };
}

/** Who to encrypt a scope to (public keys) and the Secret's name/namespace. */
export async function scopeTarget(chartId: string, scope: Scope) {
  try {
    return { target: await api().secrets.target({ chartId, scope }), error: null };
  } catch (err) {
    return { target: null, error: errorMessage(err) };
  }
}

/** Save a scope: ciphertext (encrypted in the browser) and/or External Secrets KEYs. Never plaintext. */
export async function saveScopeSecrets(input: { chartId: string; scope: Scope; external: ExternalScope | null; sops?: { document: string; valuesDocument?: string | null } | null }): Promise<SecretsResult> {
  try {
    await api().secrets.save(input);
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/charts/${input.chartId}`);
  return { error: null, ok: true };
}

export async function deleteScopeSecrets(chartId: string, id: string): Promise<SecretsResult> {
  try {
    await api().secrets.delete({ id });
  } catch (err) {
    return { error: errorMessage(err) };
  }
  revalidatePath(`/charts/${chartId}`);
  return { error: null, ok: true };
}
