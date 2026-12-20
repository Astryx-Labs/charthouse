/**
 * Every list page's filter definition: which facets it has (in the bar or under "+ Filter"), its sorts and
 * groupings, and how its old URL parameters map onto the shared model (core/list-filter). The web renders
 * the bar from these, the API evaluates them, and saved views are canonicalised through them.
 */
import type { FacetDef, ListPageDef } from "./list-filter";

const SEVERITY = [
  { value: "critical", label: "Critical" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
] as const;
const DRIVERS = [
  { value: "flux", label: "Flux" },
  { value: "argocd", label: "Argo CD" },
  { value: "helm", label: "Helm" },
  { value: "managed", label: "Managed" },
] as const;

const list = (key: string, label: string, extra: Partial<FacetDef> = {}): FacetDef => ({ key, label, kind: "list", ...extra });
const toggle = (key: string, label: string, extra: Partial<FacetDef> = {}): FacetDef => ({ key, label, kind: "toggle", ...extra });

/** Moves `from=<value>` to `to=<mapped>` (old single-value parameters). */
function move(p: URLSearchParams, from: string, map: Record<string, [string, string] | null>) {
  const v = p.get(from);
  if (v === null) return;
  p.delete(from);
  const m = map[v];
  if (m && !p.has(m[0])) p.set(m[0], m[1]);
}

export const VULNERABILITIES: ListPageDef = {
  id: "vulnerabilities",
  path: "/vulnerabilities",
  noun: "vulnerabilities",
  searchLabel: "Search CVE, package, image or release",
  facets: [
    list("severity", "Severity", { bar: true, options: [...SEVERITY, { value: "unknown", label: "Unknown" }] }),
    toggle("fix", "Has a fix", { bar: true, hint: "A newer chart version or a package fix exists." }),
    toggle("kev", "Exploited (KEV)", { bar: true }),
    toggle("epss10", "EPSS ≥ 10%", { bar: true }),
    toggle("exploited", "Exploited or EPSS ≥ 10%", { hint: "KEV, or EPSS at or above 10% (the old default view)." }),
    list("chart", "Chart"),
    list("image", "Image"),
    list("pkg", "Package"),
    list("cluster", "Cluster"),
    list("environment", "Environment"),
    list("namespace", "Namespace"),
    list("driver", "Driver", { options: DRIVERS }),
    list("fixstatus", "Fix status", {
      options: [
        { value: "chart", label: "Upgrade the chart" },
        { value: "package", label: "Package fix only" },
        { value: "none", label: "No fix yet" },
      ],
    }),
    { key: "epss", label: "EPSS range", kind: "range", unit: "%" },
    list("source", "Found by", {
      options: [
        { value: "running", label: "Running images" },
        { value: "pre-deploy", label: "Pre-deploy (chart defaults)" },
        { value: "in-cluster", label: "In-cluster (Trivy Operator)" },
      ],
    }),
    list("decision", "Decision", {
      options: [
        { value: "open", label: "No decision" },
        { value: "not-affected", label: "Not affected" },
      ],
    }),
  ],
  sorts: [
    { key: "risk", label: "Risk" },
    { key: "severity", label: "Severity" },
    { key: "epss", label: "EPSS" },
    { key: "cve", label: "CVE" },
  ],
  defaultSort: "risk",
  groups: [
    { key: "none", label: "CVE" },
    { key: "pkg", label: "Package" },
    { key: "image", label: "Image" },
    { key: "release", label: "Release" },
    { key: "cluster", label: "Cluster" },
  ],
  defaultGroup: "none",
  legacy: (p) => {
    // `exploited=0` turned the old default off; nothing is on by default now. `all=1` showed "not affected": shown always now.
    if (p.get("exploited") === "0") p.delete("exploited");
    p.delete("all");
  },
};

export const ISSUE_KIND_OPTIONS = [
  { value: "crd_drift", label: "CRD drift" },
  { value: "rollout_failed", label: "Rollout · failed wave" },
  { value: "rollout_paused", label: "Rollout · paused" },
  { value: "agent_silent", label: "Agent silent" },
  { value: "policy_violation", label: "Version policy" },
  { value: "command_failed", label: "Signed command" },
  { value: "automation_failed", label: "Automation" },
  { value: "rendered_check", label: "Rendered check" },
  { value: "vulnerability", label: "Vulnerability" },
  { value: "exception_expiring", label: "Acceptance expiring" },
  { value: "agent_version_skew", label: "Agent version" },
  { value: "release_drift", label: "Release drift" },
  { value: "unsigned_image", label: "Unsigned image" },
] as const;

export const ISSUES: ListPageDef = {
  id: "issues",
  path: "/issues",
  noun: "issues",
  searchLabel: "Search title, cluster, CRD…",
  facets: [
    list("severity", "Severity", { bar: true, options: SEVERITY }),
    list("status", "Status", {
      bar: true,
      options: [
        { value: "open", label: "Open" },
        { value: "acknowledged", label: "Acknowledged" },
        { value: "snoozed", label: "Snoozed" },
      ],
      default: ["open", "acknowledged"],
      hint: "Open and acknowledged by default; snoozed issues come back when the snooze runs out.",
    }),
    toggle("mine", "Assigned to me", { bar: true }),
    list("kind", "Type", { options: ISSUE_KIND_OPTIONS }),
    list("cluster", "Cluster"),
    list("env", "Environment", { aliases: ["environment"] }),
    list("chart", "Chart"),
    list("owner", "Owner"),
    { key: "age", label: "Age", kind: "range", unit: "days" },
    list("raised", "Raised by", { hint: "What raised a vulnerability above the scanner's own severity." }),
  ],
  sorts: [
    { key: "priority", label: "Priority" },
    { key: "newest", label: "Newest" },
    { key: "oldest", label: "Oldest" },
  ],
  defaultSort: "priority",
  legacy: (p) => {
    // status=active was the old default (open + acknowledged); status=all is "no status filter".
    const s = p.get("status");
    if (s === "active") p.delete("status");
    const a = p.get("assignee");
    if (a !== null) {
      p.delete("assignee");
      if (a === "me") p.set("mine", "1");
      else if (a === "unassigned" && !p.has("owner")) p.set("owner", "unassigned");
    }
  },
};

export const IMAGES: ListPageDef = {
  id: "images",
  path: "/images",
  noun: "images",
  searchLabel: "Search images, releases, clusters",
  facets: [
    list("signature", "Signature", {
      bar: true,
      options: [
        { value: "verified", label: "Verified" },
        { value: "untrusted", label: "Untrusted signer" },
        { value: "unsigned", label: "Unsigned" },
        { value: "not_checked", label: "Not checked" },
      ],
    }),
    toggle("critfix", "Critical with a fix", { bar: true }),
    list("pinned", "Pinned", {
      bar: true,
      options: [
        { value: "digest", label: "By digest" },
        { value: "tag", label: "Tag only" },
      ],
    }),
    list("registry", "Registry"),
    list("release", "Release"),
    list("cluster", "Cluster"),
    list("namespace", "Namespace"),
    list("os", "Base OS"),
    list("scan", "Scanned", {
      options: [
        { value: "scanned", label: "Scanned" },
        { value: "failed", label: "Scan failed" },
        { value: "pending", label: "Waiting" },
        { value: "no_digest", label: "No digest yet" },
        { value: "no_repository", label: "Not a valid reference" },
      ],
    }),
    toggle("kev", "Has KEV"),
  ],
  sorts: [
    { key: "risk", label: "Risk" },
    { key: "name", label: "Name" },
    { key: "scanned", label: "Last scanned" },
  ],
  defaultSort: "risk",
  legacy: (p) => {
    move(p, "filter", { unsigned: ["signature", "unsigned"], "critical-fix": ["critfix", "1"], "tag-only": ["pinned", "tag"], all: null });
    // Before verification: signed=yes|no|unknown (a `.sig` tag found or not).
    move(p, "signed", { yes: ["signature", "verified"], no: ["signature", "unsigned"], unknown: ["signature", "not_checked"] });
  },
};

export const MISCONFIGURATIONS: ListPageDef = {
  id: "misconfigurations",
  path: "/misconfigurations",
  noun: "rules",
  searchLabel: "Search rule, release or object",
  facets: [
    list("severity", "Severity", { bar: true, options: SEVERITY }),
    list("fixin", "Where the fix lives", {
      bar: true,
      options: [
        { value: "values", label: "Your values" },
        { value: "chart", label: "The chart" },
        { value: "both", label: "Both" },
        { value: "unknown", label: "Can't tell" },
      ],
      hint: "Only known in the as-deployed view.",
    }),
    toggle("accepted", "Has accepted findings", { bar: true }),
    list("rule", "Rule"),
    list("release", "Release"),
    list("chart", "Chart"),
    list("cluster", "Cluster"),
    list("environment", "Environment"),
  ],
  sorts: [
    { key: "severity", label: "Severity" },
    { key: "releases", label: "Most releases" },
    { key: "rule", label: "Rule" },
  ],
  defaultSort: "severity",
  legacy: (p) => {
    move(p, "sev", { high: ["severity", "critical,high"] });
    move(p, "fix", { values: ["fixin", "values"] });
  },
};

export const CLUSTERS: ListPageDef = {
  id: "fleet",
  path: "/fleet",
  noun: "clusters",
  searchLabel: "Filter by name, label, region…",
  facets: [
    list("env", "Environment", { bar: true, aliases: ["environment"] }),
    list("health", "Health", {
      bar: true,
      options: [
        { value: "healthy", label: "Healthy" },
        { value: "progressing", label: "Progressing" },
        { value: "degraded", label: "Degraded" },
        { value: "unknown", label: "Unknown" },
      ],
    }),
    list("driver", "Driver", { bar: true, options: DRIVERS }),
    list("region", "Region"),
    list("label", "Label"),
    list("agent", "Agent version"),
    toggle("skew", "Agent behind the hub", { hint: "The agent's version is older than the hub's." }),
    list("kube", "Kubernetes version"),
    list("repo", "GitOps repo"),
    toggle("direct", "Direct apply on"),
    toggle("drift", "Has CRD drift"),
    toggle("silent", "Agent silent"),
    list("chart", "Running chart"),
  ],
  sorts: [
    { key: "name", label: "Name" },
    { key: "environment", label: "Environment" },
    { key: "region", label: "Region" },
    { key: "driver", label: "Driver" },
    { key: "kubeVersion", label: "Kubernetes" },
    { key: "drift", label: "Drift" },
    { key: "health", label: "Health" },
    { key: "releases", label: "Releases" },
    { key: "lastSeen", label: "Last seen" },
    { key: "chartVersion", label: "Chart version" },
  ],
  defaultSort: "name",
};

export const ROLLOUTS: ListPageDef = {
  id: "rollouts",
  path: "/rollouts",
  noun: "rollouts",
  searchLabel: "Search ref, chart or version",
  facets: [
    list("status", "Status", {
      bar: true,
      options: [
        { value: "planned", label: "Awaiting approval" },
        { value: "approved", label: "Approved" },
        { value: "running", label: "Running" },
        { value: "paused", label: "Paused" },
        { value: "done", label: "Done" },
        { value: "aborted", label: "Aborted" },
      ],
    }),
    toggle("mine", "Mine", { bar: true, hint: "Rollouts you planned." }),
    list("chart", "Chart"),
    list("kind", "Kind", {
      options: [
        { value: "upgrade", label: "Upgrade or install" },
        { value: "remove", label: "Remove" },
        { value: "adopt", label: "Adopt" },
      ],
    }),
    list("environment", "Environment"),
    list("cluster", "Cluster"),
    list("driver", "Driver", { options: DRIVERS }),
    { key: "created", label: "Created", kind: "date" },
    list("approver", "Approver"),
  ],
  sorts: [
    { key: "newest", label: "Newest" },
    { key: "oldest", label: "Oldest" },
    { key: "chart", label: "Chart" },
  ],
  defaultSort: "newest",
};

export const CHARTS: ListPageDef = {
  id: "charts",
  path: "/charts",
  noun: "charts",
  searchLabel: "Search name or description",
  facets: [
    list("type", "Type", {
      bar: true,
      options: [
        { value: "application", label: "Application" },
        { value: "library", label: "Library" },
      ],
    }),
    toggle("deployed", "Deployed", { bar: true, hint: "Some cluster runs it." }),
    list("source", "Source"),
    toggle("behind", "Behind", { bar: true, hint: "Some release runs an older version than the newest imported." }),
    list("archived", "Archived", {
      options: [
        { value: "no", label: "Active" },
        { value: "yes", label: "Archived" },
      ],
    }),
    toggle("crds", "Has CRDs"),
    { key: "updated", label: "Updated", kind: "date" },
  ],
  sorts: [
    { key: "name", label: "Name" },
    { key: "updated", label: "Recently updated" },
    { key: "deployed", label: "Most deployed" },
  ],
  defaultSort: "name",
  legacy: (p) => {
    // `archived=1` was "also show archived": everything shows now.
    if (p.get("archived") === "1") p.delete("archived");
  },
};

export const CRDS: ListPageDef = {
  id: "crds",
  path: "/crds",
  noun: "CRDs",
  searchLabel: "Search name, kind or group",
  facets: [
    toggle("drift", "Drifted on a cluster", { bar: true }),
    list("shipped", "Shipped by a chart", {
      bar: true,
      options: [
        { value: "yes", label: "Shipped by a chart" },
        { value: "no", label: "Not shipped by a chart" },
      ],
    }),
    list("group", "API group"),
    list("chart", "Chart"),
    list("cluster", "Cluster"),
    list("stored", "Stored versions", { hint: "storedVersions the clusters report." }),
    list("scope", "Scope", {
      options: [
        { value: "Namespaced", label: "Namespaced" },
        { value: "Cluster", label: "Cluster" },
      ],
    }),
  ],
  sorts: [
    { key: "name", label: "Name" },
    { key: "revisions", label: "Most revisions" },
  ],
  defaultSort: "name",
  groups: [
    { key: "chart", label: "Chart" },
    { key: "none", label: "None" },
  ],
  defaultGroup: "chart",
  legacy: (p) => move(p, "view", { all: ["group", "none"] }),
};

const auditRange = (hours: number, now: number) => new Date(now - hours * 3_600_000).toISOString().slice(0, 10);

export const AUDIT: ListPageDef = {
  id: "audit",
  path: "/audit",
  noun: "events",
  searchLabel: "Search actor, resource, ID…",
  facets: [
    list("actor", "Actor", { bar: true }),
    list("action", "Action", { bar: true, hint: "A value ending in “.” matches every action of that resource." }),
    list("resource", "Resource", { aliases: ["type"] }),
    list("via", "Via", {
      aliases: ["kind"],
      options: [
        { value: "person", label: "Session" },
        { value: "token", label: "API token" },
        { value: "agent", label: "Agent" },
        { value: "automation", label: "Automation" },
      ],
    }),
    { key: "at", label: "Date", kind: "date" },
    list("outcome", "Outcome", {
      options: [
        { value: "success", label: "Succeeded" },
        { value: "failure", label: "Failed or refused" },
      ],
    }),
  ],
  sorts: [{ key: "newest", label: "Newest" }],
  defaultSort: "newest",
  legacy: (p) => {
    const r = p.get("range");
    if (r === null) return;
    p.delete("range");
    const hours = { "24h": 24, "7d": 168, "30d": 720, "90d": 2160 }[r];
    if (hours && !p.has("at.min")) p.set("at.min", auditRange(hours, Date.now()));
  },
};

export const DRIFT: ListPageDef = {
  id: "drift",
  path: "/drift",
  noun: "drifted releases",
  searchLabel: "Search release, namespace, chart or cluster",
  facets: [
    list("kind", "What drifted", {
      bar: true,
      options: [
        { value: "version", label: "Version moved" },
        { value: "values", label: "Values changed" },
        { value: "outside", label: "Changed outside Charthouse" },
        { value: "git", label: "Edited in Git" },
        { value: "objects", label: "Objects edited" },
        { value: "paused", label: "Paused or out of sync" },
        { value: "crd", label: "CRD drift" },
      ],
    }),
    list("severity", "Severity", {
      bar: true,
      options: [
        { value: "breaking", label: "Breaking" },
        { value: "warning", label: "Warning" },
        { value: "notice", label: "Notice" },
      ],
    }),
    list("driver", "Delivered by", { options: DRIVERS }),
    list("environment", "Environment"),
    list("cluster", "Cluster"),
    toggle("snoozed", "Include snoozed", { bar: true, hint: "Snoozed drift is hidden only while this is off; it comes back by itself when the snooze ends or the drift changes." }),
  ],
  sorts: [
    { key: "severity", label: "Severity" },
    { key: "since", label: "Longest drifting" },
    { key: "release", label: "Release" },
  ],
  defaultSort: "severity",
};

export const LIST_PAGES = { vulnerabilities: VULNERABILITIES, issues: ISSUES, images: IMAGES, misconfigurations: MISCONFIGURATIONS, fleet: CLUSTERS, rollouts: ROLLOUTS, charts: CHARTS, crds: CRDS, audit: AUDIT, drift: DRIFT } as const;
export type ListPageId = keyof typeof LIST_PAGES;
export const LIST_PAGE_IDS = Object.keys(LIST_PAGES) as ListPageId[];
