"use server";

import type { AdmissionCluster, AdmissionPreview, EnvironmentRequirement, ImageSignature, PlanSignatures, RequirementPreview, SignerInput } from "@charthouse/contracts";
import { revalidatePath } from "next/cache";

import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

/*
 * Signature verification from the web: the trust policy, an image's result, exceptions, the plan's re-check and
 * admission policies. Every call goes through the API with the viewer's session (org-scoped, role-checked there).
 */

export type SignatureResult<T = undefined> = { error: string | null; ok?: boolean; message?: string; data?: T };

const revalidate = () => {
  revalidatePath("/settings/signatures");
  revalidatePath("/settings/signatures/admission");
  revalidatePath("/images");
  revalidatePath("/settings/security/exceptions");
  revalidatePath("/issues");
};

async function attempt<T>(fn: () => Promise<T>, message?: string): Promise<SignatureResult<T>> {
  try {
    const data = await fn();
    revalidate();
    return { error: null, ok: true, data, message };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function saveSigner(input: SignerInput) {
  return attempt(() => api().signatures.saveSigner(input), input.id ? "Signer saved." : "Signer added.");
}

export async function deleteSigner(id: string) {
  return attempt(() => api().signatures.deleteSigner({ id }), "Signer removed.");
}

export async function previewRequirement(input: EnvironmentRequirement): Promise<SignatureResult<RequirementPreview>> {
  try {
    return { error: null, ok: true, data: await api().signatures.previewRequirement(input) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function saveRequirement(input: EnvironmentRequirement & { confirmed: boolean }) {
  return attempt(() => api().signatures.saveRequirement(input), `${input.environment} saved.`);
}

export async function loadImageSignature(digest: string): Promise<SignatureResult<ImageSignature>> {
  try {
    return { error: null, ok: true, data: await api().signatures.image({ digest }) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function recheckImage(digest: string): Promise<SignatureResult<ImageSignature>> {
  return attempt(() => api().signatures.recheck({ digest }), "Checked again.");
}

export async function requestSignatureException(input: { digest: string; environment: string; reason: string; days: number }) {
  return attempt(() => api().signatures.requestException(input), "Asked: an Approver, Admin or Owner (not you) approves it.");
}

export async function approveSignatureException(id: string) {
  return attempt(() => api().signatures.approveException({ id }), "Approved.");
}

export async function revokeSignatureException(id: string, note: string) {
  return attempt(() => api().signatures.revokeException({ id, note }), "Revoked.");
}

export async function recheckRollout(ref: string): Promise<SignatureResult<PlanSignatures>> {
  const out = await attempt(() => api().signatures.recheckRollout({ ref }), "Signatures checked again.");
  revalidatePath(`/rollouts/${ref}`);
  return out;
}

export async function previewAdmission(input: { clusterId: string; engine?: AdmissionCluster["engine"]; mode?: AdmissionCluster["mode"] }): Promise<SignatureResult<AdmissionPreview>> {
  try {
    return { error: null, ok: true, data: await api().signatures.admissionPreview(input) };
  } catch (err) {
    return { error: errorMessage(err) };
  }
}

export async function setAdmission(input: { clusterId: string; engine: AdmissionCluster["engine"]; mode: AdmissionCluster["mode"]; confirmed: boolean }) {
  return attempt(() => api().signatures.admissionSet(input), "Saved. Deliver it to apply.");
}

export async function deliverAdmission(clusterId: string) {
  return attempt(() => api().signatures.admissionDeliver({ clusterId }));
}

export async function setAdmissionOptIn(clusterId: string, on: boolean) {
  return attempt(() => api().signatures.admissionSetOptIn({ clusterId, on }), on ? "Admission policies turned on for this cluster." : "Admission policies turned off for this cluster.");
}
