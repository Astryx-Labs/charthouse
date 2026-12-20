import { describe, expect, test } from "bun:test";

import { createTarGzip } from "nanotar";

import { LIMITS, gunzipLimited, readChartArchive } from "./archive";
import { DomainError } from "./errors";

const crdYaml = (plural: string, group: string, kind: string) => `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: ${plural}.${group} }
spec:
  group: ${group}
  scope: Namespaced
  names: { kind: ${kind}, plural: ${plural} }
  versions: [{ name: v1, served: true, storage: true }]
`;
const crd = crdYaml("widgets", "example.com", "Widget");

async function pack(files: Record<string, string | Uint8Array>): Promise<Uint8Array> {
  return createTarGzip(Object.entries(files).map(([name, data]) => ({ name, data })));
}

const chartYaml = (name: string, version: string, extra = "") => `apiVersion: v2\nname: ${name}\nversion: ${version}\n${extra}`;

describe("readChartArchive", () => {
  test("reads a packaged chart: metadata, values, files, CRDs", async () => {
    const bytes = await pack({
      "widget/Chart.yaml": chartYaml("widget", "0.3.0", 'appVersion: "2.1.0"\n'),
      "widget/values.yaml": "replicas: 2 # keep comments\n",
      "widget/templates/deployment.yaml": "kind: Deployment\n",
      "widget/templates/_helpers.tpl": "{{- define \"x\" -}}{{- end -}}\n",
      "widget/crds/widgets.yaml": crd,
    });
    const a = await readChartArchive(bytes);
    expect(a.chart).toMatchObject({ name: "widget", version: "0.3.0", appVersion: "2.1.0" });
    expect(a.valuesYaml).toContain("# keep comments");
    expect(a.files.map((f) => [f.path, f.role])).toEqual([
      ["crds/widgets.yaml", "crd"],
      ["templates/_helpers.tpl", "helper"],
      ["templates/deployment.yaml", "template"],
    ]);
    expect(a.crds.map((c) => [c.name, c.subchart])).toEqual([["widgets.example.com", null]]);
    expect(a.subcharts).toEqual([]);
    expect(a.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.problems).toEqual([]);
  });

  test("reads packaged and unpacked subcharts, nested, with their CRDs and conditions", async () => {
    // charts/operator-1.2.0.tgz itself packages charts/crds-0.1.0.tgz.
    const crdsChart = await pack({
      "crds/Chart.yaml": chartYaml("crds", "0.1.0"),
      "crds/crds/gadgets.yaml": crdYaml("gadgets", "example.com", "Gadget"),
    });
    const operator = await pack({
      "operator/Chart.yaml": chartYaml("operator", "1.2.0", "dependencies:\n  - { name: crds, version: 0.1.0, condition: crds.enabled }\n"),
      "operator/values.yaml": "image: op\n",
      "operator/templates/deployment.yaml": "kind: Deployment\n",
      "operator/crds/sprockets.yaml": crdYaml("sprockets", "example.com", "Sprocket"),
      "operator/charts/crds-0.1.0.tgz": crdsChart,
    });
    const bytes = await pack({
      "app/Chart.yaml": chartYaml(
        "app",
        "2.0.0",
        "dependencies:\n  - { name: operator, version: 1.2.0, condition: operator.enabled }\n  - { name: redis, version: 18.0.0 }\n",
      ),
      "app/templates/service.yaml": "kind: Service\n",
      "app/charts/operator-1.2.0.tgz": operator,
      "app/charts/redis/Chart.yaml": chartYaml("redis", "18.0.0", 'appVersion: "7.2"\n'),
      "app/charts/redis/templates/statefulset.yaml": "kind: StatefulSet\n",
    });

    const a = await readChartArchive(bytes);
    expect(a.problems).toEqual([]);
    expect(a.crds.map((c) => [c.name, c.subchart]).sort()).toEqual([
      ["gadgets.example.com", "operator/crds"],
      ["sprockets.example.com", "operator"],
    ]);

    const operatorInfo = a.subcharts.find((s) => s.name === "operator")!;
    expect(operatorInfo).toMatchObject({ version: "1.2.0", path: "charts/operator-1.2.0.tgz", packaged: true, condition: "operator.enabled", crdCount: 2 });
    expect(operatorInfo.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(operatorInfo.subcharts).toEqual([
      expect.objectContaining({ name: "crds", version: "0.1.0", packaged: true, condition: "crds.enabled", crdCount: 1 }),
    ]);
    expect(a.subcharts.find((s) => s.name === "redis")).toMatchObject({ version: "18.0.0", appVersion: "7.2", path: "charts/redis", packaged: false, digest: null, condition: null });

    const paths = a.files.map((f) => f.path);
    expect(paths).toContain("charts/operator/Chart.yaml");
    expect(paths).toContain("charts/operator/values.yaml");
    expect(paths).toContain("charts/operator/crds/sprockets.yaml");
    expect(paths).toContain("charts/operator/charts/crds/crds/gadgets.yaml");
    expect(paths).toContain("charts/redis/templates/statefulset.yaml");
    expect(paths).not.toContain("charts/operator-1.2.0.tgz");
  });

  test("extracts CRDs from templates/ (flagged templated); crds/ wins when both ship one", async () => {
    const templated = `{{- if .Values.crds.enabled }}\n${crdYaml("gadgets", "example.com", "Gadget").replace("metadata: { name: gadgets.example.com }", "metadata:\n  name: gadgets.example.com\n  labels:\n    app: {{ .Release.Name }}")}{{- end }}\n`;
    const a = await readChartArchive(
      await pack({
        "app/Chart.yaml": chartYaml("app", "1.0.0"),
        "app/crds/widgets.yaml": crd,
        "app/templates/crds/gadgets.yaml": templated,
        "app/templates/crds/widgets.yaml": `{{- if .Values.crds.enabled }}\n${crd}{{- end }}\n`,
        "app/templates/deployment.yaml": "kind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n",
      }),
    );
    expect(a.problems).toEqual([]);
    expect(a.crds.map((c) => [c.name, c.templated]).sort()).toEqual([
      ["gadgets.example.com", true],
      ["widgets.example.com", false],
    ]);
  });

  test("a CRD shipped by the chart and a subchart is tracked once, from the chart", async () => {
    const sub = await pack({ "sub/Chart.yaml": chartYaml("sub", "1.0.0"), "sub/crds/w.yaml": crd });
    const a = await readChartArchive(await pack({ "app/Chart.yaml": chartYaml("app", "1.0.0"), "app/crds/w.yaml": crd, "app/charts/sub-1.0.0.tgz": sub }));
    expect(a.crds.map((c) => [c.name, c.subchart])).toEqual([["widgets.example.com", null]]);
    expect(a.problems.map((p) => p.field)).toEqual(["widgets.example.com"]);
  });

  test("a broken packaged subchart is a problem, not a failed import", async () => {
    const a = await readChartArchive(await pack({ "app/Chart.yaml": chartYaml("app", "1.0.0"), "app/charts/redis-18.0.0.tgz": "not gzip" }));
    expect(a.subcharts).toEqual([]);
    expect(a.problems).toEqual([expect.objectContaining({ field: "charts/redis-18.0.0.tgz" })]);
  });

  test("ignores macOS metadata files (AppleDouble ._*, .DS_Store, __MACOSX/)", async () => {
    const sub = await pack({ "sub/Chart.yaml": chartYaml("sub", "1.0.0"), "sub/._Chart.yaml": "\u0000\u0005\u0016\u0007" });
    const a = await readChartArchive(
      await pack({
        "._app": "\u0000\u0005\u0016\u0007",
        "app/Chart.yaml": chartYaml("app", "1.0.0"),
        "app/._Chart.yaml": "\u0000\u0005\u0016\u0007",
        "app/.DS_Store": "x",
        "app/charts/._sub-1.0.0.tgz": "\u0000\u0005\u0016\u0007",
        "app/charts/sub-1.0.0.tgz": sub,
        "__MACOSX/app/._values.yaml": "x",
      }),
    );
    expect(a.problems).toEqual([]);
    expect(a.subcharts.map((s) => s.name)).toEqual(["sub"]);
    expect(a.files.map((f) => f.path)).toEqual(["charts/sub/Chart.yaml"]);
  });

  test("rejects an archive without Chart.yaml", async () => {
    const bytes = await pack({ "widget/values.yaml": "a: 1\n" });
    expect(readChartArchive(bytes)).rejects.toBeInstanceOf(DomainError);
  });

  test("rejects garbage", async () => {
    expect(readChartArchive(new TextEncoder().encode("not a tarball"))).rejects.toBeInstanceOf(DomainError);
  });
});

describe("gunzipLimited", () => {
  test("stops at the limit instead of expanding a gzip bomb", async () => {
    const bomb = Bun.gzipSync(new Uint8Array(LIMITS.maxTotalBytes + 1024));
    expect(bomb.byteLength).toBeLessThan(100_000);
    expect(gunzipLimited(bomb, LIMITS.maxTotalBytes)).rejects.toThrow(/expands past/);
  });

  test("returns the data under the limit", async () => {
    const data = new TextEncoder().encode("hello charts");
    expect(new TextDecoder().decode(await gunzipLimited(Bun.gzipSync(data), 1024))).toBe("hello charts");
  });
});
