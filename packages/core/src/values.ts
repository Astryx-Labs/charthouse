/**
 * Values layers: chart defaults → environment → label group → cluster, merged
 * the way Helm merges `-f` files, and rendered into what each delivery driver
 * consumes. Pure: no I/O.
 */
import { parse, stringify } from "yaml";

import { withImageMarkers, type ImageMarker } from "./keep-current";
import { argoDestination, argoSettings, argoSyncPolicy, type ArgoClusterSettings, type ArgoReleaseSettings } from "./argocd";
import { renderOciRepository, type FluxReleaseSettings } from "./flux-release";
import type { SecretPlan } from "./secrets";

export type Values = Record<string, unknown>;

const isMap = (v: unknown): v is Values => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Helm's coalescing: maps merge key by key (deeply), anything else (scalars,
 * lists) replaces, and an explicit null deletes the key.
 */
export function mergeValues(base: Values, override: Values): Values {
  const out: Values = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (v === null) delete out[k];
    else if (isMap(v) && isMap(out[k])) out[k] = mergeValues(out[k] as Values, v);
    else out[k] = structuredClone(v);
  }
  return out;
}

export type LayerScope = { kind: "environment"; value: string } | { kind: "label"; value: string } | { kind: "cluster"; value: string };

/** Precedence, low to high. Label layers apply in key order so the result is stable. */
export const SCOPE_ORDER: LayerScope["kind"][] = ["environment", "label", "cluster"];

export type ClusterFacts = { id: string; name: string; environment: string | null; labels: Record<string, string> };

/** The layers that apply to a cluster, lowest precedence first. `label` values are `key=value`. */
export function applicableLayers<T extends { scope: LayerScope }>(layers: T[], cluster: ClusterFacts): T[] {
  const applies = (s: LayerScope) =>
    s.kind === "environment" ? s.value === cluster.environment : s.kind === "cluster" ? s.value === cluster.id : cluster.labels[s.value.split("=")[0]!] === s.value.split("=").slice(1).join("=");
  return layers
    .filter((l) => applies(l.scope))
    .sort((a, b) => SCOPE_ORDER.indexOf(a.scope.kind) - SCOPE_ORDER.indexOf(b.scope.kind) || a.scope.value.localeCompare(b.scope.value));
}

const SECRETISH = /(password|passwd|secret|token|apikey|api_key|privatekey|private_key|credential)/i;

/**
 * Keys that look like credentials with a literal value. Values layers are
 * stored in Charthouse and copied into Git: secrets belong in an
 * ExternalSecret or SOPS, referenced by name.
 */
export function findSecretLikeValues(values: unknown, prefix = ""): string[] {
  if (Array.isArray(values)) return values.flatMap((v, i) => findSecretLikeValues(v, `${prefix}[${i}]`));
  if (!isMap(values)) return [];
  return Object.entries(values).flatMap(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    if (SECRETISH.test(k) && typeof v === "string" && v.length > 0 && !/^\$\{|^ref:|^secretRef/.test(v)) return [path];
    return findSecretLikeValues(v, path);
  });
}

// ---------------------------------------------------------------------------
// Delivery: what each driver gets for one cluster

export type DeliveryFile = { path: string; content: string; note?: string };

