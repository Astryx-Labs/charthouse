/**
 * Does Flux image automation still reach a HelmRelease after it moves? (adoption, packages/domain/src/adoption.ts)
 *
 * A Flux ImageUpdateAutomation rewrites `# {"$imagepolicy": …}` setter markers only in files under its
 * spec.update.path (unset: the repository root), in the GitRepository its sourceRef names. Adopting moves the
 * HelmRelease (markers included) under Charthouse's path; when that's outside every automation that updated it
 * before, its image tags silently stop advancing. These rules say whether that happens and how to fix it:
 * point the automation's update.path at (or widen it to cover) the new place, or hand the images to Charthouse.
 *
 * Pure: the caller passes what the agent reported and what's in the repo.
 */
import { isScalar, parseDocument } from "yaml";

import { splitDocs } from "./adoption";

/** One ImageUpdateAutomation as the agent reports it (contracts AgentImageAutomation). */
export type ImageUpdateAutomationFact = {
  namespace: string;
  name: string;
  /** spec.update.path; null: unset (the repository root). */
  path: string | null;
  /** spec.sourceRef and that GitRepository's URL; undefined from agents that don't report it. */
  source?: { kind: string; namespace: string; name: string; url: string | null } | null;
  checkoutBranch?: string | null;
  pushBranch?: string | null;
};

/** A repo-relative directory without `./`, leading or trailing slashes; "" is the repository root. */
export function repoDir(path: string | null | undefined): string {
  return (path ?? "")
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^\.$/, "");
}

/** How Flux writes a path: ./dir, or ./ for the root. */
export const fluxPath = (dir: string) => `./${repoDir(dir)}`;

const dirname = (file: string) => {
  const f = repoDir(file);
  return f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
};

/** Whether an automation with this update.path rewrites markers in `file` (a repo path). */
export function pathCovers(updatePath: string | null | undefined, file: string): boolean {
  const dir = repoDir(updatePath);
  const f = repoDir(file);
  return dir === "" || f === dir || f.startsWith(`${dir}/`);
}

/** The deepest directory holding both (path segments, not characters); "" when only the root does. */
export function commonParent(a: string, b: string): string {
  const x = repoDir(a).split("/").filter(Boolean);
  const y = repoDir(b).split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < Math.min(x.length, y.length) && x[i] === y[i]; i++) out.push(x[i]!);
  return out.join("/");
}

/** host/owner/repo, lower-cased, for comparing Git URLs across https, ssh and scp-like forms (with or without .git). */
export function gitRepoKey(url: string | null | undefined): string | null {
  if (!url) return null;
  let s = url.trim();
  const scp = /^[^@/:]+@([^:/]+):(.+)$/.exec(s);
  if (scp) s = `${scp[1]}/${scp[2]}`;
  else s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^[^@/]*@/, "");
  s = s
    .replace(/:\d+\//, "/")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  return s ? s.toLowerCase() : null;
}

export const automationRef = (a: { namespace: string; name: string }) => `${a.namespace}/${a.name}`;

export type ImageAutomationCoverage =
  /** The moved object carries no $imagepolicy markers: nothing to check. */
  | { status: "no-markers"; notes: string[] }
  /** The agent doesn't report ImageUpdateAutomations (older agent, or no read rights). */
  | { status: "unknown"; notes: string[] }
  /** Markers, but no automation of this repository covers the old place: nothing updates them now either. */
  | { status: "none"; notes: string[] }
  /** An automation that covers the old place also covers the new one. */
  | { status: "covered"; automations: string[]; notes: string[] }
  /** Every automation that covers the old place misses the new one: tags stop advancing after the move. */
  | { status: "outside"; automations: ImageUpdateAutomationFact[]; warning: string; notes: string[] };

/**
 * Whether the automations that update the HelmRelease's markers at `from` still reach it at `to`. Only
 * automations writing to the same Git repository count (`repoUrls`: the GitRepository the HelmRelease is applied
 * from, Charthouse's repo URL); one whose repository the agent doesn't report is assumed to be that repository.
 */
