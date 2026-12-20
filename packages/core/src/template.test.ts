import { describe, expect, test } from "bun:test";

import { TEMPLATE_PLACEHOLDER, extractTemplatedCrds, stripHelmTemplate } from "./template";

// Shaped like cert-manager's templates/crd-*.yaml.
const certificates = `{{- if or .Values.crds.enabled .Values.installCRDs }}
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: "certificates.cert-manager.io"
  {{- if .Values.crds.keep }}
  annotations:
    helm.sh/resource-policy: keep
  {{- end }}
  labels:
    app: {{ include "cert-manager.crd-name" . }}
    app.kubernetes.io/name: '{{ include "cert-manager.name" . }}'
    {{- include "labels" . | nindent 4 }}
spec:
  group: cert-manager.io
  names:
    kind: Certificate
    plural: certificates
  scope: Namespaced
  versions:
    - name: v1
      served: true
      storage: true
      schema:
        openAPIV3Schema:
          type: object
          properties:
            spec:
              type: object
              properties:
                duration:
                  type: string
{{- end }}
`;

describe("stripHelmTemplate", () => {
  test("drops action-only lines and replaces inline expressions", () => {
    const out = stripHelmTemplate(certificates);
    expect(out).not.toContain("{{");
    expect(out).toContain(`app: ${TEMPLATE_PLACEHOLDER}`);
    expect(out).toContain(`app.kubernetes.io/name: '${TEMPLATE_PLACEHOLDER}'`);
    expect(out).toContain("helm.sh/resource-policy: keep");
  });

  test("handles comments and actions split across lines", () => {
    const out = stripHelmTemplate('{{/* a\ncomment */}}\na: 1\n{{- include "x"\n  (dict "a" 1) | nindent 2 }}\nb: 2\n');
    expect(out.trim().split("\n")).toEqual(["a: 1", "b: 2"]);
  });
});

describe("extractTemplatedCrds", () => {
  test("finds a CRD wrapped in a values condition", () => {
    const { crds, errors } = extractTemplatedCrds(certificates);
    expect(errors).toEqual([]);
    expect(crds.map((c) => [c.name, c.kind, c.scope])).toEqual([["certificates.cert-manager.io", "Certificate", "Namespaced"]]);
    expect(crds[0]!.versions[0]!.schema?.openAPIV3Schema?.properties?.spec?.properties?.duration).toEqual({ type: "string" });
  });

  test("ignores other kinds in the same file, even if their stripped YAML is broken", () => {
    const src = `${certificates}---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: {{ .Release.Name }}\ndata:\n{{ toYaml .Values.data | indent 2 }}\n  : broken\n`;
    expect(extractTemplatedCrds(src).crds.map((c) => c.name)).toEqual(["certificates.cert-manager.io"]);
  });

  test("skips CRDs whose identity is templated instead of guessing", () => {
    const src = `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: widgets.{{ .Values.group }}
spec:
  group: {{ .Values.group }}
  names: { kind: Widget, plural: widgets }
  scope: Namespaced
  versions: [{ name: v1, served: true, storage: true }]
`;
    const { crds, errors } = extractTemplatedCrds(src);
    expect(crds).toEqual([]);
    expect(errors[0]).toContain("templated; skipped");
  });

  test("files without a CRD are skipped cheaply", () => {
    expect(extractTemplatedCrds("kind: Deployment\n{{ broken")).toEqual({ crds: [], errors: [] });
  });
});
