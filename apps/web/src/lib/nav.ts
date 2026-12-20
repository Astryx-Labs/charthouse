/**
 * The navigation's structure: groups, pages and their names, shared by the sidebar (components/nav-links.tsx
 * adds the icons) and every top-level page's breadcrumb (`Group / Page`, navCrumbs). One place for names, so
 * the nav, the breadcrumb and the page agree. Server-safe: no React.
 */

export type NavIcon =
  | "overview"
  | "issues"
  | "charts"
  | "crds"
  | "images"
  | "secrets"
  | "clusters"
  | "environments"
  | "topology"
  | "drift"
  | "rollouts"
  | "promotions"
  | "keep"
  | "freezes"
  | "gitops"
  | "vulnerabilities"
  | "misconfigurations"
  | "policies"
  | "audit"
  | "docs"
  | "settings";

export type NavEntry = { href: string; label: string; icon: NavIcon };
export type NavSection = { label: string | null; items: NavEntry[] };

export const NAV_SECTIONS: NavSection[] = [
  {
    label: null,
    items: [
      { href: "/", label: "Overview", icon: "overview" },
      { href: "/issues", label: "Issues", icon: "issues" },
    ],
  },
  {
    label: "Inventory",
    items: [
      { href: "/charts", label: "Charts", icon: "charts" },
      { href: "/crds", label: "CRDs", icon: "crds" },
      { href: "/images", label: "Images", icon: "images" },
      // The org-wide secret sources (SOPS keys, External Secrets stores); values layers live on each chart.
      { href: "/settings/secrets", label: "Secrets", icon: "secrets" },
    ],
  },
  {
    label: "Fleet",
    items: [
      { href: "/fleet", label: "Clusters", icon: "clusters" },
      { href: "/settings/environments", label: "Environments", icon: "environments" },
      { href: "/topology", label: "Topology", icon: "topology" },
      { href: "/drift", label: "Drift", icon: "drift" },
    ],
  },
  {
    label: "Delivery",
    items: [
      { href: "/rollouts", label: "Rollouts", icon: "rollouts" },
      { href: "/promotions", label: "Promotions", icon: "promotions" },
      { href: "/keep-current", label: "Keep current", icon: "keep" },
      { href: "/settings/freezes", label: "Change freezes", icon: "freezes" },
      { href: "/settings/gitops", label: "GitOps repos", icon: "gitops" },
    ],
  },
  {
    label: "Security",
    items: [
      { href: "/vulnerabilities", label: "Vulnerabilities", icon: "vulnerabilities" },
      { href: "/misconfigurations", label: "Misconfigurations", icon: "misconfigurations" },
      { href: "/settings/security", label: "Scan policies", icon: "policies" },
    ],
  },
  { label: "Governance", items: [{ href: "/audit", label: "Audit log", icon: "audit" }] },
];

export const NAV_FOOTER_ENTRIES: NavEntry[] = [
  { href: "/docs", label: "Docs", icon: "docs" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

export type Crumb = { href?: string; label: string };

/**
 * A top-level page's breadcrumb: `Group / Page` from the nav (the group is plain text, the page is the
 * current one). Pages outside a group (Overview, Issues) get none.
 */
export function navCrumbs(href: string): Crumb[] | undefined {
  for (const s of NAV_SECTIONS) {
    const item = s.items.find((i) => i.href === href);
    if (item) return s.label ? [{ label: s.label }, { label: item.label }] : undefined;
  }
  return undefined;
}

/** A page's nav label (e.g. "CRDs" for /crds), for breadcrumbs of pages under it. */
export function navLabel(href: string): string {
  return [...NAV_SECTIONS.flatMap((s) => s.items), ...NAV_FOOTER_ENTRIES].find((i) => i.href === href)?.label ?? href;
}
