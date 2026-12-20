#!/usr/bin/env bun
/**
 * A deterministic stand-in for `helm template` and `helm lint` (tests only; real helm is never downloaded here).
 * Emits manifests derived from its arguments and values, so tests are hermetic:
 *
 *   values.mode: sleep   start a child `sleep`, write its pid to values.pidFile, then hang (timeout tests)
 *                flood   write output forever (output cap tests)
 *                fail    print a template error and exit 1
 *   lint:        prints [INFO] args=<argv JSON> and env=<keys JSON>; values.lint: "error" adds an [ERROR] over two
 *                lines (exit 1), "warning" a [WARNING]; mode sleep/flood/fail behave as above
 *   (settings may sit under a top-level `fake:` key, beside a real chart's values)
 *   otherwise: a ConfigMap `<release>-probe` (argv, env keys, cwd; `probe: false` leaves it out), a Deployment `<release>` (image,
 *   replicas, env from values), and optional objects: legacyIngress, certificate, secret (stringData), extra[].
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { parse, stringify } from "yaml";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (args[0] !== "template" && args[0] !== "lint") {
  console.error(`fake helm: unsupported command ${args[0]}`);
  process.exit(64);
}
const lint = args[0] === "lint";
const release = lint ? "lint" : args[1]!;
const chart = lint ? args[1]! : args[2]!;
const namespace = flag("--namespace") ?? "default";
const valuesPath = flag("--values");
if (!existsSync(chart) || !valuesPath) {
  console.error("Error: chart or values missing");
  process.exit(2);
}
const root = (parse(readFileSync(valuesPath, "utf8")) ?? {}) as Record<string, any>;
// Real charts' values (e.g. an authored chart's image map) sit beside ours: tests put fake settings under `fake:`.
const values = (root.fake ?? root) as Record<string, any>;

if (values.mode === "sleep") {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  if (values.pidFile) writeFileSync(values.pidFile, String(child.pid));
  setInterval(() => {}, 1000);
} else if (values.mode === "flood") {
  const line = "# " + "x".repeat(1022) + "\n";
  const pump = () => {
    while (process.stdout.write(line)) {}
    process.stdout.once("drain", pump);
  };
  pump();
} else if (values.mode === "fail") {
  console.error(`Error: template: ${release}/templates/deployment.yaml:3:4: executing "boom" at <.Values.missing>: nil pointer`);
  process.exit(1);
} else if (lint) {
  const lines = ["==> Linting chart.tgz", `[INFO] Chart.yaml: args=${JSON.stringify(args)}`, `[INFO] Chart.yaml: env=${JSON.stringify(Object.keys(process.env).sort())} cwd=${process.cwd()}`];
  if (values.lint === "warning") lines.push("[WARNING] templates/deployment.yaml: object name does not conform to Kubernetes naming requirements");
  if (values.lint === "error") lines.push("[ERROR] templates/: template: x/templates/deployment.yaml:3:4: executing \"x\" at <.Values.missing>:", "nil pointer evaluating interface {}.x");
  lines.push("", values.lint === "error" ? "Error: 1 chart(s) linted, 1 chart(s) failed" : "1 chart(s) linted, 0 chart(s) failed");
  process.stdout.write(lines.join("\n") + "\n");
  process.exit(values.lint === "error" ? 1 : 0);
} else {
  const docs: unknown[] = [
    values.probe === false ? null : {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: `${release}-probe`, labels: { "helm.sh/chart": `fake-${values.chartVersion ?? "0.1.0"}` } },
      data: { args: JSON.stringify(args), env: JSON.stringify(Object.keys(process.env).sort()), cwd: process.cwd(), kubeVersion: flag("--kube-version") ?? "" },
    },
    {
      apiVersion: values.deploymentApi ?? "apps/v1",
      kind: "Deployment",
      metadata: {
        name: release,
        namespace,
        labels: { "helm.sh/chart": `fake-${values.chartVersion ?? "0.1.0"}`, "app.kubernetes.io/version": values.appVersion ?? "1.0.0" },
        annotations: values.checksum ? { "checksum/config": values.checksum } : undefined,
      },
      spec: {
        replicas: values.replicas ?? 1,
        template: {
          spec: {
            containers: [
              ...(values.sidecar ? [{ name: "sidecar", image: values.sidecar }] : []),
              { name: "app", image: values.image ?? "nginx:1", env: Object.entries(values.env ?? {}).map(([name, value]) => ({ name, value: String(value) })) },
            ],
          },
        },
      },
    },
  ];
  if (values.legacyIngress) docs.push({ apiVersion: "extensions/v1beta1", kind: "Ingress", metadata: { name: release } });
  if (values.certificate) docs.push({ apiVersion: "cert-manager.io/v1", kind: "Certificate", metadata: { name: `${release}-tls` }, spec: { secretName: `${release}-tls` } });
  if (values.secret) docs.push({ apiVersion: "v1", kind: "Secret", metadata: { name: `${release}-secret` }, stringData: values.secret });
  for (const x of values.extra ?? []) docs.push({ apiVersion: x.apiVersion, kind: x.kind, metadata: { name: x.name, ...(x.namespace ? { namespace: x.namespace } : {}) } });
  process.stdout.write(docs.filter(Boolean).map((d) => `---\n# Source: fake/templates/x.yaml\n${stringify(d)}`).join(""));
}