export function imageAutomationCoverage(input: {
  /** The $imagepolicy markers in the moved document. */
  markers: number;
  /** The ImagePolicies they name (ns/name), for the messages. */
  policies: readonly string[];
  /** The HelmRelease's file now, and after the move (repo paths). */
  from: string;
  to: string;
  /** What the agent reports; null when it doesn't (older agent, or no read rights on imageupdateautomations). */
  automations: readonly ImageUpdateAutomationFact[] | null;
  repoUrls: readonly (string | null | undefined)[];
  baseBranch: string;
  cluster: string;
}): ImageAutomationCoverage {
  const notes: string[] = [];
  if (input.markers === 0) return { status: "no-markers", notes };
  const what = `${input.markers} $imagepolicy ${input.markers === 1 ? "marker" : "markers"}${input.policies.length ? ` (${input.policies.join(", ")})` : ""}`;
  if (input.automations === null) {
    notes.push(
      `Couldn't check Flux image automation: the agent can't read ImageUpdateAutomations (an older agent, or without the imageupdateautomations read rule in deploy/agent/rbac.yaml). The HelmRelease carries ${what}; check that the ImageUpdateAutomation writing them also covers ${fluxPath(dirname(input.to))}, or its image tags stop advancing after the move.`,
    );
    return { status: "unknown", notes };
  }
  const keys = new Set(input.repoUrls.map(gitRepoKey).filter((k): k is string => !!k));
  const sameRepo = (a: ImageUpdateAutomationFact) => {
    if (a.source && a.source.kind !== "GitRepository") return false;
    const k = gitRepoKey(a.source?.url);
    return !k || !keys.size || keys.has(k);
  };
  const before = input.automations.filter((a) => sameRepo(a) && pathCovers(a.path, input.from));
  if (!before.length) {
    notes.push(
      input.automations.length
        ? `The HelmRelease carries ${what}, but none of ${input.cluster}'s Flux ImageUpdateAutomations covers ${input.from} in this repository: nothing advances those tags today, and the move doesn't change that.`
        : `The HelmRelease carries ${what}, but ${input.cluster}'s agent reports no Flux ImageUpdateAutomation: nothing advances those tags today, and the move doesn't change that.`,
    );
    return { status: "none", notes };
  }
  const branchNotes = (list: readonly ImageUpdateAutomationFact[]) =>
    list.flatMap((a) => {
      const out: string[] = [];
      if (a.checkoutBranch && a.checkoutBranch !== input.baseBranch) out.push(`Flux image automation ${automationRef(a)} checks out ${a.checkoutBranch}, not ${input.baseBranch}: it only sees the moved HelmRelease once ${a.checkoutBranch} has the move.`);
      const push = a.pushBranch ?? a.checkoutBranch ?? null;
      if (push && push !== input.baseBranch) out.push(`Flux image automation ${automationRef(a)} pushes its tag updates to ${push}, not ${input.baseBranch}: they reach the cluster only when ${push} is merged into ${input.baseBranch}.`);
      return out;
    });
  const after = before.filter((a) => pathCovers(a.path, input.to));
  if (after.length) return { status: "covered", automations: after.map(automationRef), notes: branchNotes(after) };
  const first = before[0]!;
  const others = before.length > 1 ? ` (and ${before.slice(1).map(automationRef).join(", ")})` : "";
  return {
    status: "outside",
    automations: before,
    warning: `Flux image automation ${automationRef(first)}${others} updates ${fluxPath(first.path ?? "")}; the moved HelmRelease would be outside it (${input.to}), so its ${what} would stop advancing after the move.`,
    notes: branchNotes(before),
  };
}

/**
 * The update.path to propose so an automation covers the moved HelmRelease: its new folder when nothing else
 * under the current path carries markers once it moves (a per-app automation), else the nearest folder holding
 * both, else the repository root, with what that widens.
 */
export function proposedUpdatePath(input: { current: string | null; to: string; otherMarkers: boolean }): { path: string; how: "repoint" | "widen" | "root"; note: string } {
  const current = fluxPath(input.current ?? "");
  const target = dirname(input.to);
  if (!input.otherMarkers) {
    return { path: fluxPath(target), how: "repoint", note: `Nothing else under ${current} carries $imagepolicy markers once the HelmRelease moves, so the automation follows it to its new folder.` };
  }
  const common = commonParent(input.current ?? "", target);
  if (common) {
    return { path: fluxPath(common), how: "widen", note: `Other files under ${current} still carry markers, so this widens it to the nearest folder holding both: it then also rewrites markers in every other file under ${fluxPath(common)}.` };
  }
  return {
    path: "./",
    how: "root",
    note: `Other files under ${current} still carry markers and no folder holds both, so this switches it to the repository root: it then rewrites every $imagepolicy marker in the repository, including ones nothing updated before. Check none of them should stay where it is.`,
  };
}

/** The file with document `index`'s spec.update.path set to `path` (only that value's text changes); null when the document has none. */
export function setUpdatePath(content: string, index: number, path: string): string | null {
  const text = splitDocs(content)[index];
  if (text === undefined) return null;
  const doc = parseDocument(text);
  const node = doc.getIn(["spec", "update", "path"], true);
  if (!isScalar(node) || !node.range) return null;
  // Where document `index` starts in the file (splitDocs splits on whole `---` lines), so nothing else is re-joined.
  let offset = 0;
  let n = 0;
  for (const line of content.split("\n")) {
    if (n === index) break;
    if (/^---(\s.*)?$/.test(line)) n++;
    offset += line.length + 1;
  }
  const [start, end] = node.range;
  return `${content.slice(0, offset + start)}${path}${content.slice(offset + end)}`;
}

/** Lines carrying a `$imagepolicy` setter marker. */
export const countImageMarkers = (text: string | null | undefined) => (text ? text.split("\n").filter((l) => /\{\s*"\$imagepolicy"\s*:/.test(l)).length : 0);
