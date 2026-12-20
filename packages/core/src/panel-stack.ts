/**
 * The slide-in detail panel stack, kept in the URL so links and reloads reopen
 * it and browser Back pops it: one `panel` query parameter per open panel,
 * bottom first, each `<kind>:<id>` (e.g. `?panel=cve:CVE-2026-1&panel=release:<cluster>/flux:ns/name`).
 * Pure: the web app's PanelStack does the history calls.
 */

export type PanelEntry = { kind: string; id: string };

/** Query parameter holding the stack, one value per panel. */
export const PANEL_PARAM = "panel";
/** Deeper stacks are cut from the bottom: nobody reads five panels down. */
export const MAX_PANEL_DEPTH = 5;

const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_ID = 600;

export function encodePanelEntry(e: PanelEntry): string {
  return `${e.kind}:${e.id}`;
}

/** `kind:id` → entry; null when malformed (unknown shapes are dropped, never trusted). */
export function decodePanelEntry(v: string): PanelEntry | null {
  const i = v.indexOf(":");
  if (i <= 0) return null;
  const kind = v.slice(0, i);
  const id = v.slice(i + 1);
  if (!KIND.test(kind) || !id || id.length > MAX_ID) return null;
  return { kind, id };
}

type ParamsLike = { getAll(name: string): string[] };

/** The stack from a URL's query, bottom first. `kinds` limits it to the panels this page can show. */
export function parsePanelStack(params: ParamsLike | string, kinds?: readonly string[]): PanelEntry[] {
  const p = typeof params === "string" ? new URLSearchParams(params) : params;
  const out = p
    .getAll(PANEL_PARAM)
    .map(decodePanelEntry)
    .filter((e): e is PanelEntry => !!e && (!kinds || kinds.includes(e.kind)));
  return out.slice(-MAX_PANEL_DEPTH);
}

export const samePanel = (a: PanelEntry, b: PanelEntry) => a.kind === b.kind && a.id === b.id;

/** Opening a panel from inside a panel pushes it; the same panel twice in a row is a no-op. */
export function pushPanel(stack: PanelEntry[], e: PanelEntry): PanelEntry[] {
  const top = stack[stack.length - 1];
  if (top && samePanel(top, e)) return stack;
  return [...stack, e].slice(-MAX_PANEL_DEPTH);
}

export function popPanel(stack: PanelEntry[]): PanelEntry[] {
  return stack.slice(0, -1);
}

/**
 * The query string (with `?`, or "" when empty) for `stack`, keeping every
 * other parameter of `search` as it was.
 */
export function withPanelStack(search: string, stack: PanelEntry[]): string {
  const p = new URLSearchParams(search);
  p.delete(PANEL_PARAM);
  for (const e of stack.slice(-MAX_PANEL_DEPTH)) p.append(PANEL_PARAM, encodePanelEntry(e));
  const s = p.toString();
  return s ? `?${s}` : "";
}

// ---------------------------------------------------------------------------
// Entry ids for the panels Charthouse has

