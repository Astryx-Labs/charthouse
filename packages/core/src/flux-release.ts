/**
 * Per-release Flux settings: the chart form a HelmRelease uses and the spec
 * fields Charthouse carries into every render of it. Pure: no I/O.
 *
 * Two forms, never switched for a release (helm-controller may reinstall when
 * the chart source changes kind):
 *
 * - "chart": spec.chart.spec with a HelmRepository (Charthouse's own default:
 *   the shared version base under apps/<chart>/<version>/release).
 * - "chartRef": spec.chartRef → an OCIRepository. Rendered per cluster: the
 *   OCIRepository as adopted (same name, namespace, URL and settings, its ref
 *   moved to the new version, semver or tag as before) and a HelmRelease that
 *   points at it. The chart name comes from the artifact, so it never changes.
 *
 * Carried spec: the HelmRelease fields that don't change the chart, the
 * release identity or the values (interval, timeout, install, upgrade, …).
 * Helm's own CRD handling (install.crds, upgrade.crds) is never carried:
 * Charthouse applies CRDs ahead of the release with Helm's handling off.
 */
import { parse } from "yaml";

export type FluxOciRepository = {
  name: string;
  namespace: string;
  /** Which ref field selects the version: ref.semver (an exact version) or ref.tag. */
  refKind: "semver" | "tag";
  /** Tag prefix in front of the chart version ("v" for v1.2.3 tags), kept on later tags. */
  tagPrefix: string;
  /** The OCIRepository's spec as adopted, without ref (url, interval, secretRef, layerSelector, verify, …). */
  spec: Record<string, unknown>;
};

export type FluxReleaseSettings = {
  chartForm: "chart" | "chartRef";
  ociRepository: FluxOciRepository | null;
  carriedSpec: Record<string, unknown>;
};

/** HelmRelease spec fields Charthouse carries into its own HelmRelease: none changes the chart, the release or the values. */
export const FLUX_CARRIED = ["interval", "timeout", "install", "upgrade", "rollback", "uninstall", "test", "driftDetection", "dependsOn", "maxHistory", "serviceAccountName", "persistentClient", "commonMetadata"] as const;

/** Release identity fields, carried only when they say what the default says (anything else is refused at adoption). */
const IDENTITY = ["releaseName", "targetNamespace", "storageNamespace"] as const;

/** Fields Charthouse renders itself or refuses at adoption: never carried, never reported as dropped. */
const OWN = new Set(["chart", "chartRef", "values", "valuesFrom", "postRenderers", "kubeConfig", ...IDENTITY]);

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Which spec fields Charthouse carries, as they are; which it leaves behind (`dropped`: kept while adopted, gone
 * after the first upgrade); and whether Helm's CRD handling was set (`crdPolicy`), which Charthouse replaces with Skip.
 */
export function carriedSpec(hr: { metadata?: { name?: string; namespace?: string }; spec?: Record<string, unknown> }): { carried: Record<string, unknown>; dropped: string[]; crdPolicy: string[] } {
  const spec = hr.spec ?? {};
  const carried: Record<string, unknown> = {};
  const crdPolicy: string[] = [];
  for (const k of FLUX_CARRIED) {
    if (spec[k] === undefined) continue;
    let v = structuredClone(spec[k]);
    if ((k === "install" || k === "upgrade") && isMap(v) && v.crds !== undefined) {
      crdPolicy.push(`spec.${k}.crds (${String(v.crds)})`);
      const { crds: _crds, ...rest } = v;
      v = rest;
    }
    carried[k] = v;
  }
  const name = hr.metadata?.name;
  const ns = hr.metadata?.namespace;
  if (spec.releaseName !== undefined && spec.releaseName === name) carried.releaseName = spec.releaseName;
  if (spec.targetNamespace !== undefined && spec.targetNamespace === ns) carried.targetNamespace = spec.targetNamespace;
  if (spec.storageNamespace !== undefined && spec.storageNamespace === ns) carried.storageNamespace = spec.storageNamespace;
  const dropped = Object.keys(spec).filter((k) => !OWN.has(k) && !(FLUX_CARRIED as readonly string[]).includes(k));
  return { carried, dropped, crdPolicy };
}

/** The OCIRepository a chartRef points at: name and namespace (default: the HelmRelease's), or why Charthouse can't keep it. */
export function chartRefTarget(hr: { metadata?: { namespace?: string }; spec?: { chartRef?: unknown } }): { name: string; namespace: string } | { refusal: string } | null {
  const ref = hr.spec?.chartRef;
  if (ref === undefined || ref === null) return null;
  const r = ref as { kind?: unknown; name?: unknown; namespace?: unknown };
  if (r.kind !== "OCIRepository") return { refusal: `spec.chartRef points at a ${typeof r.kind === "string" ? r.kind : "(no kind)"}. Charthouse keeps the chartRef form only for an OCIRepository: move it by hand.` };
  if (typeof r.name !== "string" || !r.name) return { refusal: "spec.chartRef names no OCIRepository. Fix the HelmRelease, then plan again." };
  const namespace = typeof r.namespace === "string" && r.namespace ? r.namespace : hr.metadata?.namespace;
  if (!namespace) return { refusal: "spec.chartRef's OCIRepository has no namespace, and neither has the HelmRelease. Add it, then plan again." };
  return { name: r.name, namespace };
}

