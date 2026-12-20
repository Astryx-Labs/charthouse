/** How changes reach a cluster, per driver: the same plan and approvals for all four, only delivery differs. */
export const DELIVERY_PATH = {
  flux: "Charthouse opens a pull request to the GitOps repo; Flux pulls it once merged.",
  argocd: "Charthouse opens a pull request to the GitOps repo; Argo CD syncs it once merged.",
  helm: "The spoke agent applies signed commands from Charthouse with Helm, after approval.",
  managed: "The spoke agent applies signed commands from Charthouse, after approval.",
} as const;
