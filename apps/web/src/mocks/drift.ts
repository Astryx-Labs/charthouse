import type { Contract, DriftDetail, DriftRow, DriftSettingsView } from "@charthouse/contracts";
import { haystack, runListFilter } from "@charthouse/core/list-filter";
import { DRIFT } from "@charthouse/core/list-pages";
import { BUILTIN_IGNORE_RULES } from "@charthouse/core/release-drift";
import { ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";

import { clusters } from "./fixtures";
import { or } from "./lists";

/*
 * Release drift for mock mode (MOCK_API=1): one row per kind across the three sample clusters, so the Drift page,
 * its tiles, filters and Review panel render. Writes say they need the real API.
 */

const [prod, staging, homelab] = clusters as [(typeof clusters)[number], (typeof clusters)[number], (typeof clusters)[number]];
const at = (h: number) => new Date(Date.UTC(2026, 11, 3, 12) - h * 3_600_000).toISOString();
const OPEN = { allowed: true, reason: null };

const row = (c: (typeof clusters)[number], ns: string, name: string, over: Partial<DriftRow>): DriftRow => ({
  key: `${c.id}|${ns}|${name}`,
  subject: "release",
  clusterId: c.id,
  cluster: c.name,
  environment: c.environment,
  driver: c.driver,
  namespace: ns,
  name,
  chart: name,
  kinds: [],
  severity: "warning",
  findings: [],
  delivered: { version: "1.0.0", valuesFingerprint: "3fa9c2e1", revision: 4, rolloutRef: "R-1042", at: at(72), accepted: false },
  live: { version: "1.0.0", valuesFingerprint: null, revision: 4, status: "deployed" },
  since: at(5),
  snoozed: null,
  tracked: false,
  restoreRef: null,
  needsNewerAgent: ["values", "objects", "flux"],
  actions: { restore: OPEN, accept: OPEN, snooze: OPEN },
  ...over,
});

export const DRIFT_ROWS: DriftRow[] = [
  row(prod, "ingress-nginx", "ingress-nginx", {
    chart: "ingress-nginx",
    kinds: ["version"],
    severity: "breaking",
    findings: [{ kind: "version", severity: "breaking", title: "Version moved", detail: "Runs 4.12.1; Charthouse delivered 4.11.3 and never delivered 4.12.1 here." }],
    delivered: { version: "4.11.3", valuesFingerprint: "3fa9c2e1", revision: 7, rolloutRef: "R-1042", at: at(240), accepted: false },
    live: { version: "4.12.1", valuesFingerprint: null, revision: 9, status: "deployed" },
    since: at(30),
  }),
  row(prod, "billing", "billing-api", {
    kinds: ["outside"],
    findings: [{ kind: "outside", severity: "warning", title: "Changed outside Charthouse", detail: "Helm revision 6 was deployed with no Charthouse rollout behind it (same chart version). A values change or a manual upgrade; a newer agent can tell which." }],
    delivered: { version: "0.99.61", valuesFingerprint: null, revision: 5, rolloutRef: "R-1051", at: at(100), accepted: false },
    live: { version: "0.99.61", valuesFingerprint: null, revision: 6, status: "deployed" },
  }),
  row(staging, "cert-manager", "cert-manager", {
    chart: "cert-manager",
    kinds: ["paused"],
    severity: "notice",
    needsNewerAgent: ["values", "objects"],
    findings: [{ kind: "paused", severity: "notice", title: "Out of sync", detail: "Argo CD auto-sync is off and the Application is OutOfSync: changes are waiting." }],
    delivered: { version: "1.16.2", valuesFingerprint: null, revision: 3, rolloutRef: "R-1038", at: at(300), accepted: false },
    live: { version: "1.16.2", valuesFingerprint: null, revision: 3, status: "deployed" },
    since: at(48),
  }),
  row(prod, "web", "vara-web", {
    kinds: ["git"],
    needsNewerAgent: ["values", "objects", "flux"],
    findings: [{ kind: "git", severity: "warning", title: "Edited in Git", detail: "clusters/prod-use1-a/vara-web/helmrelease.yaml no longer matches what Charthouse wrote." }],
    actions: { restore: { allowed: false, reason: "Needs Operator (or Approver, Admin, Owner) on prod-use1-a" }, accept: { allowed: false, reason: "Needs Operator (or Approver, Admin, Owner) on prod-use1-a" }, snooze: { allowed: false, reason: "Needs Operator (or Approver, Admin, Owner) on prod-use1-a" } },
  }),
  row(homelab, "monitoring", "kube-prometheus-stack", {
    kinds: ["values", "objects"],
    needsNewerAgent: [],
    findings: [
      { kind: "values", severity: "warning", title: "Values changed", detail: "The values fingerprint differs from the one recorded at delivery, with no Charthouse rollout behind it." },
      { kind: "objects", severity: "warning", title: "Objects edited", detail: "1 live object differs from the release manifest: Deployment/kube-prometheus-stack-operator." },
    ],
    delivered: { version: "66.2.1", valuesFingerprint: "8d01b7aa", revision: 2, rolloutRef: "R-1012", at: at(500), accepted: false },
    live: { version: "66.2.1", valuesFingerprint: "c44e09f3", revision: 3, status: "deployed" },
    snoozed: { until: "2026-12-20T00:00:00.000Z", reason: "Load test this week", by: "Ann" },
  }),
  {
    ...row(prod, "", "certificaterequests.cert-manager.io", {}),
    key: `${prod.id}|crd|certificaterequests.cert-manager.io`,
    subject: "crd",
    namespace: null,
    chart: "cert-manager",
    kinds: ["crd"],
    severity: "notice",
    findings: [{ kind: "crd", severity: "notice", title: "CRD behind", detail: "The live spec matches an older revision than cert-manager 1.16.2 ships: Helm skipped the CRD upgrade." }],
    delivered: { version: "1.16.2", valuesFingerprint: null, revision: null, rolloutRef: null, at: null, accepted: false },
    live: null,
    needsNewerAgent: [],
    actions: { restore: { allowed: false, reason: "CRD drift is handled from the CRD's page" }, accept: { allowed: false, reason: "CRD drift is handled from the CRD's page" }, snooze: { allowed: false, reason: "CRD drift is handled from the CRD's page" } },
  },
];

const detail = (r: DriftRow): DriftDetail => ({
  ...r,
  objects: r.kinds.includes("objects") ? [{ kind: "Deployment", namespace: r.namespace, name: `${r.name}-operator`, fieldPaths: ["spec.template.spec.containers[name=operator].args", "spec.template.spec.containers[name=operator].resources.limits.memory"] }] : [],
  objectsTruncated: false,
  gitPaths: r.kinds.includes("git") ? [`clusters/${r.cluster}/${r.name}/helmrelease.yaml`] : [],
  gitCheckedAt: r.kinds.includes("git") ? at(1) : null,
  timeline: [
    { at: r.since, source: "agent", tone: r.severity === "breaking" ? "breaking" : "warning", message: `Drift found: ${r.findings.map((f) => f.title).join("; ")}` },
    ...(r.live && r.delivered && r.live.revision !== r.delivered.revision ? [{ at: at(6), source: "helm" as const, tone: "warning" as const, message: `Helm revision ${r.live.revision} deployed (${r.live.version}, deployed) with no Charthouse rollout behind it` }] : []),
    { at: r.delivered?.at ?? at(400), source: "delivery", tone: "safe", message: `Charthouse delivered ${r.delivered?.version} (${r.delivered?.rolloutRef}), Helm revision ${r.delivered?.revision}` },
  ],
  approvers: `A restore is a rollout: it waits for an approval from an Approver, Admin, Owner on ${r.cluster}${r.driver === "flux" || r.driver === "argocd" ? ", then opens a pull request; merging it is the deploy" : ", then the agent applies a signed command"}.`,
  acceptNote: `Accepting records the live state (${r.live?.version}, Helm revision ${r.live?.revision}) as what Charthouse delivered. Charthouse never sees release values, so it can't copy them: the next rollout still delivers the values in its values layers unless you update them.`,
  restoreNote: `Plans a rollout back to ${r.delivered?.version} with the values layers Charthouse delivers. It overwrites the changes made outside Charthouse; Helm keeps the out-of-band revisions in its history.`,
});

const settings = (scope: DriftSettingsView["scope"]): DriftSettingsView => ({
  scope,
  enabled: true,
  compareObjects: true,
  response: "notify",
  from: { enabled: "default", compareObjects: "default", response: "default" },
  own: { enabled: null, compareObjects: null, response: null },
  rules: BUILTIN_IGNORE_RULES.map((r) => ({ id: r.id, kind: r.kind ?? null, path: r.path, namespace: r.namespace ?? null, label: r.label ?? null, note: r.note ?? null, source: "builtin" as const })),
  canChange: OPEN,
});

const needsApi = async (): Promise<never> => {
  throw new ORPCError("FORBIDDEN", { status: 403, message: "Drift actions need the API (not available with MOCK_API=1)" });
};

export function driftMock(): ContractRouterClient<Contract>["drift"] {
  return {
    list: async (input) => {
      const filter = or(input?.filter);
      const includeSnoozed = !!filter.facets.snoozed?.values.length;
      const { snoozed: _s, ...facets } = filter.facets;
      const listed = runListFilter(
        includeSnoozed ? DRIFT_ROWS : DRIFT_ROWS.filter((r) => !r.snoozed),
        DRIFT,
        {
          text: (r) => haystack(r.name, r.namespace, r.chart, r.cluster, r.environment),
          facets: { kind: (r) => r.kinds, severity: (r) => r.severity, driver: (r) => r.driver, environment: (r) => r.environment, cluster: (r) => r.clusterId },
          labels: { cluster: (id) => clusters.find((c) => c.id === id)?.name },
        },
        { ...filter, facets },
      );
      const live = DRIFT_ROWS.filter((r) => !r.snoozed);
      const n = (k: DriftRow["kinds"][number]) => live.filter((r) => r.kinds.includes(k)).length;
      return {
        items: listed.rows,
        matching: listed.matching,
        total: DRIFT_ROWS.length,
        tiles: { version: n("version"), values: n("values"), outside: n("outside"), git: n("git"), objects: n("objects"), paused: n("paused"), crd: n("crd"), snoozed: DRIFT_ROWS.length - live.length },
        facets: listed.facets,
        groups: listed.groups,
      };
    },
    get: async (input) => {
      const r = DRIFT_ROWS.find((x) => x.clusterId === input.clusterId && x.namespace === input.namespace && x.name === input.name);
      if (!r) throw new ORPCError("NOT_FOUND", { status: 404, message: "Drift not found" });
      return detail(r);
    },
    counts: async () => {
      const live = DRIFT_ROWS.filter((r) => !r.snoozed);
      return { total: live.length, breaking: live.filter((r) => r.severity === "breaking").length };
    },
    restore: needsApi,
    accept: needsApi,
    snooze: needsApi,
    settings: async (input) => {
      if (input.kind === "environment") return settings({ kind: "environment", environment: input.environment });
      const c = clusters.find((x) => x.id === input.clusterId);
      if (!c) throw new ORPCError("NOT_FOUND", { status: 404, message: "Cluster not found" });
      return settings({ kind: "cluster", clusterId: c.id, name: c.name, environment: c.environment });
    },
    updateSettings: needsApi,
  };
}