export type ReleaseManager = "helm" | "flux" | "argocd";
export type ReleaseRef = { clusterId: string; managedBy: ReleaseManager; namespace: string; name: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A release panel's id: `<clusterId>/<managedBy>:<namespace>/<name>`. */
export function releasePanel(r: ReleaseRef): PanelEntry {
  return { kind: "release", id: `${r.clusterId}/${r.managedBy}:${r.namespace}/${r.name}` };
}

export function parseReleasePanelId(id: string): ReleaseRef | null {
  const m = id.match(/^([^/]+)\/(helm|flux|argocd):([^/]{1,253})\/([^/]{1,253})$/);
  if (!m || !UUID.test(m[1]!)) return null;
  return { clusterId: m[1]!, managedBy: m[2] as ReleaseManager, namespace: m[3]!, name: m[4]! };
}

/** Same shape the security contract accepts (CVE, GHSA and distro advisory ids). */
const VULN_ID = /^[A-Za-z0-9][A-Za-z0-9:._-]{2,79}$/;

/** A vulnerability finding's panel: `cve:<id>`. */
export function findingPanel(cve: string): PanelEntry {
  return { kind: "cve", id: cve };
}

export function parseFindingPanelId(id: string): string | null {
  return VULN_ID.test(id) ? id : null;
}

/** A cluster's panel (topology map): `cluster:<clusterId>`. */
export function clusterPanel(clusterId: string): PanelEntry {
  return { kind: "cluster", id: clusterId };
}

export function parseClusterPanelId(id: string): string | null {
  return UUID.test(id) ? id : null;
}

export type PromoteRef = { chartId: string; chartVersionId: string; environment: string };

const ENV = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** The promote panel (promotions board): `promote:<chartId>/<chartVersionId>/<environment>`. */
export function promotePanel(r: PromoteRef): PanelEntry {
  return { kind: "promote", id: `${r.chartId}/${r.chartVersionId}/${r.environment}` };
}

export function parsePromotePanelId(id: string): PromoteRef | null {
  const [chartId, chartVersionId, environment, ...rest] = id.split("/");
  if (rest.length || !chartId || !chartVersionId || !environment || !UUID.test(chartId) || !UUID.test(chartVersionId) || !ENV.test(environment)) return null;
  return { chartId, chartVersionId, environment };
}

/** A running image's panel (Images page): `image:<digest, or the reference when no digest is known>`. */
export function imagePanel(key: string): PanelEntry {
  return { kind: "image", id: key };
}

/** A misconfiguration rule's panel (Misconfigurations page): `misconfig:<rule id>`. */
export function misconfigPanel(rule: string): PanelEntry {
  return { kind: "misconfig", id: rule };
}

/** An accepted finding's panel (exceptions): `exception:<id>`. */
export function exceptionPanel(id: string): PanelEntry {
  return { kind: "exception", id };
}

export function parseExceptionPanelId(id: string): string | null {
  return UUID.test(id) ? id : null;
}

/** A catalog chart's panel (Charts list, Overview): `chart:<chartId>`. */
export function chartPanel(chartId: string): PanelEntry {
  return { kind: "chart", id: chartId };
}

export function parseChartPanelId(id: string): string | null {
  return UUID.test(id) ? id : null;
}

/** A CRD's metadata.name: `<plural>.<group>`, a lowercase DNS subdomain. */
const CRD_NAME = /^(?=.{3,253}$)[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$/;

/** A CRD's panel (CRDs list): `crd:<plural>.<group>`. */
export function crdPanel(name: string): PanelEntry {
  return { kind: "crd", id: name };
}

export function parseCrdPanelId(id: string): string | null {
  return CRD_NAME.test(id) ? id : null;
}

/** Rollout refs as the API hands them out (`R-0042`), at most 16 characters. */
const ROLLOUT_REF = /^[A-Za-z0-9][A-Za-z0-9-]{0,15}$/;

/** A rollout's panel (Rollouts list): `rollout:<ref>`. */
export function rolloutPanel(ref: string): PanelEntry {
  return { kind: "rollout", id: ref };
}

export function parseRolloutPanelId(id: string): string | null {
  return ROLLOUT_REF.test(id) ? id : null;
}

/** Issue keys: `<source>:<stable id>` (e.g. `drift:<clusterId>:<crd>`, `vuln:CVE-…`), no whitespace or markup, at most 512 characters. */
const ISSUE_KEY = /^[a-z][a-z-]{0,31}:[^\s<>"'`]{1,479}$/;

/** An issue's panel (Issues inbox): `issue:<key>`. */
export function issuePanel(key: string): PanelEntry {
  return { kind: "issue", id: key };
}

export function parseIssuePanelId(id: string): string | null {
  return ISSUE_KEY.test(id) ? id : null;
}

/** A drifted release's Review panel (Drift page): `drift:<clusterId>|<namespace>|<name>`. */
export function driftPanel(key: string): PanelEntry {
  return { kind: "drift", id: key };
}

/** Drift settings for a cluster or an environment's defaults: `drift-settings:cluster:<id>` / `drift-settings:environment:<name>`. */
export function driftSettingsPanel(scope: { kind: "cluster"; clusterId: string } | { kind: "environment"; environment: string }): PanelEntry {
  return { kind: "drift-settings", id: scope.kind === "cluster" ? `cluster:${scope.clusterId}` : `environment:${scope.environment}` };
}
