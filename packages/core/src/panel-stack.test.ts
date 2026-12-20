import { describe, expect, test } from "bun:test";

import {
  chartPanel,
  clusterPanel,
  crdPanel,
  decodePanelEntry,
  findingPanel,
  imagePanel,
  issuePanel,
  MAX_PANEL_DEPTH,
  misconfigPanel,
  parseChartPanelId,
  parseClusterPanelId,
  parseCrdPanelId,
  parseFindingPanelId,
  parseIssuePanelId,
  parsePanelStack,
  parsePromotePanelId,
  parseReleasePanelId,
  parseRolloutPanelId,
  popPanel,
  promotePanel,
  pushPanel,
  releasePanel,
  rolloutPanel,
  withPanelStack,
} from "./panel-stack";

const CLUSTER = "00000000-0000-4000-8000-000000000601";

describe("panel stack in the URL", () => {
  test("round-trips a stack and keeps other parameters", () => {
    const stack = [findingPanel("CVE-2026-31337"), releasePanel({ clusterId: CLUSTER, managedBy: "flux", namespace: "ingress", name: "nginx" })];
    const q = withPanelStack("?tab=releases&panel=old:x", stack);
    expect(q).toBe(`?tab=releases&panel=cve%3ACVE-2026-31337&panel=release%3A${CLUSTER}%2Fflux%3Aingress%2Fnginx`);
    expect(parsePanelStack(q)).toEqual(stack);
    expect(new URLSearchParams(q).get("tab")).toBe("releases");
  });

  test("an empty stack removes the parameter", () => {
    expect(withPanelStack("?panel=cve:CVE-1", [])).toBe("");
    expect(withPanelStack("tab=crds&panel=cve:CVE-1", [])).toBe("?tab=crds");
  });

  test("drops malformed and unknown entries", () => {
    expect(decodePanelEntry("nokind")).toBeNull();
    expect(decodePanelEntry(":id")).toBeNull();
    expect(decodePanelEntry("Bad Kind:x")).toBeNull();
    expect(decodePanelEntry("cve:")).toBeNull();
    expect(parsePanelStack("panel=cve:CVE-2026-1&panel=evil&panel=other:x", ["cve", "release"])).toEqual([{ kind: "cve", id: "CVE-2026-1" }]);
  });

  test("ids may contain colons and slashes", () => {
    expect(decodePanelEntry("release:a/flux:ns/name")).toEqual({ kind: "release", id: "a/flux:ns/name" });
  });

  test("push, pop and the depth cap", () => {
    const a = findingPanel("CVE-2026-1");
    expect(pushPanel([a], a)).toEqual([a]);
    let s: ReturnType<typeof pushPanel> = [];
    for (let i = 0; i < MAX_PANEL_DEPTH + 2; i++) s = pushPanel(s, findingPanel(`CVE-2026-${1000 + i}`));
    expect(s).toHaveLength(MAX_PANEL_DEPTH);
    expect(s[s.length - 1]!.id).toBe(`CVE-2026-${1000 + MAX_PANEL_DEPTH + 1}`);
    expect(popPanel(s)).toHaveLength(MAX_PANEL_DEPTH - 1);
    expect(popPanel([])).toEqual([]);
    const long = Array.from({ length: 8 }, (_, i) => `panel=cve:CVE-2026-${1000 + i}`).join("&");
    expect(parsePanelStack(long).map((e) => e.id)[0]).toBe("CVE-2026-1003");
  });
});

