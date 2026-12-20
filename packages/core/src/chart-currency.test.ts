import { describe, expect, test } from "bun:test";

import { appCurrentLabel, chartChangesBeyondImages, chartCurrency, isBehind, normaliseChartFile, templatesBehindLabel, versionTokens } from "./chart-currency";

const chartYaml = (v: string) => `apiVersion: v2\nname: billing-api\nversion: ${v}\nappVersion: "v${v}"\n`;
const values = (tag: string) => `image:\n  repository: ghcr.io/acme/billing-api\n  tag: ${tag}\napi:\n  image:\n    tag: ${tag}-api\n    digest: sha256:${tag.length % 2 ? "a" : "b"}${"0".repeat(63)}\nreplicaCount: 2\n`;
const deployment = "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\nspec:\n  replicas: {{ .Values.replicaCount }}\n";
const files = (v: string, extra: Record<string, string> = {}) =>
  Object.entries({ "Chart.yaml": chartYaml(v), "values.yaml": values(`v${v}`), "templates/deployment.yaml": deployment, "README.md": `# billing-api ${v}\n`, ...extra }).map(([path, content]) => ({ path, content }));
const tokens = versionTokens(["0.99.58", "v0.99.58", "v0.99.58", "0.99.62", "v0.99.62", "v0.99.62-api"]);

describe("chart currency", () => {
  test("tokens: each version (its core for a suffixed tag) with and without v, longest first", () => {
    expect(versionTokens(["v0.99.62-api", null, "", "latest", "stable-1a2b"])).toEqual(["stable-1a2b", "v0.99.62", "0.99.62"]);
  });

  test("normalising replaces tags, versions and digests, not lookalikes", () => {
    expect(normaliseChartFile("tag: v0.99.62\nother: 10.99.62\nd: sha256:" + "1".repeat(64), versionTokens(["v0.99.62"]))).toBe("tag: \u0000V\nother: 10.99.62\nd: \u0000D");
  });

  test("a tag-only bump (Chart.yaml version/appVersion, image tags, digests, README) has no changes beyond images", () => {
    expect(chartChangesBeyondImages(files("0.99.58"), files("0.99.62"), tokens)).toEqual([]);
  });

  test("a template or default change is a change; added files count", () => {
    const changedTemplate = files("0.99.62").map((f) => (f.path === "templates/deployment.yaml" ? { ...f, content: f.content.replace("replicas", "minReadySeconds: 5\n  replicas") } : f));
    expect(chartChangesBeyondImages(files("0.99.58"), changedTemplate, tokens)).toEqual(["templates/deployment.yaml"]);
    const changedDefault = files("0.99.62").map((f) => (f.path === "values.yaml" ? { ...f, content: f.content.replace("replicaCount: 2", "replicaCount: 3") } : f));
    expect(chartChangesBeyondImages(files("0.99.58"), changedDefault, tokens)).toEqual(["values.yaml"]);
    expect(chartChangesBeyondImages(files("0.99.58"), files("0.99.62", { "templates/hpa.yaml": "kind: HorizontalPodAutoscaler\n" }), tokens)).toEqual(["templates/hpa.yaml"]);
  });

  test("currency: latest, behind, app-current (files or images only), templates-behind", () => {
    const images = { version: "v0.99.62", matchesLatestDefaults: true };
    expect(chartCurrency({ behind: false, images, files: null }).state).toBe("latest");
    expect(chartCurrency({ behind: true, images: { version: "v0.99.58", matchesLatestDefaults: false }, files: null }).state).toBe("behind");
    expect(chartCurrency({ behind: true, images: null, files: null }).state).toBe("behind");
    const current = chartCurrency({ behind: true, images, files: { from: files("0.99.58"), to: files("0.99.62"), tokens } });
    expect(current).toEqual({ state: "app-current", images: "v0.99.62", basis: "files", changedFiles: [] });
    expect(isBehind(current)).toBe(false);
    expect(chartCurrency({ behind: true, images, files: null })).toEqual({ state: "app-current", images: "v0.99.62", basis: "images", changedFiles: [] });
    const templates = chartCurrency({ behind: true, images, files: { from: files("0.99.58"), to: files("0.99.62", { "templates/hpa.yaml": "x" }), tokens } });
    expect(templates).toEqual({ state: "templates-behind", images: "v0.99.62", basis: "files", changedFiles: ["templates/hpa.yaml"] });
    expect(isBehind(templates)).toBe(true);
  });

  test("labels", () => {
    expect(appCurrentLabel({ images: "v0.99.62" }, "0.99.58")).toBe("app current via image automation (images v0.99.62) · chart 0.99.58");
    expect(templatesBehindLabel("0.99.58", "0.99.62")).toBe("images current · chart templates behind (0.99.58 → 0.99.62)");
  });
});