export type DeliveryInput = {
  driver: "flux" | "argocd" | "helm" | "managed";
  cluster: ClusterFacts;
  /** repoUrl: where clusters pull the chart (a Helm repo https URL or an oci:// registry); pullSecret: its credentials in the cluster, if private. */
  chart: { name: string; version: string; repoUrl: string | null; pullSecret?: string | null };
  release: { name: string; namespace: string };
  /** Layers that apply, lowest precedence first, as YAML (only the overrides, not the defaults). */
  layers: { label: string; valuesYaml: string; values: Values }[];
  /** The merged overrides (without chart defaults): what a deploy passes on top of the chart. */
  overrides: Values;
  /** CRDs the chart version ships in crds/ (subcharts included). Applied ahead of the release; Helm never upgrades them. */
  crds?: { name: string; manifest: string }[];
  /** The cluster's GitOps repo, when connected: paths are written under `pathPrefix`, and Argo CD reads value files from it. */
  repo?: { url: string; branch: string; pathPrefix: string };
  /** Chart secrets for this target (core/secrets planSecrets): references and SOPS ciphertext only. */
  secrets?: SecretPlan;
  /**
   * Flux: this release's own settings (core/flux-release), when it has any: its chart form (an adopted chartRef
   * release keeps its OCIRepository) and the HelmRelease spec fields carried into every render. None: Charthouse's
   * default, spec.chart with a HelmRepository from the shared version base.
   */
  flux?: FluxReleaseSettings | null;
  /**
   * Image tags owned by external automation (core/keep-current), carried into Charthouse's own files so it keeps
   * working: Flux `$imagepolicy` setter markers on the values patch, Argo CD Image Updater annotations on the
   * Application. None (or handed over to Charthouse): nothing carried.
   */
  imageAutomation?: { markers: ImageMarker[]; annotations: Record<string, string> } | null;
  /**
   * Argo CD: the cluster's settings (core/argocd: Argo CD's namespace, AppProject, destination, sync policy; null:
   * the defaults) and, for an adopted release, the Application's own settings, carried on every upgrade (its name,
   * namespace, project, destination, syncPolicy and other spec fields).
   */
  argocd?: { cluster: ArgoClusterSettings | null; release: ArgoReleaseSettings | null } | null;
};

const y =(v: unknown) => stringify(v, { lineWidth: 0 });

/** Carried spec fields as a patch over the shared base: Helm's CRD handling stays Skip (the base's), whatever was carried. */
function carriedPatch(carried: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...carried };
  for (const k of ["install", "upgrade"]) if (isMap(out[k])) out[k] = { ...(out[k] as Values), crds: "Skip" };
  return out;
}
const slug = (s: string) => s.replace(/[^a-z0-9.-]+/gi, "-").toLowerCase();
const join = (...parts: string[]) => parts.filter(Boolean).join("/").replace(/\/+/g, "/");

/**
 * CRD manifests for a version, one file each, plus a kustomization listing
 * them. The same bytes for every driver (several drivers can share a repo and
 * a wave): normalized YAML with Argo CD's sync-wave -1, which Flux ignores.
 */
function crdFiles(dir: string, crds: { name: string; manifest: string }[]): DeliveryFile[] {
  const sorted = [...crds].sort((a, b) => a.name.localeCompare(b.name));
  const files: DeliveryFile[] = sorted.map((c) => {
    const doc = parse(c.manifest) as { metadata?: { annotations?: Record<string, string> } };
    doc.metadata = { ...doc.metadata, annotations: { ...doc.metadata?.annotations, "argocd.argoproj.io/sync-wave": "-1" } };
    return { path: join(dir, `${slug(c.name)}.yaml`), content: y(doc) };
  });
  files.push({
    path: join(dir, "kustomization.yaml"),
    content: y({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: sorted.map((c) => `${slug(c.name)}.yaml`) }),
    note: `${sorted.length} CRDs, applied before the release`,
  });
  return files;
}

/**
 * The files a delivery driver receives. GitOps drivers get repo files:
 *
 * - Flux: a base per chart version (`apps/<chart>/<version>/`: HelmRelease
 *   with Helm's CRD handling off, plus the CRDs), and per cluster a Kustomize
 *   overlay with the merged values and two Flux Kustomizations, CRDs first.
 *   Bases are pinned to a version, so moving one cluster never moves another.
 * - Argo CD: one value file per layer and a multi-source Application per
 *   cluster: the chart (skipCrds), the CRDs in an earlier sync wave, and the
 *   value files from the GitOps repo.
 *
 * Direct drivers get the merged values the agent passes to Helm.
 */