describe("panel ids", () => {
  test("release ids", () => {
    const ref = { clusterId: CLUSTER, managedBy: "argocd" as const, namespace: "apps", name: "web" };
    expect(parseReleasePanelId(releasePanel(ref).id)).toEqual(ref);
    expect(parseReleasePanelId("not-a-uuid/flux:a/b")).toBeNull();
    expect(parseReleasePanelId(`${CLUSTER}/kubectl:a/b`)).toBeNull();
    expect(parseReleasePanelId(`${CLUSTER}/flux:a/b/c`)).toBeNull();
  });

  test("finding ids", () => {
    expect(parseFindingPanelId("CVE-2026-31337")).toBe("CVE-2026-31337");
    expect(parseFindingPanelId("GHSA-xxxx-yyyy-zzzz")).toBe("GHSA-xxxx-yyyy-zzzz");
    expect(parseFindingPanelId("<script>")).toBeNull();
    expect(parseFindingPanelId("")).toBeNull();
  });

  test("cluster and promote ids", () => {
    expect(clusterPanel(CLUSTER)).toEqual({ kind: "cluster", id: CLUSTER });
    expect(parseClusterPanelId(CLUSTER)).toBe(CLUSTER);
    expect(parseClusterPanelId("prod")).toBeNull();
    const ref = { chartId: CLUSTER, chartVersionId: CLUSTER, environment: "prod-eu" };
    expect(parsePromotePanelId(promotePanel(ref).id)).toEqual(ref);
    expect(parsePromotePanelId(`${CLUSTER}/${CLUSTER}/Prod`)).toBeNull();
    expect(parsePromotePanelId(`${CLUSTER}/${CLUSTER}/prod/x`)).toBeNull();
    expect(parsePromotePanelId(`${CLUSTER}/nope/prod`)).toBeNull();
  });
});

test("image and misconfiguration panels round-trip (digest ids keep their colon)", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const stack = [imagePanel(digest), misconfigPanel("run-as-root")];
  expect(parsePanelStack(withPanelStack("", stack), ["image", "misconfig"])).toEqual(stack);
  expect(decodePanelEntry(`image:ghcr.io/acme/web:1.0`)).toEqual({ kind: "image", id: "ghcr.io/acme/web:1.0" });
});

describe("chart, CRD, rollout and issue panels", () => {
  test("chart ids are UUIDs", () => {
    expect(chartPanel(CLUSTER)).toEqual({ kind: "chart", id: CLUSTER });
    expect(parseChartPanelId(CLUSTER)).toBe(CLUSTER);
    expect(parseChartPanelId("cert-manager")).toBeNull();
    expect(parseChartPanelId("")).toBeNull();
  });

  test("CRD ids are metadata.names (<plural>.<group>)", () => {
    expect(parseCrdPanelId(crdPanel("certificates.cert-manager.io").id)).toBe("certificates.cert-manager.io");
    expect(parseCrdPanelId("ciliumnetworkpolicies.cilium.io")).toBe("ciliumnetworkpolicies.cilium.io");
    expect(parseCrdPanelId("certificates")).toBeNull();
    expect(parseCrdPanelId("Certificates.cert-manager.io")).toBeNull();
    expect(parseCrdPanelId("a..b")).toBeNull();
    expect(parseCrdPanelId("../etc/passwd")).toBeNull();
    expect(parseCrdPanelId(`${"a".repeat(251)}.io`)).toBeNull();
  });

  test("rollout ids are refs", () => {
    expect(parseRolloutPanelId(rolloutPanel("R-0042").id)).toBe("R-0042");
    expect(parseRolloutPanelId("R-0042/../x")).toBeNull();
    expect(parseRolloutPanelId("R-00000000000000042")).toBeNull();
    expect(parseRolloutPanelId("-R")).toBeNull();
  });

  test("issue ids are issue keys", () => {
    const key = `drift:${CLUSTER}:certificates.cert-manager.io`;
    expect(parseIssuePanelId(issuePanel(key).id)).toBe(key);
    expect(parseIssuePanelId("vuln:CVE-2026-31337")).toBe("vuln:CVE-2026-31337");
    expect(parseIssuePanelId(`policy:${CLUSTER}:skew`)).toBe(`policy:${CLUSTER}:skew`);
    expect(parseIssuePanelId("no-source")).toBeNull();
    expect(parseIssuePanelId("vuln:has space")).toBeNull();
    expect(parseIssuePanelId('vuln:<script>"')).toBeNull();
    expect(parseIssuePanelId(`vuln:${"x".repeat(600)}`)).toBeNull();
  });

  test("they stack in the URL with the panels they open", () => {
    const stack = [chartPanel(CLUSTER), releasePanel({ clusterId: CLUSTER, managedBy: "flux", namespace: "cert-manager", name: "cert-manager" }), findingPanel("CVE-2026-1")];
    expect(parsePanelStack(withPanelStack("?q=cert", stack), ["chart", "release", "cve"])).toEqual(stack);
    const issue = issuePanel(`drift:${CLUSTER}:certificates.cert-manager.io`);
    expect(parsePanelStack(withPanelStack("", [issue]), ["issue"])).toEqual([issue]);
  });
});
