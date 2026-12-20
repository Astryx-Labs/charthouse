import { parse } from "yaml";

import { isSemVer } from "./semver";

/** Chart.yaml (apiVersion v2, Helm 3+). Only the fields Charthouse reads are typed. */
export type ChartMetadata = {
  apiVersion: "v2" | "v1";
  name: string;
  version: string;
  appVersion?: string;
  description?: string;
  type?: "application" | "library";
  kubeVersion?: string;
  home?: string;
  icon?: string;
  keywords?: string[];
  sources?: string[];
  maintainers?: { name: string; email?: string; url?: string }[];
  dependencies?: ChartDependency[];
  annotations?: Record<string, string>;
  deprecated?: boolean;
};

export type ChartDependency = {
  name: string;
  version: string;
  repository?: string;
  condition?: string;
  alias?: string;
};

export type ChartProblem = { field: string; message: string };

/**
 * Chart names: lowercase letters, digits and dashes, starting and ending with a
 * letter or digit (a Kubernetes DNS label, the same rule as scaffold.ts). Helm
 * accepts a leading digit (`helm lint --strict` passes `2048-game`), so we do too.
 */
export const CHART_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export function validateChartMetadata(raw: unknown): { chart: ChartMetadata | null; problems: ChartProblem[] } {
  const problems: ChartProblem[] = [];
  if (!raw || typeof raw !== "object") {
    return { chart: null, problems: [{ field: "", message: "Chart.yaml is empty or not a mapping" }] };
  }
  const c = raw as Record<string, unknown>;

  if (c.apiVersion !== "v2" && c.apiVersion !== "v1") {
    problems.push({ field: "apiVersion", message: "apiVersion must be v2 (Helm 3) or v1 (legacy)" });
  }
  if (typeof c.name !== "string" || !c.name) {
    problems.push({ field: "name", message: "name is required" });
  } else if (!CHART_NAME.test(c.name)) {
    problems.push({ field: "name", message: "name must be lowercase letters, digits and dashes, starting and ending with a letter or digit" });
  }
  if (typeof c.version !== "string" || !isSemVer(c.version)) {
    problems.push({ field: "version", message: "version must be a SemVer 2 version, e.g. 1.4.0" });
  }
  if (c.type !== undefined && c.type !== "application" && c.type !== "library") {
    problems.push({ field: "type", message: "type must be application or library" });
  }
  if (c.appVersion !== undefined && typeof c.appVersion !== "string") {
    // Very common in the wild: `appVersion: 1.2` parses as a number. Helm quotes it for you; we flag it.
    problems.push({ field: "appVersion", message: "appVersion should be a quoted string" });
  }
  if (c.dependencies !== undefined) {
    if (!Array.isArray(c.dependencies)) {
      problems.push({ field: "dependencies", message: "dependencies must be a list" });
    } else {
      c.dependencies.forEach((d, i) => {
        const dep = d as Record<string, unknown>;
        if (typeof dep?.name !== "string") problems.push({ field: `dependencies[${i}].name`, message: "name is required" });
        if (typeof dep?.version !== "string") problems.push({ field: `dependencies[${i}].version`, message: "version is required" });
      });
    }
  }

  const fatal = problems.some((p) => p.field === "name" || p.field === "version" || p.field === "apiVersion" || p.field === "");
  if (fatal) return { chart: null, problems };
  return {
    chart: { ...(c as ChartMetadata), appVersion: c.appVersion === undefined ? undefined : String(c.appVersion) },
    problems,
  };
}

export function parseChartYaml(source: string): { chart: ChartMetadata | null; problems: ChartProblem[] } {
  let raw: unknown;
  try {
    raw = parse(source);
  } catch (err) {
    return { chart: null, problems: [{ field: "", message: `Chart.yaml is not valid YAML: ${(err as Error).message}` }] };
  }
  return validateChartMetadata(raw);
}

/** Where a file sits in a chart, for the archive importer and the editor. */
export type ChartFileRole = "chart" | "values" | "values-schema" | "crd" | "template" | "helper" | "notes" | "test" | "subchart" | "other";

/** Classify a path relative to the chart root (no leading `<chart>/`). */
export function chartFileRole(path: string): ChartFileRole {
  if (path === "Chart.yaml") return "chart";
  if (path === "values.yaml") return "values";
  if (path === "values.schema.json") return "values-schema";
  if (path.startsWith("charts/")) return "subchart";
  if (path.startsWith("crds/")) return "crd";
  if (path === "templates/NOTES.txt") return "notes";
  if (path.startsWith("templates/tests/")) return "test";
  if (path.startsWith("templates/") && /\/_[^/]+\.tpl$/.test(path)) return "helper";
  if (path.startsWith("templates/")) return "template";
  return "other";
}