export function renderDelivery(input: DeliveryInput): DeliveryFile[] {
  const { cluster, chart, release } = input;
  const prefix = input.repo?.pathPrefix.replace(/^\/+|\/+$/g, "") ?? "";
  const crds = input.crds ?? [];
  const versionDir = `apps/${chart.name}/${slug(chart.version)}`;
  const overlay = `clusters/${slug(cluster.name)}/${chart.name}`;
  const at = (p: string) => join(prefix, p);
  const secrets = input.secrets && (input.secrets.sopsDocs.length || input.secrets.externalSecret || Object.keys(input.secrets.secretNames).length) ? input.secrets : null;
  // Secret names (secret-mode keys) are ordinary, non-secret values.
  const overrides = secrets ? mergeValues(input.overrides, secrets.secretNames) : input.overrides;
  const secretFile = (label: string) => `secret-${slug(label)}.sops.yaml`;
  const nl = (s: string) => (s.endsWith("\n") ? s : `${s}\n`);

  if (input.driver === "flux") {
    const carried = input.flux?.carriedSpec ?? {};
    const oci = input.flux?.chartForm === "chartRef" ? input.flux.ociRepository : null;
    const helmRelease = {
      apiVersion: "helm.toolkit.fluxcd.io/v2",
      kind: "HelmRelease",
      metadata: { name: release.name, namespace: release.namespace },
      spec: {
        interval: "10m",
        chart: { spec: { chart: chart.name, version: chart.version, sourceRef: { kind: "HelmRepository", name: chart.name } } },
        // Charthouse applies CRDs ahead of the release (Helm never upgrades them).
        install: { crds: "Skip" },
        upgrade: { crds: "Skip" },
        values: {},
      },
    };
    const repoUrl = chart.repoUrl ?? "oci://registry.example.com/charts";
    const helmRepository = {
      apiVersion: "source.toolkit.fluxcd.io/v1",
      kind: "HelmRepository",
      metadata: { name: chart.name, namespace: release.namespace },
      spec: {
        interval: "1h",
        url: repoUrl,
        ...(repoUrl.startsWith("oci://") ? { type: "oci" } : {}),
        ...(chart.pullSecret ? { secretRef: { name: chart.pullSecret } } : {}),
      },
    };
    const files: DeliveryFile[] = [];
    if (oci) {
      // chartRef: per cluster, the OCIRepository as adopted (ref moved to this version) and a HelmRelease pointing at it.
      const { install, upgrade, ...rest } = carried as { install?: Record<string, unknown>; upgrade?: Record<string, unknown> } & Record<string, unknown>;
      const own = {
        apiVersion: "helm.toolkit.fluxcd.io/v2",
        kind: "HelmRelease",
        metadata: { name: release.name, namespace: release.namespace },
        spec: {
          interval: "10m",
          ...rest,
          chartRef: { kind: "OCIRepository", name: oci.name, ...(oci.namespace !== release.namespace ? { namespace: oci.namespace } : {}) },
          install: { ...install, crds: "Skip" },
          upgrade: { ...upgrade, crds: "Skip" },
          values: {},
        },
      };
      files.push(
        { path: at(`${overlay}/ocirepository.yaml`), content: y(renderOciRepository(oci, chart.version)), note: `OCIRepository ${oci.namespace}/${oci.name}, as adopted: ${oci.refKind === "semver" ? "ref.semver" : "ref.tag"} moves to ${chart.version}` },
        { path: at(`${overlay}/helmrelease.yaml`), content: y(own), note: "HelmRelease with spec.chartRef (the form it was adopted with: never switched), Helm's CRD handling off, its own Flux settings kept" },
      );
    } else files.push(
      { path: at(`${versionDir}/release/helmrelease.yaml`), content: y(helmRelease), note: `Shared by every cluster on ${chart.version}: chart, version, CRD policy` },
      {
        path: at(`${versionDir}/release/helmrepository.yaml`),
        content: y(helmRepository),
        note: chart.repoUrl ? `Where Flux pulls the chart${chart.pullSecret ? ` (pull secret ${chart.pullSecret})` : ""}` : "Not published anywhere yet: publish this version to a registry first",
      },
      { path: at(`${versionDir}/release/kustomization.yaml`), content: y({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources: ["helmrepository.yaml", "helmrelease.yaml"] }) },
    );
    if (crds.length) files.push(...crdFiles(at(`${versionDir}/crds`), crds));
    files.push({
      path: at(`${overlay}/kustomization.yaml`),
      content: y({
        apiVersion: "kustomize.config.k8s.io/v1beta1",
        kind: "Kustomization",
        resources: [...(oci ? ["ocirepository.yaml", "helmrelease.yaml"] : [`../../../${versionDir}/release`]), ...(secrets?.externalSecret ? ["externalsecret.yaml"] : []), ...(secrets?.sopsDocs.map((d) => secretFile(d.label)) ?? [])],
        patches: [{ path: "values-patch.yaml", target: { kind: "HelmRelease", name: release.name } }],
      }),
      note: oci ? `Overlay for ${cluster.name}: ${chart.version} through the OCIRepository` : `Overlay for ${cluster.name}: points at ${chart.version}`,
    });
    if (secrets?.externalSecret) files.push({ path: at(`${overlay}/externalsecret.yaml`), content: secrets.externalSecret, note: "ExternalSecret: ESO fetches the values from the secret manager (references only)" });
    for (const d of secrets?.sopsDocs ?? []) {
      // The browser's ciphertext, byte for byte: kustomize-controller decrypts it in the cluster.
      files.push({ path: at(`${overlay}/${secretFile(d.label)}`), content: nl(d.document), note: `SOPS-encrypted Secret ${d.name} (${d.label}): decrypted by Flux with the sops-age key` });
    }
    const valuesFrom = secrets?.valuesFrom.map((v) => ({ kind: "Secret", name: v.name, valuesKey: v.key, targetPath: v.targetPath })) ?? [];
    const markers = input.imageAutomation?.markers ?? [];
    files.push({
      path: at(`${overlay}/values-patch.yaml`),
      content: withImageMarkers(y({ apiVersion: "helm.toolkit.fluxcd.io/v2", kind: "HelmRelease", metadata: { name: release.name, namespace: release.namespace }, spec: { ...(oci ? {} : carriedPatch(carried)), values: overrides, ...(valuesFrom.length ? { valuesFrom } : {}) } }), markers),
      note:
        (input.layers.length ? `Merged from: ${input.layers.map((l) => l.label).join(" → ")}` : "No overrides: the chart's defaults") +
        (!oci && Object.keys(carried).length ? `; keeps this release's own spec.${Object.keys(carried).join(", spec.")}` : "") +
        (markers.length ? `; keeps ${markers.length} Flux image automation ${markers.length === 1 ? "marker" : "markers"} (images by Flux image automation)` : ""),
    });
    const fluxKs = (name: string, path: string, extra: Record<string, unknown> = {}) => ({
      apiVersion: "kustomize.toolkit.fluxcd.io/v1",
      kind: "Kustomization",
      metadata: { name, namespace: "flux-system" },
      spec: { interval: "10m", path: `./${join(prefix, path)}`, prune: false, sourceRef: { kind: "GitRepository", name: "flux-system" }, ...extra },
    });
    const decryption = secrets?.sopsDocs.length ? { decryption: { provider: "sops", secretRef: { name: "sops-age" } } } : {};
    const docs = crds.length
      ? [fluxKs(`${release.name}-crds`, `${versionDir}/crds`), fluxKs(release.name, overlay, { prune: true, dependsOn: [{ name: `${release.name}-crds` }], ...decryption })]
      : [fluxKs(release.name, overlay, { prune: true, ...decryption })];
    files.push({
      path: at(`clusters/${slug(cluster.name)}/${chart.name}.flux.yaml`),
      content: docs.map(y).join("---\n"),
      // Listed in the cluster's index (clusters/<cluster>/kustomization.yaml), merged in at proposal time: flux-index.ts.
      note: `${crds.length ? "Flux applies the CRDs first, then the release (dependsOn); CRDs are never pruned" : "Flux Kustomization for the release"}. Listed in clusters/${slug(cluster.name)}/kustomization.yaml, which the bootstrap Kustomization applies`,
    });
    return files;
  }

  if (input.driver === "argocd") {
    const valuesDir = `apps/${chart.name}/values`;
    const valueFiles = input.layers.map((l) => `${valuesDir}/${slug(l.label)}.yaml`);
    const files: DeliveryFile[] = input.layers.map((l, i) => ({ path: at(valueFiles[i]!), content: l.valuesYaml.trim() ? `${l.valuesYaml.trim()}\n` : "{}\n", note: l.label }));
    if (crds.length) files.push(...crdFiles(at(`${versionDir}/crds`), crds));
    const repoURL = input.repo?.url ?? "https://git.example.com/infrastructure.git";
    const revision = input.repo?.branch ?? "main";
    const secretSources: Record<string, unknown>[] = [];
    if (secrets && Object.keys(secrets.secretNames).length) {
      const f = `clusters/${slug(cluster.name)}/${chart.name}.secret-names.yaml`;
      files.push({ path: at(f), content: y(secrets.secretNames), note: "Names of the Secrets the chart reads (not secret)" });
      valueFiles.push(f);
    }
    // Secrets Argo CD syncs: the ExternalSecret, and with the plugin flag the SOPS documents through KSOPS.
    const plugin = secrets?.sopsDecryptor === "argocd-plugin";
    if (secrets?.externalSecret || plugin) {
      const dir = `clusters/${slug(cluster.name)}/${chart.name}-secrets`;
      const resources: string[] = [];
      if (secrets!.externalSecret) {
        files.push({ path: at(`${dir}/externalsecret.yaml`), content: secrets!.externalSecret, note: "ExternalSecret: Argo CD syncs it, ESO creates the Secret" });
        resources.push("externalsecret.yaml");
      }
      if (plugin) {
        for (const d of secrets!.sopsDocs) files.push({ path: at(`${dir}/${secretFile(d.label)}`), content: nl(d.document), note: `SOPS-encrypted Secret ${d.name} (${d.label}), decrypted by KSOPS` });
        files.push({
          path: at(`${dir}/secret-generator.yaml`),
          content: y({ apiVersion: "viaduct.ai/v1", kind: "ksops", metadata: { name: `${release.name}-secrets`, annotations: { "config.kubernetes.io/function": "exec:\n  path: ksops\n" } }, files: secrets!.sopsDocs.map((d) => `./${secretFile(d.label)}`) }),
        });
      }
      files.push({ path: at(`${dir}/kustomization.yaml`), content: y({ apiVersion: "kustomize.config.k8s.io/v1beta1", kind: "Kustomization", resources, ...(plugin ? { generators: ["./secret-generator.yaml"] } : {}) }) });
      secretSources.push({ repoURL, targetRevision: revision, path: at(dir) });
      if (plugin) {
        for (const d of secrets!.sopsDocs) {
          if (!d.valuesDocument) continue;
          const f = `clusters/${slug(cluster.name)}/${chart.name}-secret-values/${secretFile(d.label)}`;
          files.push({ path: at(f), content: nl(d.valuesDocument), note: `SOPS-encrypted values (${d.label}), decrypted by helm-secrets` });
          valueFiles.push(`secrets://${f}`);
        }
      }
    }
    const sources: Record<string, unknown>[] = [
      {
        // Argo CD names OCI Helm sources host/path, without the oci:// scheme.
        repoURL: (chart.repoUrl ?? "oci://registry.example.com/charts").replace(/^oci:\/\//, ""),
        chart: chart.name,
        targetRevision: chart.version,
        helm: { releaseName: release.name, skipCrds: true, valueFiles: valueFiles.map((f) => (f.startsWith("secrets://") ? `secrets://$values/${at(f.slice(10))}` : `$values/${at(f)}`)) },
      },
      { repoURL, targetRevision: revision, ref: "values" },
      ...secretSources,
    ];
    if (crds.length) sources.push({ repoURL, targetRevision: revision, path: at(`${versionDir}/crds`) });
    // The cluster's Argo CD settings; an adopted Application keeps its own (name, namespace, project, destination,
    // syncPolicy, other spec fields), so Argo CD sees the same Application, only with new sources.
    const settings = argoSettings(input.argocd?.cluster);
    const kept = input.argocd?.release ?? null;
    const annotations = { ...kept?.annotations, ...input.imageAutomation?.annotations };
    let syncPolicy: Record<string, unknown> | null = kept ? kept.syncPolicy : argoSyncPolicy(settings);
    if (kept && crds.length) {
      // Large CRDs exceed client-side apply's annotation limit: server-side apply, added to what the Application had.
      const options = Array.isArray(syncPolicy?.syncOptions) ? (syncPolicy!.syncOptions as unknown[]) : [];
      if (!options.some((o) => typeof o === "string" && o.startsWith("ServerSideApply="))) syncPolicy = { ...syncPolicy, syncOptions: [...options, "ServerSideApply=true"] };
    }
    const automated = !!syncPolicy && typeof syncPolicy === "object" && "automated" in syncPolicy && syncPolicy.automated !== null && syncPolicy.automated !== false;
    const appName = kept?.applicationName ?? `${release.name}-${slug(cluster.name)}`;
    files.push({
      path: at(`clusters/${slug(cluster.name)}/${chart.name}.application.yaml`),
      content: y({
        apiVersion: "argoproj.io/v1alpha1",
        kind: "Application",
        metadata: {
          name: appName,
          namespace: kept?.applicationNamespace ?? settings.namespace,
          ...(kept && Object.keys(kept.labels).length ? { labels: kept.labels } : {}),
          ...(Object.keys(annotations).length ? { annotations } : {}),
        },
        spec: {
          ...kept?.carriedSpec,
          project: kept?.project ?? settings.project,
          destination: kept ? { ...kept.destination, namespace: release.namespace } : argoDestination(settings, release.namespace),
          sources,
          ...(syncPolicy ? { syncPolicy } : {}),
        },
      }),
      note:
        (crds.length ? "Multi-source Application: the chart (skipCrds), its CRDs in sync wave -1, and the layered value files" : "Multi-source Application: the chart plus the layered value files, applied in order") +
        `; Helm release ${release.namespace}/${release.name}` +
        (kept ? `; keeps the adopted Application ${kept.applicationNamespace}/${kept.applicationName} (project, destination, sync policy${Object.keys(kept.carriedSpec).length ? `, spec.${Object.keys(kept.carriedSpec).join(", spec.")}` : ""})` : "") +
        (automated ? "" : "; manual sync: a person syncs it in Argo CD after the merge, and the rollout waits for that") +
        (secrets?.sopsDecryptor === "agent" ? `; ${secrets.sopsDocs.length} SOPS-encrypted Secret(s) are held: Argo CD needs the SOPS plugin flag (KSOPS / helm-secrets)` : ""),
    });
    return files;
  }

  return [
    {
      path: `${slug(cluster.name)}/${release.namespace}/${release.name}.values.yaml`,
      content: y(overrides),
      note:
        `The agent runs: helm upgrade ${release.name} ${chart.name} --version ${chart.version} -n ${release.namespace} -f this-file (CRDs applied first)` +
        (secrets?.agent ? "; chart secrets travel in the signed command (SOPS decrypted / ExternalSecret applied in-cluster by the agent)" : ""),
    },
  ];
}

// ---------------------------------------------------------------------------
// Diff

export type ValuesChange = { path: string; kind: "added" | "removed" | "changed"; before?: unknown; after?: unknown };

/**
 * Leaf-level differences between two values trees, as dotted paths. Lists
 * compare whole (Helm replaces them on merge), so a changed list is one change.
 */
export function diffValues(before: Values, after: Values, prefix = ""): ValuesChange[] {
  const out: ValuesChange[] = [];
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const k of keys) {
    const path = prefix ? `${prefix}.${k}` : k;
    const has = { b: Object.hasOwn(before, k), a: Object.hasOwn(after, k) };
    const b = before[k];
    const a = after[k];
    if (!has.a) out.push({ path, kind: "removed", before: b });
    else if (!has.b) out.push({ path, kind: "added", after: a });
    else if (isMap(b) && isMap(a)) out.push(...diffValues(b as Values, a as Values, path));
    else if (JSON.stringify(b) !== JSON.stringify(a)) out.push({ path, kind: "changed", before: b, after: a });
  }
  return out;
}
