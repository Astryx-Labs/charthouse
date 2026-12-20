/**
 * Drift labels for server and client components alike. They live outside drift-panel.tsx ("use client"): a server
 * component importing a plain object from a client module gets a client reference, not the object, so the labels
 * rendered empty on the Drift page.
 */
import type { DriftDetail, DriftKind } from "@charthouse/contracts";

export const DRIFT_KIND_LABEL: Record<DriftKind, string> = {
  version: "Version moved",
  values: "Values changed",
  outside: "Changed outside Charthouse",
  git: "Edited in Git",
  objects: "Objects edited",
  paused: "Paused or out of sync",
  crd: "CRD drift",
};

/** Kinds in running text (core/release-drift driftKindsText; that module uses node:crypto, so not in the browser). */
export const driftKindsText = (kinds: readonly DriftKind[]) => kinds.map((k) => DRIFT_KIND_LABEL[k]).map((l) => (/^[A-Z]{2}/.test(l) ? l : `${l[0]!.toLowerCase()}${l.slice(1)}`)).join(", ");

export const DRIVER_LABEL: Record<DriftDetail["driver"], string> = { flux: "Flux", argocd: "Argo CD", helm: "Helm", managed: "Managed" };
