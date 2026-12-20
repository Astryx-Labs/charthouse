/**
 * Adopting a running release into Charthouse: the release keeps running
 * exactly as it is; only who delivers it changes. Pure: the domain layer
 * (packages/domain/src/adoption.ts) reads the repo and the agent's facts and
 * feeds them here.
 *
 * The one rule everything here serves: **helm-controller (or Argo CD) must
 * see the same object afterwards.** Same HelmRelease / Application name and
 * namespace, same chart name, same values, same Helm release name. Changing a
 * HelmRelease's chart name (or the Helm release name it manages) makes
 * helm-controller uninstall and reinstall the release: an outage. So the move
 * is verbatim (the object's text is copied, not re-rendered), and anything
 * that would change on Charthouse's next upgrade in a way that reinstalls is
 * refused up front.
 *
 * Per driver:
 * - flux: one PR that adds Charthouse's layout for the release
 *   (`clusters/<cluster>/<chart>/helmrelease.yaml` holding the HelmRelease as
 *   it is, the overlay kustomization, `<chart>.flux.yaml` with a Flux
 *   Kustomization named after the release, the index entry) and removes the
 *   HelmRelease from its old file IN THE SAME PR. When the Kustomization that
 *   applies it today prunes, a first PR adds kustomize.toolkit.fluxcd.io/prune:
 *   disabled to the HelmRelease where it is, so that Kustomization can never
 *   delete it (deleting a HelmRelease uninstalls the release) whichever of the
 *   two Kustomizations reconciles first; the move waits for the agent to
 *   report the guard live. A HelmRelease with spec.chartRef keeps that form:
 *   the OCIRepository it points at moves with it (guarded too), and the
 *   release's form and Flux settings are stored once adopted, so every later
 *   upgrade renders the same form (core/flux-release).
 * - argocd: one PR that moves the Application, verbatim, to
 *   `clusters/<cluster>/<chart>.application.yaml` (synced by Charthouse's
 *   app-of-apps) and removes it from its old file. Refused while the
 *   Application carries the resources finalizer (then deleting it, even
 *   briefly, deletes the workloads).
 * - helm, managed: ownership is recorded; nothing changes on the cluster.
 */
import { isMap, parse, parseDocument } from "yaml";

import { FLUX_INDEX_FILE } from "./flux-index";
import { applicationSetRefusal, argoHelmRelease } from "./argocd";
import { carriedSpec, chartRefTarget, readOciRepository } from "./flux-release";
import { requiredApprovals, type Severity } from "./rollout";

type Driver = "flux" | "argocd" | "helm" | "managed";
export type ManagedBy = "helm" | "flux" | "argocd";

/** Contracts ReleaseOrigin, as the agent reports it. */
export type ReleaseOrigin = {
  chartUrl: string | null;
  owner: { kind: "Kustomization" | "Application"; name: string; namespace: string; path: string | null; prune: boolean | null; sourceUrl: string | null } | null;
  pruneDisabled?: boolean;
  deletesResources?: boolean;
  helmRelease?: { name: string; namespace: string };
  /** Argo CD: argocd-image-updater.argoproj.io/* annotations. */
  imageUpdater?: Record<string, string>;
};

/** An adoption changes no workload, but it changes who delivers a production release: at least "warning". */
export const ADOPT_SEVERITY: Severity = "warning";

/** Never fewer than one approver besides the drafter (the solo-owner rule still applies through approve()). */
export function adoptionApprovals(policyApprovals?: number): number {
  return Math.max(1, policyApprovals ?? requiredApprovals(ADOPT_SEVERITY));
}

export const PRUNE_ANNOTATION = "kustomize.toolkit.fluxcd.io/prune";
export const ARGO_FINALIZER = "resources-finalizer.argocd.argoproj.io";
/** The Flux Kustomization Charthouse writes for a release (renderDelivery's fluxKs) lives here, named after the release. */
export const FLUX_KS_NAMESPACE = "flux-system";
/** The file the adopted HelmRelease lands in, inside the cluster's overlay directory. */
export const ADOPTED_HELMRELEASE = "helmrelease.yaml";
/** The OCIRepository a chartRef HelmRelease points at, next to it in the overlay (the name renderDelivery uses too). */
export const ADOPTED_OCIREPOSITORY = "ocirepository.yaml";

/** How the driver adopts: through a PR (GitOps) or by recording ownership (direct drivers). */
export function adoptionMethod(driver: Driver): "pull-request" | "record" {
  return driver === "flux" || driver === "argocd" ? "pull-request" : "record";
}

/** Which agent-reported controller a cluster's driver adopts (helm and managed both adopt plain Helm releases). */
export function expectedManagedBy(driver: Driver): ManagedBy {
  return driver === "flux" ? "flux" : driver === "argocd" ? "argocd" : "helm";
}

// ---------------------------------------------------------------------------
// URLs