/**
 * The OCIRepository as Charthouse will keep it, from the adopted object (refusals when it can't be kept: pinned by
 * digest, no ref, a ref that isn't this version).
 */
export function readOciRepository(obj: unknown, version: string): { oci: FluxOciRepository } | { refusals: string[] } {
  const o = obj as { metadata?: { name?: string; namespace?: string }; spec?: Record<string, unknown> };
  const name = o?.metadata?.name;
  const namespace = o?.metadata?.namespace;
  const refusals: string[] = [];
  if (!name || !namespace) return { refusals: ["The OCIRepository sets no metadata.name or metadata.namespace: Charthouse can't move it without changing what's applied. Add them to the file, then plan again."] };
  const spec = { ...(o.spec ?? {}) };
  const ref = (isMap(spec.ref) ? spec.ref : {}) as { semver?: unknown; tag?: unknown; digest?: unknown; semverFilter?: unknown };
  delete spec.ref;
  if (typeof spec.url !== "string" || !spec.url.startsWith("oci://")) refusals.push(`The OCIRepository ${namespace}/${name} has no oci:// URL.`);
  if (ref.digest !== undefined) refusals.push(`The OCIRepository ${namespace}/${name} pins the chart by digest (ref.digest). Charthouse moves the ref by version on each upgrade, which would drop that pin: pin it by tag or semver first, then plan again.`);
  const bare = version.replace(/^v/, "");
  let refKind: FluxOciRepository["refKind"] = "tag";
  let tagPrefix = "";
  if (typeof ref.semver === "string") {
    refKind = "semver";
    if (/^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(ref.semver) && ref.semver.replace(/^v/, "") !== bare) {
      refusals.push(`The OCIRepository ${namespace}/${name} asks for ${ref.semver}, but the cluster runs ${version}: the file isn't what's applied (an overlay patches it, or the change isn't reconciled yet). Adopt once they agree.`);
    }
    if (ref.semverFilter !== undefined) refusals.push(`The OCIRepository ${namespace}/${name} filters versions (ref.semverFilter). Charthouse pins an exact version on each upgrade: remove the filter, then plan again.`);
  } else if (typeof ref.tag === "string") {
    const m = ref.tag.endsWith(bare) ? ref.tag.slice(0, ref.tag.length - bare.length) : null;
    if (m === null || !/^v?$/.test(m)) refusals.push(`The OCIRepository ${namespace}/${name} pulls the tag "${ref.tag}", but the cluster runs ${version}: the file isn't what's applied, or its tags don't follow the chart version. Adopt once they agree.`);
    else tagPrefix = m;
  } else if (!refusals.length) {
    refusals.push(`The OCIRepository ${namespace}/${name} has no ref.tag or ref.semver (it follows "latest"). Charthouse pins a version on each upgrade: pin it first, then plan again.`);
  }
  if (refusals.length) return { refusals };
  return { oci: { name, namespace, refKind, tagPrefix, spec } };
}

/** The OCIRepository for one version: the adopted object with its ref moved to `version`. */
export function renderOciRepository(oci: FluxOciRepository, version: string): Record<string, unknown> {
  const bare = version.replace(/^v/, "");
  const ref = oci.refKind === "semver" ? { semver: version } : { tag: `${oci.tagPrefix}${bare}` };
  const { ref: _ignored, ...spec } = oci.spec as Record<string, unknown> & { ref?: unknown };
  return { apiVersion: "source.toolkit.fluxcd.io/v1", kind: "OCIRepository", metadata: { name: oci.name, namespace: oci.namespace }, spec: { ...spec, ref } };
}

/** Settings for an adopted release, from the HelmRelease and (chartRef) the OCIRepository moved with it. */
export function adoptedFluxSettings(helmReleaseText: string, ociRepositoryText: string | null, version: string): FluxReleaseSettings | null {
  let hr: { metadata?: { name?: string; namespace?: string }; spec?: Record<string, unknown> };
  try {
    hr = parse(helmReleaseText) as typeof hr;
  } catch {
    return null;
  }
  if (!isMap(hr) || !isMap(hr.spec)) return null;
  const { carried } = carriedSpec(hr);
  if (hr.spec.chartRef === undefined) return { chartForm: "chart", ociRepository: null, carriedSpec: carried };
  if (!ociRepositoryText) return null;
  let obj: unknown;
  try {
    obj = parse(ociRepositoryText);
  } catch {
    return null;
  }
  const read = readOciRepository(obj, version);
  return "oci" in read ? { chartForm: "chartRef", ociRepository: read.oci, carriedSpec: carried } : null;
}
