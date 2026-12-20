/** Settings pages, grouped. Shared by the settings sub-nav and the /settings index; only pages that exist. */
export type SettingsLink = { href: string; label: string; description: string };
export type SettingsGroup = { label: string; links: SettingsLink[] };

export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    label: "Organization",
    links: [
      { href: "/settings/setup", label: "Setup", description: "How you deliver, and the setup steps that needs as health checks: Git, signing key, clusters, agents, existing releases, secrets, publishing." },
      { href: "/settings/members", label: "People and roles", description: "Who belongs to the organization, their organization role, and pending invitations." },
      { href: "/settings/access", label: "Teams and access", description: "Teams, scoped grants (environment, cluster labels, one cluster) and SSO groups." },
      { href: "/settings/roles", label: "Roles", description: "The five built-in roles, what each can do, and the rules that hold for every role." },
      { href: "/settings/access/check", label: "Check access", description: "Who can do what on which clusters, and why." },
      { href: "/settings/api-tokens", label: "API tokens", description: "Tokens for scripts and CI: an access level and a scope, never more than yours." },
    ],
  },
  {
    label: "Integrations",
    links: [
      { href: "/settings/gitops", label: "GitOps repos", description: "Where rollouts open pull requests for Flux and Argo CD clusters." },
      { href: "/settings/registries", label: "Registries", description: "OCI registries charts are published to and images are watched in." },
      { href: "/settings/notifications", label: "Notifications", description: "Slack and webhook channels for rollout and catalog events." },
    ],
  },
  {
    label: "Delivery",
    links: [
      { href: "/settings/environments", label: "Environments", description: "The promotion pipeline: approvals, bake times and allowed drivers per stage." },
      { href: "/settings/freezes", label: "Change freezes", description: "Windows when rollouts are held, for one environment or all." },
      { href: "/settings/automation", label: "Automation", description: "Background jobs and the automation each rollout and chart may run." },
    ],
  },
  {
    label: "Security",
    links: [
      { href: "/settings/security", label: "Scan policies", description: "Per-environment rules for known-exploited and critical CVEs, and the scan feeds." },
      { href: "/settings/security/exceptions", label: "Exceptions", description: "Accepted misconfigurations and CVE not-affected decisions: reasons, expiries, approvals, and the policy for them." },
    ],
  },
  {
    label: "Supply chain",
    links: [
      { href: "/settings/signatures", label: "Signatures", description: "Trusted signers (keyless or a key in a mounted secret) and Off / Warn / Require per environment for images, OCI charts and attestations." },
      { href: "/settings/signatures/admission", label: "Admission policies", description: "In-cluster enforcement generated from the trust policy: Sigstore policy-controller or Kyverno, warn or enforce, per cluster." },
    ],
  },
  {
    label: "Secrets",
    links: [{ href: "/settings/secrets", label: "Secrets", description: "SOPS age public keys and External Secrets stores. References and ciphertext only." }],
  },
  {
    label: "Data",
    links: [{ href: "/settings/backup", label: "Backup", description: "A Git mirror of the catalog and configuration." }],
  },
];
