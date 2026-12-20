import { describe, expect, test } from "bun:test";

import { parseHelmLint } from "./helm-lint";

describe("parseHelmLint", () => {
  test("levels, paths, multi-line messages; header and summary dropped", () => {
    const out = `==> Linting chart.tgz
[INFO] Chart.yaml: icon is recommended
[ERROR] values.yaml: - at '/replicas': got string, want integer

[ERROR] templates/: values don't meet the specifications of the schema(s) in the following chart(s):
demo:
- at '/replicas': got string, want integer


[WARNING] templates/deployment.yaml: object name does not conform to Kubernetes naming requirements

Error: 1 chart(s) linted, 1 chart(s) failed
`;
    expect(parseHelmLint(out)).toEqual([
      { severity: "info", path: "Chart.yaml", message: "icon is recommended" },
      { severity: "error", path: "values.yaml", message: "- at '/replicas': got string, want integer" },
      { severity: "error", path: "templates/", message: "values don't meet the specifications of the schema(s) in the following chart(s):\ndemo:\n- at '/replicas': got string, want integer" },
      { severity: "warning", path: "templates/deployment.yaml", message: "object name does not conform to Kubernetes naming requirements" },
    ]);
  });

  test("helm 4's stderr warnings become warnings", () => {
    expect(parseHelmLint("1 chart(s) linted, 0 chart(s) failed\n", 'level=WARN msg="missing required value" message="need image.tag"\nlevel=INFO msg="other"\n')).toEqual([{ severity: "warning", path: "templates/", message: "missing required value: need image.tag" }]);
  });

  test("a clean chart has no messages; a message without a path keeps its text", () => {
    expect(parseHelmLint("==> Linting chart.tgz\n\n1 chart(s) linted, 0 chart(s) failed\n")).toEqual([]);
    expect(parseHelmLint("[ERROR] unable to load chart\n")).toEqual([{ severity: "error", path: "", message: "unable to load chart" }]);
  });
});
