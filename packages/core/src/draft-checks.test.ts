import { describe, expect, test } from "bun:test";

import { pointerToPath, renderedDocuments, valuesLine } from "./draft-checks";

const rendered = `---
# Source: web/templates/service.yaml
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  ports: [{ port: 80 }]
---
# Source: web/templates/secret.yaml
apiVersion: v1
kind: Secret
metadata:
  name: web-creds
stringData:
  password: hunter2
---
# Source: web/templates/rbac.yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: web-reader
---
# Source: web/templates/empty.yaml
`;

describe("renderedDocuments", () => {
  test("one entry per object, with its template; namespaces resolved; Secrets redacted", () => {
    const docs = renderedDocuments(rendered, "shop");
    expect(docs.map((d) => [d.kind, d.name, d.namespace, d.source])).toEqual([
      ["Service", "web", "shop", "web/templates/service.yaml"],
      ["Secret", "web-creds", "shop", "web/templates/secret.yaml"],
      ["ClusterRole", "web-reader", null, "web/templates/rbac.yaml"],
    ]);
    const secret = docs[1]!;
    expect(secret.redacted).toBe(true);
    expect(secret.yaml).not.toContain("hunter2");
    expect(secret.yaml).toContain("password: sha256:");
    expect(docs[0]!.yaml).toContain("kind: Service");
  });

  test("Lists are expanded", () => {
    const docs = renderedDocuments("kind: List\napiVersion: v1\nitems:\n  - { apiVersion: v1, kind: ConfigMap, metadata: { name: a } }\n  - { apiVersion: v1, kind: ConfigMap, metadata: { name: b } }\n", "ns");
    expect(docs.map((d) => d.name)).toEqual(["a", "b"]);
  });
});

describe("schema error positions", () => {
  const values = "image:\n  repository: nginx\n  tag: 1.27\nports:\n  - name: http\n    port: \"80\"\n";
  test("pointerToPath", () => {
    expect(pointerToPath("/image/tag")).toBe("image.tag");
    expect(pointerToPath("/ports/0/port")).toBe("ports[0].port");
    expect(pointerToPath("")).toBe("(root)");
    expect(pointerToPath("/a~1b")).toBe("a/b");
  });
  test("valuesLine: the key's line, or the deepest existing parent", () => {
    expect(valuesLine(values, "/image/tag")).toBe(3);
    expect(valuesLine(values, "/ports/0/port")).toBe(6);
    expect(valuesLine(values, "/image/pullPolicy")).toBe(1);
    expect(valuesLine(values, "")).toBeNull();
    expect(valuesLine("a: [", "/a")).toBeNull();
  });
});
