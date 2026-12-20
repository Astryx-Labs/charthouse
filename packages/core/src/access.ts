/**
 * Roles and access: who may do what, where, and why. Pure; the domain layer
 * loads the grants (organization membership, team and person bindings, API
 * tokens) and the clusters, and asks here.
 *
 * - Five built-in roles. Owner and Admin are organization-wide; Operator,
 *   Approver and Viewer can be scoped to an environment, to clusters matching
 *   labels, or to one cluster. ROLE_CAPABILITIES is the matrix in Settings ›
 *   Roles, and the source of truth for every check.
 * - Today's Better Auth member role "member" reads as Operator (the approved
 *   design; Operator also plans and delivers rollouts); "owner" and "admin" stay.
 * - Grants are a union: a narrower binding never removes rights a wider one gives.
 * - Cluster actions (see, plan, approve, deliver, security decisions on one
 *   release) are checked per cluster, and a plan needs the role on EVERY cluster
 *   it touches. Organization actions (charts, cluster registration, settings,
 *   people) need a whole-organization grant.
 * - API tokens get a level and a scope, and can never exceed their creator:
 *   at use, a token may act only where its level, its scope AND its creator's
 *   current grants all allow it. Tokens never approve, never manage people,
 *   roles or tokens, and never register clusters or change drivers or opt-ins.
 *
 * Every decision carries a human reason ("team payments-leads grants Approver
 * on prod clusters labelled team=payments"), shown on disabled buttons and in
 * Settings › Access › Check access.
 */