/** A URL without user:password@ (and without query or fragment). Anything that isn't a URL: null. */
export function stripUrlCredentials(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const m = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^?#]*)/i.exec(raw.trim());
  return m ? `${m[1]!.toLowerCase()}://${m[2]}`.replace(/\/+$/, "") : null;
}

/**
 * host/path of a Git URL, lowercase, without scheme, credentials, port, scp-style `:`, query, fragment,
 * trailing slashes or `.git`: comparable across https and ssh. Forges treat owner and repo names
 * case-insensitively, so this does too.
 */
export function gitRepoKey(url: string | null | undefined): string | null {
  if (!url) return null;
  let s = url.trim().toLowerCase().replace(/[?#].*$/, "");
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(s);
  if (scp) s = `${scp[1]}/${scp[2]}`;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^[^@/]*@/, "");
  s = s
    .replace(/^([^/:]+):\d+(\/|$)/, "$1$2")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "")
    .replace(/(.)\/{2,}/g, "$1/");
  return s || null;
}

/** A Git URL's host and repository path (owner/…/name), normalised as gitRepoKey does; null without both. */
export function gitRepoParts(url: string | null | undefined): { host: string; path: string } | null {
  const key = gitRepoKey(url);
  const i = key ? key.indexOf("/") : -1;
  if (!key || i <= 0 || i === key.length - 1) return null;
  return { host: key.slice(0, i), path: key.slice(i + 1) };
}

/** Do two Git URLs name the same repository? Unknown either side: null (can't tell). */
export function sameGitRepo(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const x = gitRepoKey(a);
  const y = gitRepoKey(b);
  return x && y ? x === y : null;
}

// ---------------------------------------------------------------------------
// Multi-document YAML, kept verbatim

/** A YAML file's documents as written: `---` separator lines split them; each chunk's text is untouched. */
export function splitDocs(content: string): string[] {
  const lines = content.split("\n");
  const out: string[][] = [[]];
  for (const line of lines) {
    if (/^---(\s.*)?$/.test(line)) out.push([]);
    else out[out.length - 1]!.push(line);
  }
  return out.map((l) => l.join("\n"));
}