export const ROLES = ["owner", "admin", "operator", "approver", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABEL: Record<Role, string> = { owner: "Owner", admin: "Admin", operator: "Operator", approver: "Approver", viewer: "Viewer" };

/** Roles a team or person binding can give. Owner comes only from organization membership. */
export const BINDABLE_ROLES = ["admin", "operator", "approver", "viewer"] as const satisfies readonly Role[];
export type BindableRole = (typeof BINDABLE_ROLES)[number];

/** Roles that can be scoped (Owner and Admin are organization-wide). */
export const SCOPABLE_ROLES: readonly Role[] = ["operator", "approver", "viewer"];

export const ACTIONS = ["read", "plan", "approve", "deliver", "import", "author", "security", "clusters", "settings", "people"] as const;
export type Action = (typeof ACTIONS)[number];

/** What each action lets you do, as a verb phrase ("can't approve rollouts"). */
export const ACTION_LABEL: Record<Action, string> = {
  read: "see it",
  plan: "plan rollouts, adoptions and removals",
  approve: "approve rollouts",
  deliver: "start, advance, abort or roll back rollouts",
  import: "import chart archives",
  author: "author and publish charts",
  security: "make security decisions",
  clusters: "register clusters or change drivers and opt-ins",
  settings: "change GitOps repos, registries, secrets and policies",
  people: "manage members, teams, roles, SSO and tokens",
};

/** Checked per cluster (a binding's scope applies). */
export const CLUSTER_ACTIONS: readonly Action[] = ["read", "plan", "approve", "deliver", "security"];
/** Organization-wide objects: need a whole-organization grant. */
export const ORG_ACTIONS: readonly Action[] = ["import", "author", "clusters", "settings", "people"];
export const isClusterAction = (a: Action) => CLUSTER_ACTIONS.includes(a);

/**
 * `true`: the role has it. `"own-scope"`: only for decisions on one cluster's releases, never organization-wide
 * ones (chart-wide acceptances, CVE not-affected decisions), unless the exceptions policy lets members.
 */
export type Capability = true | "own-scope";

/** The capability matrix (Settings › Roles). */
export const ROLE_CAPABILITIES: Record<Role, Partial<Record<Action, Capability>>> = {
  owner: { read: true, plan: true, approve: true, deliver: true, import: true, author: true, security: true, clusters: true, settings: true, people: true },
  admin: { read: true, plan: true, approve: true, deliver: true, import: true, author: true, security: true, clusters: true, settings: true },
  operator: { read: true, plan: true, deliver: true, import: true, author: true, security: "own-scope" },
  approver: { read: true, approve: true, security: true },
  viewer: { read: true },
};

/** The rows of the matrix as Settings › Roles shows them (import is part of "author"). */
export const MATRIX_ROWS: { label: string; action: Action }[] = [
  { label: "See everything in its scope", action: "read" },
  { label: "Plan rollouts, adopt, remove", action: "plan" },
  { label: "Approve rollouts", action: "approve" },
  { label: "Start, advance, abort, roll back", action: "deliver" },
  { label: "Author and publish charts", action: "author" },
  { label: "Security decisions (accept, not affected)", action: "security" },
  { label: "Register clusters, change drivers, opt-ins", action: "clusters" },
  { label: "GitOps repos, registries, secrets, policies", action: "settings" },
  { label: "Members, teams, roles, SSO, tokens", action: "people" },
];

/**
 * Better Auth's member.role (comma-separated when several) → Charthouse roles.
 * "member", today's default, reads as Operator; no member row changes on upgrade.
 */
export function rolesFromMember(role: string | null | undefined): Role[] {
  const out = new Set<Role>();
  for (const r of (role ?? "").split(",").map((s) => s.trim().toLowerCase())) {
    if (r === "member" || r === "operator") out.add("operator");
    else if ((ROLES as readonly string[]).includes(r)) out.add(r as Role);
  }
  return [...out];
}

/** The member.role to store for a role (Operator stays "member", Better Auth's own default). */
export function memberRoleFor(role: Role): string {
  return role === "operator" ? "member" : role;
}

// ---------------------------------------------------------------------------
// Scopes

/** Where a grant applies. Every condition must hold; none means the whole organization. */
export type Scope = { environment?: string | null; labels?: Record<string, string> | null; clusterId?: string | null };

export type ClusterFacts = { id: string; name: string; environment: string | null; labels: Record<string, string> };

const LABEL_KEY = /^([a-z0-9]([-a-z0-9.]*[a-z0-9])?\/)?[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const LABEL_VALUE = /^([A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/;

/** Drop empty conditions, so `{}` is the one spelling of "the whole organization". */
export function normalizeScope(scope: Scope | null | undefined): Scope {
  const out: Scope = {};
  const env = scope?.environment?.trim();
  if (env) out.environment = env;
  const labels = Object.entries(scope?.labels ?? {}).filter(([k]) => k.trim());
  if (labels.length) out.labels = Object.fromEntries(labels.map(([k, v]) => [k.trim(), String(v).trim()]).sort(([a], [b]) => a!.localeCompare(b!)));
  if (scope?.clusterId) out.clusterId = scope.clusterId;
  return out;
}

export const isWholeOrg = (scope: Scope | null | undefined) => {
  const s = normalizeScope(scope);
  return !s.environment && !s.labels && !s.clusterId;
};

/** Does a cluster fall inside the scope? */
export function scopeMatches(scope: Scope | null | undefined, cluster: ClusterFacts): boolean {
  const s = normalizeScope(scope);
  if (s.clusterId && s.clusterId !== cluster.id) return false;
  if (s.environment && s.environment !== cluster.environment) return false;
  for (const [k, v] of Object.entries(s.labels ?? {})) if (cluster.labels[k] !== v) return false;
  return true;
}

/** Is every cluster `inner` can match also matched by `outer`? (outer's conditions are a subset of inner's.) */
export function scopeCovers(outer: Scope | null | undefined, inner: Scope | null | undefined): boolean {
  const o = normalizeScope(outer);
  const i = normalizeScope(inner);
  if (o.clusterId && o.clusterId !== i.clusterId) return false;
  if (o.environment && o.environment !== i.environment) return false;
  for (const [k, v] of Object.entries(o.labels ?? {})) if (i.labels?.[k] !== v) return false;
  return true;
}

const labelText = (labels: Record<string, string>) =>
  Object.entries(labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

/** "the whole organization", "prod clusters", "prod clusters labelled team=payments", "cluster prod-a". */
export function describeScope(scope: Scope | null | undefined, clusterName?: (id: string) => string | undefined): string {
  const s = normalizeScope(scope);
  if (s.clusterId) {
    const name = clusterName?.(s.clusterId) ?? "one cluster";
    const extra = [s.environment ? `environment ${s.environment}` : "", s.labels ? `labelled ${labelText(s.labels)}` : ""].filter(Boolean).join(", ");
    return `cluster ${name}${extra ? ` (${extra})` : ""}`;
  }
  if (!s.environment && !s.labels) return "the whole organization";
  return `${s.environment ? `${s.environment} clusters` : "clusters"}${s.labels ? ` labelled ${labelText(s.labels)}` : ""}`;
}

/** A problem with a scope, or null. */
export function scopeProblem(scope: Scope | null | undefined): string | null {
  const s = normalizeScope(scope);
  if (s.environment && !/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/i.test(s.environment)) return `"${s.environment}" isn't an environment name`;
  for (const [k, v] of Object.entries(s.labels ?? {})) {
    if (!LABEL_KEY.test(k)) return `"${k}" isn't a valid label key`;
    if (!LABEL_VALUE.test(v)) return `"${v}" isn't a valid label value (for ${k})`;
  }
  if (Object.keys(s.labels ?? {}).length > 10) return "At most 10 labels in a scope";
  return null;
}

// ---------------------------------------------------------------------------
// Grants

export type GrantSource =
  /** The person's organization role (Better Auth member.role). */
  | { kind: "member"; memberRole: string }
  /** A binding on a team the person is in (sso: the membership came from an identity-provider group). */
  | { kind: "team"; teamId: string; team: string; sso?: boolean; bindingId: string }
  /** A binding given to the person directly. */
  | { kind: "person"; bindingId: string };

export type Grant = {
  role: Role;
  scope: Scope;
  /** Approver narrowed to security decisions (accept, not affected): no rollout approvals. */
  securityOnly?: boolean;
  source: GrantSource;
};

/** A problem with a binding (team or person), or null. */
export function bindingProblem(b: { role: string; scope: Scope | null | undefined; securityOnly?: boolean }): string | null {
  if (b.role === "owner") return "Owner comes only from organization membership (Settings › People and roles)";
  if (!(BINDABLE_ROLES as readonly string[]).includes(b.role)) return `Unknown role "${b.role}"`;
  if (!SCOPABLE_ROLES.includes(b.role as Role) && !isWholeOrg(b.scope)) return `${ROLE_LABEL[b.role as Role]} is organization-wide: it can't be scoped`;
  if (b.securityOnly && b.role !== "approver") return "Only Approver can be narrowed to security decisions";
  return scopeProblem(b.scope);
}

export function describeSource(source: GrantSource): string {
  switch (source.kind) {
    case "member":
      return `organization role ${source.memberRole}`;
    case "team":
      return `team ${source.team}${source.sso ? " (SSO group)" : ""}`;
    case "person":
      return "a direct grant";
  }
}

/** "Approver (security decisions only)". */
export const grantRoleText = (g: Pick<Grant, "role" | "securityOnly">) => `${ROLE_LABEL[g.role]}${g.securityOnly ? " (security decisions only)" : ""}`;

/** "team payments-leads grants Approver on prod clusters labelled team=payments". */
export function describeGrant(g: Grant, clusterName?: (id: string) => string | undefined): string {
  return `${describeSource(g.source)} grants ${grantRoleText(g)} on ${describeScope(g.scope, clusterName)}`;
}

export type CheckOptions = {
  /** The exceptions policy lets members (Operators) make chart-wide security decisions. */
  operatorOrgSecurity?: boolean;
  /** Organization-wide security decisions that are second approvals: never Operators, whatever the policy. */
  securityApproval?: boolean;
};

/** What a single grant gives for an action: nothing, everywhere it applies, or only per cluster ("own-scope"). */
function capability(g: Grant, action: Action): Capability | null {
  if (g.securityOnly && action !== "read" && action !== "security") return null;
  return ROLE_CAPABILITIES[g.role][action] ?? null;
}

/** Does the grant allow the action on this cluster? */
export function grantAllowsOnCluster(g: Grant, action: Action, cluster: ClusterFacts): boolean {
  return isClusterAction(action) && !!capability(g, action) && scopeMatches(g.scope, cluster);
}

/** Does the grant allow the action organization-wide? */
export function grantAllowsOrgWide(g: Grant, action: Action, opts: CheckOptions = {}): boolean {
  const cap = capability(g, action);
  if (!cap || !isWholeOrg(g.scope)) return false;
  if (cap === "own-scope") return !!opts.operatorOrgSecurity && !opts.securityApproval;
  return true;
}

/** Roles that give the action (strongest last), for "needs Approver (or Admin, Owner)". */
export function rolesWith(action: Action): Role[] {
  return [...ROLES].reverse().filter((r) => !!ROLE_CAPABILITIES[r][action]);
}

// ---------------------------------------------------------------------------
// API tokens

export const TOKEN_LEVELS = ["read", "plan", "deliver", "publish", "legacy"] as const;
export type TokenLevel = (typeof TOKEN_LEVELS)[number];
/** Levels a new token can be created with ("legacy" is only what existing tokens became). */
export const NEW_TOKEN_LEVELS = ["read", "plan", "deliver", "publish"] as const satisfies readonly TokenLevel[];

export const TOKEN_LEVEL_LABEL: Record<TokenLevel, string> = { read: "Read", plan: "Plan", deliver: "Plan and deliver", publish: "Publish charts", legacy: "Full (legacy)" };
export const TOKEN_LEVEL_HELP: Record<TokenLevel, string> = {
  read: "See everything in scope",
  plan: "Read, plus plan rollouts and import charts",
  deliver: "Plus start and advance approved rollouts",
  publish: "Push new chart versions (e.g. from a release workflow)",
  legacy: "A token made before access levels: what its creator can do, except what no token may do",
};

/** Never through a token, whatever its level: approvals, people/roles/tokens, cluster registration, drivers and opt-ins. */
export const TOKEN_NEVER: readonly Action[] = ["approve", "people", "clusters"];

export const TOKEN_ACTIONS: Record<TokenLevel, readonly Action[]> = {
  read: ["read"],
  plan: ["read", "plan", "import"],
  deliver: ["read", "plan", "import", "deliver"],
  publish: ["read", "import", "author"],
  legacy: ACTIONS.filter((a) => !TOKEN_NEVER.includes(a)),
};

export type TokenFacts = { name: string; level: TokenLevel; scope: Scope };

/**
 * Can a person create a token with this level and scope? It must not exceed them: for every action the level
 * gives, one of their grants has to cover the whole token scope (organization actions, which only a
 * whole-organization token gets: a whole-organization grant). Null when it can; otherwise why not.
 */
export function tokenCreationProblem(creator: Grant[], token: { level: TokenLevel; scope: Scope | null | undefined }, opts: CheckOptions = {}): string | null {
  if (token.level === "legacy") return "New tokens pick an access level; Full (legacy) is only what tokens made before levels became";
  const scope = normalizeScope(token.scope);
  const problem = scopeProblem(scope);
  if (problem) return problem;
  const actions = TOKEN_ACTIONS[token.level];
  const whole = isWholeOrg(scope);
  if (!whole && actions.every((a) => a === "read" || !isClusterAction(a)) && actions.some((a) => a !== "read")) {
    return `${TOKEN_LEVEL_LABEL[token.level]} acts on organization-wide objects: give the token the whole organization as its scope`;
  }
  for (const action of actions) {
    // A scoped token simply can't do organization-wide actions (checked again at use).
    if (!whole && !isClusterAction(action)) continue;
    if (isClusterAction(action)) {
      if (!creator.some((g) => capability(g, action) && scopeCovers(g.scope, scope))) {
        return `A token can't exceed your access: you can't ${ACTION_LABEL[action]} on all of ${describeScope(scope)}`;
      }
    } else {
      if (!creator.some((g) => grantAllowsOrgWide(g, action, opts))) return `A token can't exceed your access: you can't ${ACTION_LABEL[action]}`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Decisions

export type Subject = { kind: "user"; name: string; grants: Grant[] } | { kind: "token"; token: TokenFacts; creator: { name: string; grants: Grant[] } };

export type Decision = { allowed: boolean; reason: string };
export type ClusterDecision = Decision & { clusterId: string; cluster: string; environment: string | null };

export type CheckTarget = { kind: "org" } | { kind: "clusters"; clusters: ClusterFacts[] };

export type AccessResult = {
  allowed: boolean;
  /** One line: "Can approve rollouts on all 3 clusters", "Can't approve rollouts on 1 of 3 clusters". */
  summary: string;
  /** Per cluster (cluster actions with a cluster target). */
  clusters: ClusterDecision[];
  /** The organization-wide decision (organization actions, or cluster actions without a target). */
  org: Decision | null;
};

export type ExplainContext = CheckOptions & {
  /** Every grant in the organization that came from a team binding: names whom to ask ("Approver here comes from team payments-leads"). */
  orgGrants?: Grant[];
  clusterName?: (id: string) => string | undefined;
};

const needs = (action: Action) => {
  const roles = rolesWith(action).map((r) => ROLE_LABEL[r]);
  return roles.length > 1 ? `${roles[0]} (or ${roles.slice(1).join(", ")})` : (roles[0] ?? "a role");
};

/** Whom to ask: teams whose bindings would allow it here. */
function hint(action: Action, ctx: ExplainContext, allows: (g: Grant) => boolean, mine: Grant[]): string {
  const mineIds = new Set(mine.map((g) => (g.source.kind === "member" ? "member" : g.source.bindingId)));
  const teams = [
    ...new Set(
      (ctx.orgGrants ?? [])
        .filter((g) => g.source.kind === "team" && !mineIds.has(g.source.bindingId) && allows(g) && g.role !== "admin")
        .map((g) => (g.source.kind === "team" ? g.source.team : "")),
    ),
  ];
  return teams.length ? `${rolesWith(action).filter((r) => r !== "owner" && r !== "admin").map((r) => ROLE_LABEL[r]).join(" or ") || "It"} here comes from team ${teams.join(" or team ")}. ` : "";
}

const haveText = (name: string, grants: Grant[], where = "") =>
  grants.length
    ? `${name} has ${grants.map((g) => `${grantRoleText(g)} from ${describeSource(g.source)}`).join("; ")}${where ? ` ${where}` : ""}.`
    : where
      ? `None of ${name}'s grants covers ${where.replace(/^on /, "")}.`
      : `${name} has no grant that gives it.`;

/** A person's decision on one cluster. */
export function decideUserOnCluster(name: string, grants: Grant[], action: Action, cluster: ClusterFacts, ctx: ExplainContext = {}): Decision {
  if (!isClusterAction(action)) return decideUserOrg(name, grants, action, ctx);
  const via = grants.find((g) => grantAllowsOnCluster(g, action, cluster));
  if (via) return { allowed: true, reason: describeGrant(via, ctx.clusterName) };
  const here = grants.filter((g) => scopeMatches(g.scope, cluster));
  const ask = hint(action, ctx, (g) => grantAllowsOnCluster(g, action, cluster), grants);
  return { allowed: false, reason: `Needs ${needs(action)} on ${cluster.name}. ${ask}${haveText(name, here, `on ${cluster.name}`)}` };
}

/** A person's organization-wide decision. */
export function decideUserOrg(name: string, grants: Grant[], action: Action, ctx: ExplainContext = {}): Decision {
  const via = grants.find((g) => grantAllowsOrgWide(g, action, ctx));
  if (via) return { allowed: true, reason: describeGrant(via, ctx.clusterName) };
  const own = grants.find((g) => capability(g, action));
  let why: string;
  if (own && capability(own, action) === "own-scope") why = `${grantRoleText(own)} makes security decisions only for releases on its clusters; organization-wide ones need Approver (or Admin, Owner)${ctx.securityApproval ? "" : " unless the exceptions policy lets members"}.`;
  else if (own && !isWholeOrg(own.scope)) why = `${describeGrant(own, ctx.clusterName)}, but this needs a whole-organization grant.`;
  else why = haveText(name, grants);
  const ask = hint(action, ctx, (g) => grantAllowsOrgWide(g, action, ctx), grants);
  return { allowed: false, reason: `Needs ${needs(action)} for the whole organization. ${ask}${why}` };
}

function tokenGate(token: TokenFacts, action: Action, cluster: ClusterFacts | null): Decision | null {
  if (TOKEN_NEVER.includes(action)) return { allowed: false, reason: `API tokens never ${ACTION_LABEL[action]}: do it signed in` };
  if (!TOKEN_ACTIONS[token.level].includes(action)) return { allowed: false, reason: `Token ${token.name} has access ${TOKEN_LEVEL_LABEL[token.level]}, which doesn't include: ${ACTION_LABEL[action]}` };
  if (token.level !== "legacy") {
    if (cluster && !scopeMatches(token.scope, cluster)) return { allowed: false, reason: `Token ${token.name} is limited to ${describeScope(token.scope)}; ${cluster.name} is outside it` };
    if (!cluster && !isWholeOrg(token.scope)) return { allowed: false, reason: `Token ${token.name} is limited to ${describeScope(token.scope)}; this needs the whole organization` };
  }
  return null;
}

const viaToken = (token: TokenFacts, creator: string, d: Decision): Decision =>
  d.allowed
    ? { allowed: true, reason: `Token ${token.name} (${TOKEN_LEVEL_LABEL[token.level]}${token.level === "legacy" ? "" : `, ${describeScope(token.scope)}`}) acts for ${creator}: ${d.reason}` }
    : { allowed: false, reason: `A token can't exceed its creator, and ${creator} can't: ${d.reason}` };

/** One decision for any subject on a cluster (cluster actions) or organization-wide (`cluster` null). */
export function decide(subject: Subject, action: Action, cluster: ClusterFacts | null, ctx: ExplainContext = {}): Decision {
  if (subject.kind === "user") return cluster && isClusterAction(action) ? decideUserOnCluster(subject.name, subject.grants, action, cluster, ctx) : decideUserOrg(subject.name, subject.grants, action, ctx);
  const gate = tokenGate(subject.token, action, cluster && isClusterAction(action) ? cluster : null);
  if (gate) return gate;
  const creator = cluster && isClusterAction(action) ? decideUserOnCluster(subject.creator.name, subject.creator.grants, action, cluster, ctx) : decideUserOrg(subject.creator.name, subject.creator.grants, action, ctx);
  return viaToken(subject.token, subject.creator.name, creator);
}

/**
 * Check an action. Cluster actions with clusters: every cluster must allow it (a plan needs the role on every
 * target). Cluster actions without clusters: allowed when some grant gives it anywhere (e.g. which buttons to
 * show); organization actions: a whole-organization grant.
 */
export function check(subject: Subject, action: Action, target: CheckTarget, ctx: ExplainContext = {}): AccessResult {
  const label = ACTION_LABEL[action];
  if (target.kind === "clusters" && isClusterAction(action)) {
    const clusters = target.clusters.map((c) => ({ clusterId: c.id, cluster: c.name, environment: c.environment, ...decide(subject, action, c, ctx) }));
    const denied = clusters.filter((c) => !c.allowed).length;
    // No clusters (e.g. an environment with none yet): it takes a whole-organization grant.
    if (!clusters.length) {
      const org = decide(subject, action, null, ctx);
      return { allowed: org.allowed, summary: `${org.allowed ? "Can" : "Can't"} ${label}`, clusters, org };
    }
    return {
      allowed: denied === 0,
      summary: denied === 0 ? `Can ${label} on ${clusters.length === 1 ? clusters[0]!.cluster : `all ${clusters.length} clusters`}` : `Can't ${label} on ${denied} of ${clusters.length} ${clusters.length === 1 ? "cluster" : "clusters"}`,
      clusters,
      org: null,
    };
  }
  if (isClusterAction(action) && target.kind === "org") {
    // Anywhere: the whole organization or any scope.
    const org = decide(subject, action, null, ctx);
    if (org.allowed) return { allowed: true, summary: `Can ${label}`, clusters: [], org };
    const anywhere = anywhereDecision(subject, action, ctx);
    return { allowed: anywhere.allowed, summary: anywhere.allowed ? `Can ${label} within some scopes` : `Can't ${label}`, clusters: [], org: anywhere.allowed ? anywhere : org };
  }
  const org = decide(subject, action, null, ctx);
  return { allowed: org.allowed, summary: `${org.allowed ? "Can" : "Can't"} ${label}`, clusters: [], org };
}

/** Does any grant give a cluster action anywhere (some scope)? For showing or hiding an action before a target is known. */
export function anywhereDecision(subject: Subject, action: Action, ctx: ExplainContext = {}): Decision {
  const grants = subject.kind === "user" ? subject.grants : subject.creator.grants;
  const name = subject.kind === "user" ? subject.name : subject.creator.name;
  if (subject.kind === "token") {
    if (TOKEN_NEVER.includes(action)) return { allowed: false, reason: `API tokens never ${ACTION_LABEL[action]}: do it signed in` };
    if (!TOKEN_ACTIONS[subject.token.level].includes(action)) return { allowed: false, reason: `Token ${subject.token.name} has access ${TOKEN_LEVEL_LABEL[subject.token.level]}, which doesn't include: ${ACTION_LABEL[action]}` };
  }
  const via = grants.find((g) => capability(g, action));
  if (via) return { allowed: true, reason: describeGrant(via, ctx.clusterName) };
  return { allowed: false, reason: `Needs ${needs(action)}. ${haveText(name, grants)}` };
}

/** The rule line for self-approval (shown with the per-cluster decisions). */
export const selfApprovalRule = (ref: string, reason: string | null) => `Rule: nobody approves their own plan (they drafted ${ref})${reason ? `: ${reason}` : ""}`;
export const TOKEN_APPROVAL_RULE = "Rule: API tokens never approve";

// ---------------------------------------------------------------------------
// What a subject can see

/**
 * Does the subject read the whole organization (every cluster, present and future)? True for Owner, Admin and
 * any unscoped role; for a token, only when its scope is the whole organization (or it's a legacy token) AND
 * its creator reads the whole organization.
 */
export const seesWholeOrg = (subject: Subject): boolean => decide(subject, "read", null).allowed;

/**
 * The clusters a subject may see, from the organization's clusters: null when it reads the whole organization
 * (callers then skip filtering, so org-wide roles see exactly what they always did), otherwise the ids of the
 * clusters some grant (union of bindings; tokens intersected with their creator) lets it read.
 */
export function visibleClusterIds(subject: Subject, clusters: ClusterFacts[]): string[] | null {
  if (seesWholeOrg(subject)) return null;
  return clusters.filter((c) => decide(subject, "read", c).allowed).map((c) => c.id);
}