const isBlank = (chunk: string) => chunk.split("\n").every((l) => !l.trim() || /^\s*#/.test(l));
const tidy = (s: string) => `${s.replace(/^\n+/, "").replace(/\s+$/, "")}\n`;

export type FoundDoc = { path: string; index: number; text: string; obj: Record<string, unknown> };

/** The documents of `kind` named `name` across files (namespace matched when the document sets one). */
export function findDocs(files: Map<string, string | null>, match: { kind: string; name: string; namespace: string }): FoundDoc[] {
  const out: FoundDoc[] = [];
  for (const [path, content] of files) {
    if (!content || !/\.ya?ml$/i.test(path)) continue;
    splitDocs(content).forEach((text, index) => {
      if (isBlank(text)) return;
      let obj: unknown;
      try {
        obj = parse(text);
      } catch {
        return;
      }
      if (!obj || typeof obj !== "object") return;
      const o = obj as { kind?: unknown; metadata?: { name?: unknown; namespace?: unknown } };
      if (o.kind !== match.kind || o.metadata?.name !== match.name) return;
      if (o.metadata?.namespace !== undefined && o.metadata.namespace !== match.namespace) return;
      out.push({ path, index, text, obj: obj as Record<string, unknown> });
    });
  }
  return out;
}

/** How many HelmReleases across files point their spec.chartRef at this OCIRepository. */
export function chartRefUsers(files: Map<string, string | null>, target: { name: string; namespace: string }): number {
  let n = 0;
  for (const [path, content] of files) {
    if (!content || !/\.ya?ml$/i.test(path)) continue;
    for (const text of splitDocs(content)) {
      if (isBlank(text) || !text.includes("chartRef")) continue;
      let obj: unknown;
      try {
        obj = parse(text);
      } catch {
        continue;
      }
      if ((obj as { kind?: unknown } | null)?.kind !== "HelmRelease") continue;
      const ref = chartRefTarget(obj as { metadata?: { namespace?: string }; spec?: { chartRef?: unknown } });
      if (ref && !("refusal" in ref) && ref.name === target.name && ref.namespace === target.namespace) n++;
    }
  }
  return n;
}

/** The file without document `index` (or several); null when nothing but blank or comment-only documents is left. */
export function withoutDoc(content: string, index: number | number[]): string | null {
  const drop = new Set(Array.isArray(index) ? index : [index]);
  const docs = splitDocs(content);
  const keep = docs.filter((_, i) => !drop.has(i));
  if (keep.every(isBlank)) return null;
  return joinDocs(keep.filter((d, i) => i === 0 || d.trim() !== ""));
}

/** splitDocs' inverse: chunks joined by separator lines, one trailing newline. */
function joinDocs(docs: string[]): string {
  const s = docs.map((d, i) => (i === docs.length - 1 ? d.replace(/\s+$/, "") : d.replace(/\n+$/, ""))).join("\n---\n");
  return `${s.replace(/^\n(?=---\n)/, "")}\n`;
}

/** Document `index` with metadata.annotations[key] set to value (or removed when value is null); other text kept. */
export function setAnnotation(text: string, key: string, value: string | null): string {
  const doc = parseDocument(text);
  const current = doc.getIn(["metadata", "annotations", key]);
  if (value === null) {
    if (current === undefined) return text;
    doc.deleteIn(["metadata", "annotations", key]);
    const rest = doc.getIn(["metadata", "annotations"]);
    if (isMap(rest) && rest.items.length === 0) doc.deleteIn(["metadata", "annotations"]);
  } else {
    if (current === value) return text;
    doc.setIn(["metadata", "annotations", key], value);
  }
  // lineWidth 0: never re-fold long lines, so only the annotation or the entry changes in the diff.
  return doc.toString({ lineWidth: 0 });
}

/** The file with document `index` replaced by `next`. */
export function replaceDoc(content: string, index: number, next: string): string {
  const docs = splitDocs(content);
  docs[index] = next;
  return joinDocs(docs);
}

/**
 * A directory's kustomization.yaml with `entry` dropped from resources (deleting a file it lists would break the
 * kustomize build, and with it everything that Kustomization applies). Null when it doesn't list the entry.
 */
export function dropResource(kustomization: string, entry: string): string | null {
  const doc = parseDocument(kustomization);
  const res = doc.get("resources");
  if (!res || typeof res !== "object" || !("items" in res)) return null;
  const items = (res as { items: { value?: unknown }[] }).items;
  const at = items.findIndex((i) => {
    const v = String((i as { value?: unknown }).value ?? i).replace(/^\.\//, "");
    return v === entry;
  });
  if (at < 0) return null;
  items.splice(at, 1);
  // lineWidth 0: never re-fold long lines, so only the annotation or the entry changes in the diff.
  return doc.toString({ lineWidth: 0 });
}

// ---------------------------------------------------------------------------
// Checks: refuse what would reinstall (or change) the release

export type AdoptionCheck = { refusals: string[]; notes: string[] };

/**
 * A HelmRelease as written in the repo, against what the agent reports and the catalog chart. Refusals are what
 * would make helm-controller reinstall (or render differently) now or on Charthouse's first upgrade.
 *
 * A chartRef release keeps that form (core/flux-release): `oci` is the OCIRepository its chartRef points at, as
 * found in the repo (null: not found where Charthouse looked), and `ociUsers` how many HelmReleases found there
 * point at it (it moves with this one, so it must be this one's alone).
 */
export function checkFluxHelmRelease(input: {
  doc: FoundDoc;
  release: { name: string; namespace: string; chart: string; version: string };
  catalogChart: string;
  origin: ReleaseOrigin | null;
  oci?: { doc: FoundDoc | null; docs: number; users: number; searched: string } | null;
}): AdoptionCheck {
  const { doc, release } = input;
  const hr = doc.obj as {
    metadata?: { name?: string; namespace?: string };
    spec?: {
      chart?: { spec?: { chart?: string; version?: string; sourceRef?: { kind?: string; name?: string } } };
      chartRef?: unknown;
      releaseName?: string;
      targetNamespace?: string;
      storageNamespace?: string;
      valuesFrom?: unknown[];
      postRenderers?: unknown[];
      kubeConfig?: unknown;
      values?: unknown;
    } & Record<string, unknown>;
  };
  const refusals: string[] = [];
  const notes: string[] = [];
  const spec = hr.spec ?? {};
  const where = `${doc.path}`;
  if (hr.metadata?.namespace === undefined) refusals.push(`The HelmRelease in ${where} sets no metadata.namespace (a kustomization sets it): Charthouse can't move it without changing what's applied. Add the namespace to the file, then plan again.`);
  const ref = chartRefTarget(hr);
  if (ref && "refusal" in ref) refusals.push(ref.refusal);
  else if (ref) {
    const oci = input.oci ?? null;
    if (!oci?.doc) {
      refusals.push(`${release.name} pulls its chart through spec.chartRef, but the OCIRepository ${ref.namespace}/${ref.name} isn't under ${oci?.searched ?? "the path Charthouse searched"}. Charthouse moves the OCIRepository with the HelmRelease (its upgrades move the OCIRepository's ref to each new version), so it must be there: move it next to the HelmRelease, or move the release by hand.`);
    } else if (oci.docs > 1) {
      refusals.push(`${oci.docs} OCIRepository documents named ${ref.namespace}/${ref.name} under ${oci.searched}: a base and an overlay? Charthouse only moves a single, complete definition.`);
    } else if (oci.users > 1) {
      refusals.push(`The OCIRepository ${ref.namespace}/${ref.name} is shared: ${oci.users} HelmReleases point their chartRef at it. Charthouse moves it with this release and moves its ref on each upgrade, which would upgrade the others too. Give this release its own OCIRepository, then plan again.`);
    } else {
      const read = readOciRepository(oci.doc.obj, release.version);
      if ("refusals" in read) refusals.push(...read.refusals);
      if (oci.doc.text.includes("${")) refusals.push(`${oci.doc.path} uses Flux variable substitution (\${…}) in the OCIRepository: Charthouse's Kustomization doesn't fill those in. Write the values out, then plan again.`);
    }
  }
  const chartName = spec.chart?.spec?.chart;
  if (!spec.chartRef && chartName !== input.catalogChart) {
    refusals.push(`The HelmRelease's chart is "${chartName ?? "(none)"}", the catalog chart is "${input.catalogChart}". A HelmRelease whose chart name changes is uninstalled and reinstalled by helm-controller (an outage), so Charthouse only adopts a release onto a catalog chart of exactly the same name.`);
  }
  if (spec.releaseName && spec.releaseName !== hr.metadata?.name) refusals.push(`spec.releaseName is "${spec.releaseName}". Charthouse names the Helm release after the HelmRelease (${hr.metadata?.name}), so its first upgrade would install a second release and remove this one.`);
  if (spec.targetNamespace && spec.targetNamespace !== hr.metadata?.namespace) refusals.push(`spec.targetNamespace is "${spec.targetNamespace}" (the Helm release is ${spec.targetNamespace}-${hr.metadata?.name}). Charthouse installs into the HelmRelease's own namespace, so its first upgrade would reinstall under another name.`);
  if (spec.storageNamespace && spec.storageNamespace !== hr.metadata?.namespace) refusals.push(`spec.storageNamespace is "${spec.storageNamespace}". Charthouse keeps Helm's history in the release namespace, so its first upgrade wouldn't find this release's history and would reinstall it.`);
  if (spec.valuesFrom?.length) refusals.push(`The HelmRelease takes values from ${spec.valuesFrom.length} ConfigMap/Secret reference${spec.valuesFrom.length === 1 ? "" : "s"} (valuesFrom). Charthouse can't see those values, so it can't keep them identical across its first upgrade. Inline them, or move them to the chart's Secrets tab, then plan again.`);
  if (spec.postRenderers?.length) refusals.push("The HelmRelease patches the rendered manifests (postRenderers). Charthouse's HelmReleases carry none, so its first upgrade would change the objects: fold the patches into values or the chart first.");
  if (spec.kubeConfig) refusals.push("The HelmRelease deploys to another cluster (spec.kubeConfig). Adopt it from that cluster's own registration instead.");
  if (doc.text.includes("${")) refusals.push(`${where} uses Flux variable substitution (\${…}): its Kustomization fills those in (postBuild), Charthouse's doesn't. Write the values out, then plan again.`);
  const fileVersion = spec.chart?.spec?.version;
  if (fileVersion && /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(fileVersion) && fileVersion.replace(/^v/, "") !== release.version.replace(/^v/, "")) {
    refusals.push(`${where} says ${input.catalogChart} ${fileVersion}, but the cluster runs ${release.version}: the file isn't what's applied (an overlay patches it, or the change isn't reconciled yet). Adopt once they agree.`);
  } else if (fileVersion && fileVersion !== release.version) {
    notes.push(`The HelmRelease asks for the version range "${fileVersion}" (it runs ${release.version}). It's kept as it is while adopted; Charthouse's first upgrade pins an exact version.`);
  }
  const live = input.origin?.helmRelease;
  const expected = { name: spec.releaseName ?? (spec.targetNamespace ? `${spec.targetNamespace}-${hr.metadata?.name}` : hr.metadata?.name), namespace: spec.storageNamespace ?? spec.targetNamespace ?? hr.metadata?.namespace };
  if (live && (live.name !== expected.name || live.namespace !== expected.namespace)) {
    refusals.push(`The agent reports the Helm release as ${live.namespace}/${live.name}, but this HelmRelease manages ${expected.namespace}/${expected.name}: they must match before Charthouse takes it over.`);
  }
  const carry = carriedSpec(hr);
  const carriedKeys = Object.keys(carry.carried);
  if (carriedKeys.length) notes.push(`Carried into Charthouse's HelmRelease on every upgrade, as they are: spec.${carriedKeys.join(", spec.")}.`);
  if (carry.crdPolicy.length) notes.push(`Not carried: ${carry.crdPolicy.join(", ")}. Charthouse applies the chart's CRDs itself, ahead of the release, with Helm's CRD handling off (Skip) from the first upgrade on.`);
  if (carry.dropped.length) notes.push(`Kept while adopted, but not carried by Charthouse's own HelmRelease, so its first upgrade drops them: spec.${carry.dropped.join(", spec.")}.${carry.dropped.includes("suspend") ? " (A suspended HelmRelease would never take an upgrade.)" : ""}`);
  if (ref && !("refusal" in ref)) {
    notes.push(`The chart comes through spec.chartRef from the OCIRepository ${ref.namespace}/${ref.name}, which moves with the HelmRelease. Charthouse keeps that form (switching to spec.chart could make helm-controller reinstall): each upgrade keeps the OCIRepository's name, URL and settings and moves its ref to the new version.`);
  }
  const src = spec.chart?.spec?.sourceRef;
  if (src?.name) notes.push(`The chart keeps coming from ${src.kind ?? "HelmRepository"} ${src.name} (left where it is) while adopted; Charthouse's first upgrade points it at its own HelmRepository for ${input.catalogChart}, at the catalog chart's URL.`);
  return { refusals, notes };
}

/**
 * An Argo CD Application as written in the repo. `release.name` is the Application's name; `liveRelease` the Helm
 * release the agent reports it renders (helm.releaseName or the Application name, in destination.namespace);
 * `applicationSet` the ApplicationSet that generated it, when the agent reports one.
 *
 * Charthouse keeps the Application's name, namespace, project, destination, sync policy and other spec fields on
 * every upgrade (core/argocd ArgoReleaseSettings), and plans on the Helm release, so neither changes.
 */
export function checkArgoApplication(input: { doc: FoundDoc; release: { name: string; chart: string }; catalogChart: string; origin: ReleaseOrigin | null; liveRelease?: { name: string; namespace: string } | null; applicationSet?: string | null }): AdoptionCheck {
  const app = input.doc.obj as {
    metadata?: { name?: string; namespace?: string; finalizers?: string[]; ownerReferences?: { kind?: string; name?: string }[] };
    spec?: { destination?: { namespace?: string; server?: string; name?: string }; source?: { chart?: string; helm?: { releaseName?: string; valueFiles?: string[] } }; sources?: { chart?: string; helm?: { releaseName?: string; valueFiles?: string[] } }[] };
  };
  const refusals: string[] = [];
  const notes: string[] = [];
  const appSet = input.applicationSet ?? app.metadata?.ownerReferences?.find((o) => o.kind === "ApplicationSet")?.name ?? null;
  if (appSet) refusals.push(applicationSetRefusal(appSet));
  const finalizer = (app.metadata?.finalizers ?? []).some((f) => f === ARGO_FINALIZER || f.startsWith(`${ARGO_FINALIZER}/`)) || input.origin?.deletesResources === true;
  if (finalizer) {
    refusals.push(`The Application carries ${ARGO_FINALIZER}: if Argo CD deletes it even for a moment while it moves between app-of-apps, Argo CD deletes every object it manages (the workloads, and the CRDs it syncs with all their custom resources). Remove the finalizer from the Application in the repo (and see it gone live), then plan again.`);
  }
  const src = [app.spec?.source, ...(app.spec?.sources ?? [])].find((s) => s?.chart);
  if (src?.chart !== input.catalogChart) refusals.push(`The Application's chart is "${src?.chart ?? "(none)"}", the catalog chart is "${input.catalogChart}": Charthouse only adopts onto a catalog chart of exactly the same name.`);
  if (!app.spec?.destination?.namespace) refusals.push(`The Application sets no spec.destination.namespace: Charthouse renders the release namespace explicitly, so its first upgrade could move namespaced objects. Set it to the namespace the release runs in, then plan again.`);
  const helm = argoHelmRelease(app);
  const live = input.liveRelease ?? input.origin?.helmRelease ?? null;
  if (live && (live.name !== helm.name || live.namespace !== helm.namespace)) {
    refusals.push(`The agent reports the Helm release as ${live.namespace}/${live.name}, but this Application renders ${helm.namespace}/${helm.name}: the file isn't what's applied (an overlay patches it, or the change isn't synced yet). Adopt once they agree.`);
  }
  if (!refusals.length) notes.push(`Kept on every upgrade: the Application's name and namespace (${app.metadata?.namespace ?? "argocd"}/${app.metadata?.name}), the Helm release (${helm.namespace}/${helm.name}), its project, destination, sync policy and other spec fields (ignoreDifferences and the like). Only its sources change, to Charthouse's chart and values layers.`);
  if (src?.helm?.valueFiles?.length) notes.push(`The Application reads value files (${src.helm.valueFiles.join(", ")}). They keep working while adopted; Charthouse's first upgrade replaces them with its values layers, so copy what they set into the chart's values layers first (the upgrade plan shows the difference).`);
  if ((app.spec?.sources?.length ?? 0) > 1) notes.push("A multi-source Application: moved as it is; Charthouse's first upgrade rewrites its sources to Charthouse's layout.");
  return { refusals, notes };
}

// ---------------------------------------------------------------------------
// The pull request

export type AdoptionFile = { path: string; before: string | null; after: string | null; note: string };

const slug = (s: string) => s.replace(/[^a-z0-9.-]+/gi, "-").toLowerCase();
const join = (...parts: string[]) => parts.filter(Boolean).join("/").replace(/\/+/g, "/");
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Where Charthouse keeps a cluster's release (the same paths renderDelivery and the removal use). */
export function adoptedPaths(input: { prefix: string; cluster: string; chart: string }) {
  const prefix = input.prefix.replace(/^\/+|\/+$/g, "");
  const dir = join(prefix, `clusters/${slug(input.cluster)}`);
  return {
    clusterDir: dir,
    overlayDir: `${dir}/${input.chart}`,
    helmRelease: `${dir}/${input.chart}/${ADOPTED_HELMRELEASE}`,
    /** chartRef releases: the OCIRepository, moved with the HelmRelease and kept by every upgrade. */
    ociRepository: `${dir}/${input.chart}/${ADOPTED_OCIREPOSITORY}`,
    overlayKustomization: `${dir}/${input.chart}/kustomization.yaml`,
    fluxFile: `${dir}/${input.chart}.flux.yaml`,
    fluxEntry: `${input.chart}.flux.yaml`,
    index: `${dir}/${FLUX_INDEX_FILE}`,
    applicationFile: `${dir}/${input.chart}.application.yaml`,
  };
}

export type DocSource = { path: string; index: number; content: string; kustomization: string | null };

/**
 * Edits to the files the objects leave: their documents removed, a file deleted when nothing's left (and its
 * kustomization entry with it). Several objects may share a file or a directory: edits to one file are combined.
 */
function removalEdits(sources: { source: DocSource; what: string }[]): AdoptionFile[] {
  const byPath = new Map<string, { source: DocSource; indexes: number[]; what: string[] }>();
  for (const { source, what } of sources) {
    const cur = byPath.get(source.path) ?? { source, indexes: [], what: [] };
    cur.indexes.push(source.index);
    cur.what.push(what);
    byPath.set(source.path, cur);
  }
  const out: AdoptionFile[] = [];
  const kustomizations = new Map<string, { before: string; after: string; dropped: string[] }>();
  for (const { source, indexes, what } of byPath.values()) {
    const rest = withoutDoc(source.content, indexes);
    const objects = what.join(" and ");
    out.push({ path: source.path, before: source.content, after: rest, note: rest === null ? `Deleted: it held only the ${objects}` : `The ${objects} ${what.length > 1 ? "are" : "is"} removed; the rest of the file stays` });
    if (rest === null && source.kustomization !== null) {
      const kPath = join(dirOf(source.path), "kustomization.yaml");
      const cur = kustomizations.get(kPath) ?? { before: source.kustomization, after: source.kustomization, dropped: [] };
      const k = dropResource(cur.after, baseName(source.path));
      if (k !== null) kustomizations.set(kPath, { ...cur, after: k, dropped: [...cur.dropped, baseName(source.path)] });
    }
  }
  for (const [path, k] of kustomizations) out.push({ path, before: k.before, after: k.after, note: `${k.dropped.join(", ")} dropped from resources (${k.dropped.length > 1 ? "the files are" : "the file is"} gone)` });
  return out;
}

/**
 * Step 1 (Flux, when the current Kustomization prunes): the prune guard on the HelmRelease where it is, and on the
 * OCIRepository a chartRef points at (it moves too). Nothing else.
 */
export function fluxGuardFiles(source: { path: string; index: number; content: string }, oci: { path: string; index: number; content: string } | null = null): AdoptionFile[] {
  const files = new Map<string, { before: string; after: string }>();
  for (const s of [source, ...(oci ? [oci] : [])]) {
    const cur = files.get(s.path) ?? { before: s.content, after: s.content };
    const docs = splitDocs(cur.after);
    files.set(s.path, { before: cur.before, after: replaceDoc(cur.after, s.index, setAnnotation(docs[s.index]!, PRUNE_ANNOTATION, "disabled")) });
  }
  return [...files].map(([path, f]) => ({
    path,
    before: f.before,
    after: f.after,
    note:
      path === source.path
        ? `Adds ${PRUNE_ANNOTATION}: disabled to the HelmRelease${oci && oci.path === source.path ? " and its OCIRepository" : ""}, so the Kustomization that applies ${oci && oci.path === source.path ? "them" : "it"} today never deletes ${oci && oci.path === source.path ? "them" : "it"} once ${oci && oci.path === source.path ? "they move" : "it moves"} (an annotation: helm-controller doesn't upgrade for it)`
        : `Adds ${PRUNE_ANNOTATION}: disabled to the OCIRepository the HelmRelease's chartRef points at, so it isn't deleted while it moves`,
  }));
}

/**
 * The move (Flux): Charthouse's layout around the HelmRelease's own text (and, for chartRef, its OCIRepository's),
 * and both gone from where they were, in one change. `index` is the cluster's current Flux index (null: none yet).
 */
export function fluxMoveFiles(input: {
  prefix: string;
  cluster: string;
  chart: string;
  releaseName: string;
  source: DocSource;
  /** chartRef: the OCIRepository, as found (content: its file now, guard included if step 1 added it). */
  oci?: DocSource | null;
  /** The current Flux index content, merged by the caller (mergeFluxIndex); passed back as is for the diff. */
  index: { before: string | null; after: string };
}): AdoptionFile[] {
  const p = adoptedPaths(input);
  const prefix = input.prefix.replace(/^\/+|\/+$/g, "");
  const oci = input.oci ?? null;
  // Same file: the OCIRepository's file content is the HelmRelease's (with both guards).
  const ociSource = oci && oci.path === input.source.path ? { ...oci, content: input.source.content } : oci;
  // The objects as they are; only the prune guard (if step 1 added it, or someone did) goes: Charthouse's Kustomization prunes, and a removal later must be able to.
  const unguarded = (s: DocSource) => tidy(setAnnotation(splitDocs(s.content)[s.index]!, PRUNE_ANNOTATION, null));
  const ks = [
    "apiVersion: kustomize.toolkit.fluxcd.io/v1",
    "kind: Kustomization",
    "metadata:",
    `  name: ${input.releaseName}`,
    `  namespace: ${FLUX_KS_NAMESPACE}`,
    "spec:",
    "  interval: 10m",
    `  path: ./${join(prefix, `clusters/${slug(input.cluster)}/${input.chart}`)}`,
    "  prune: true",
    "  sourceRef:",
    "    kind: GitRepository",
    "    name: flux-system",
    "",
  ].join("\n");
  return [
    ...(ociSource ? [{ path: p.ociRepository, before: null, after: unguarded(ociSource), note: "The OCIRepository the HelmRelease's chartRef points at, moved as it is: same name, namespace, URL and ref" }] : []),
    { path: p.helmRelease, before: null, after: unguarded(input.source), note: `The HelmRelease, moved as it is: same name, namespace, chart${ociSource ? " (spec.chartRef)" : ""} and values` },
    {
      path: p.overlayKustomization,
      before: null,
      after: ["apiVersion: kustomize.config.k8s.io/v1beta1", "kind: Kustomization", "resources:", ...(ociSource ? [`  - ${ADOPTED_OCIREPOSITORY}`] : []), `  - ${ADOPTED_HELMRELEASE}`, ""].join("\n"),
      note: `Overlay for ${input.cluster}`,
    },
    { path: p.fluxFile, before: null, after: ks, note: `Flux Kustomization ${input.releaseName} (prune: true): applies the overlay from now on` },
    { path: p.index, before: input.index.before, after: input.index.after, note: `${p.fluxEntry} listed in the cluster's index (other entries kept)` },
    ...removalEdits([{ source: input.source, what: "HelmRelease" }, ...(ociSource ? [{ source: ociSource, what: "OCIRepository" }] : [])]),
  ];
}

/** The move (Argo CD): the Application as it is, under Charthouse's path, and gone from where it was. */
export function argoMoveFiles(input: { prefix: string; cluster: string; chart: string; source: { path: string; index: number; content: string; kustomization: string | null } }): AdoptionFile[] {
  const p = adoptedPaths(input);
  const docText = splitDocs(input.source.content)[input.source.index]!;
  return [
    { path: p.applicationFile, before: null, after: tidy(docText), note: "The Application, moved as it is (same name, namespace, chart, values): Charthouse's app-of-apps syncs it from here" },
    ...removalEdits([{ source: input.source, what: "Application" }]),
  ];
}

// ---------------------------------------------------------------------------
// Notes and completion

/** What the plan says stays the same, word for word. */
export function identicalFacts(input: { managedBy: ManagedBy; name: string; namespace: string; chart: string; version: string; helmRelease?: { name: string; namespace: string } }): string[] {
  const object = input.managedBy === "flux" ? "HelmRelease" : input.managedBy === "argocd" ? "Application" : "Helm release";
  return [
    `${object} name and namespace: ${input.namespace}/${input.name}`,
    ...(input.helmRelease && (input.helmRelease.name !== input.name || input.helmRelease.namespace !== input.namespace) ? [`Helm release: ${input.helmRelease.namespace}/${input.helmRelease.name}`] : []),
    `Chart name: ${input.chart} (a changed chart name makes helm-controller uninstall and reinstall)`,
    `Chart version: ${input.version}`,
    input.managedBy === "helm" ? "Values: nothing is sent to the cluster" : "Values: the object's text is moved, not re-rendered",
  ];
}

/** The notes every adoption plan shows, per driver. */
export function adoptionNotes(input: { driver: Driver; steps: number; chart: string }): string[] {
  const notes: string[] = [];
  if (input.driver === "flux") {
    notes.push(
      input.steps === 2
        ? `Two pull requests. 1: the prune guard (${PRUNE_ANNOTATION}: disabled) on the HelmRelease where it is. Merge it and wait for the agent to report it live (the rollout shows it), then re-deliver: 2 moves the HelmRelease. Without the guard, the Kustomization that applies it today could delete it before Charthouse's applies it, and deleting a HelmRelease uninstalls the release.`
        : "One pull request: the move and the removal from the old place together. The Kustomization that applies it today doesn't prune it (prune: false, or the guard is already on it), so it never deletes it.",
      "When the move is merged, Charthouse's Kustomization applies the same HelmRelease; helm-controller sees no change (same spec), so nothing is upgraded, restarted or reinstalled. Charthouse marks it adopted once the agent reports the HelmRelease applied by that Kustomization.",
    );
  } else if (input.driver === "argocd") {
    notes.push(
      "One pull request: the Application moves to Charthouse's path and leaves its old file together. Without the resources finalizer, an Application that's deleted for a moment (if its old app-of-apps prunes first) leaves its objects running, and Charthouse's app-of-apps recreates it unchanged.",
      "Charthouse marks it adopted once the agent reports the Application applied by Charthouse's app-of-apps.",
      "Charthouse's first upgrade keeps the Application's name, namespace, project, destination and sync policy, and replaces its sources with the chart and its values layers; review that plan's values diff.",
    );
  } else {
    notes.push(
      "Nothing changes on the cluster: Charthouse records that it delivers this release from now on, so it can be upgraded and removed here (through signed commands, with direct apply turned on).",
      `The next upgrade runs helm upgrade with Charthouse's values layers only (not --reuse-values). The agent never reads release values, so set this cluster's values layer for ${input.chart} to what the release uses (helm get values) before planning one; the upgrade plan shows them.`,
    );
  }
  notes.push("Adoption can't be reverted by Charthouse; to hand the release back, move the file back in Git (or stop upgrading it here). Nothing about the running release changes either way.");
  return notes;
}

/** Is the release now delivered by Charthouse's own object? (Flux: its Kustomization; Argo CD: its app-of-apps.) */
export function adoptedByCharthouse(input: { driver: Driver; cluster: string; releaseName: string; origin: ReleaseOrigin | null }): boolean {
  const owner = input.origin?.owner;
  if (!owner) return false;
  if (input.driver === "flux") return owner.kind === "Kustomization" && owner.name === input.releaseName && owner.namespace === FLUX_KS_NAMESPACE;
  if (input.driver === "argocd") return owner.kind === "Application" && owner.name === `charthouse-${input.cluster}`;
  return false;
}

/**
 * The release's live owner is the object Charthouse writes for it, whatever the rollout history says: its Flux
 * Kustomization (flux-system/<release>, path …/clusters/<cluster>/<chart>, renderDelivery's layout) or its
 * Argo CD app-of-apps (charthouse-<cluster>). A repo's own Kustomization (flux-system/app-<name>, any other
 * path) never is.
 */
export function ownedByCharthouseObject(release: { name: string; chart: string }, origin: ReleaseOrigin | null | undefined): boolean {
  const owner = origin?.owner;
  if (!owner) return false;
  if (owner.kind === "Application") return owner.name.startsWith("charthouse-");
  if (owner.name !== release.name || owner.namespace !== FLUX_KS_NAMESPACE || !owner.path) return false;
  const parts = owner.path.replace(/^\.\//, "").replace(/\/+$/, "").split("/");
  return parts.length >= 3 && parts.at(-1) === release.chart && parts.at(-3) === "clusters";
}

/** Flux: does the move need the prune guard first? Unknown owner or prune: yes (the safe answer). */
export function needsPruneGuard(origin: ReleaseOrigin | null): boolean {
  if (origin?.pruneDisabled) return false;
  return origin?.owner?.prune !== false;
}

/** The inline values of an adopted object (Flux spec.values, Argo CD helm.valuesObject / helm.values), for a cluster values layer. Null: none, or not inline. */
export function inlineValues(managedBy: ManagedBy, text: string): Record<string, unknown> | null {
  let obj: unknown;
  try {
    obj = parse(text);
  } catch {
    return null;
  }
  const o = obj as { spec?: { values?: unknown; source?: { helm?: { values?: unknown; valuesObject?: unknown } }; sources?: { chart?: string; helm?: { values?: unknown; valuesObject?: unknown } }[] } };
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  if (managedBy === "flux") return isObj(o?.spec?.values) && Object.keys(o.spec.values).length ? o.spec.values : null;
  if (managedBy === "argocd") {
    const helm = (o?.spec?.source ?? o?.spec?.sources?.find((s) => s.chart))?.helm;
    if (isObj(helm?.valuesObject)) return helm.valuesObject;
    if (typeof helm?.values === "string") {
      try {
        const v = parse(helm.values);
        return isObj(v) ? v : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** A line diff of two texts for the plan view: unchanged lines as context (`  `), removed (`- `) and added (`+ `). */
export function lineDiff(before: string | null, after: string | null): { kind: " " | "-" | "+"; text: string }[] {
  const a = before === null ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === null ? [] : after.replace(/\n$/, "").split("\n");
  const n = a.length;
  const m = b.length;
  // LCS table (files here are small: one object or a short kustomization).
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: { kind: " " | "-" | "+"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: " ", text: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ kind: "-", text: a[i++]! });
    else out.push({ kind: "+", text: b[j++]! });
  }
  while (i < n) out.push({ kind: "-", text: a[i++]! });
  while (j < m) out.push({ kind: "+", text: b[j++]! });
  return out;
}
