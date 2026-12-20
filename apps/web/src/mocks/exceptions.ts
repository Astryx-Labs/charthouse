import "server-only";

import type { Contract, Exception, ExceptionDetail, MisconfigRollup } from "@charthouse/contracts";
import { DEFAULT_EXCEPTION_POLICY } from "@charthouse/core/exceptions";
import { ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";

import { sampleSignatureException } from "./signatures";

/*
 * Clearly sample data for browsing "accept with a reason" with MOCK_API=1: a sample release ("sample-app") on
 * the fixture prod cluster with a few misconfigurations, some accepted. Writes need the real API.
 */

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const id = (n: number) => `00000000-0000-4000-8000-${(0xe00 + n).toString(16).padStart(12, "0")}`;
const PROD = "00000000-0000-4000-8000-000000000601";
const release = { clusterId: PROD, cluster: "prod-use1-a", managedBy: "flux" as const, namespace: "sample", name: "sample-app", chart: "sample-app", version: "1.2.0" };
const ref = { clusterId: PROD, managedBy: "flux" as const, namespace: "sample", name: "sample-app" };

const needsApi = async (): Promise<never> => {
  throw new ORPCError("FORBIDDEN", { status: 403, message: "Accepting, approving, renewing and revoking need the API (not available with MOCK_API=1)" });
};

const base = {
  severity: null,
  approvedBy: null,
  approvedAt: null,
  soloOwner: false,
  secondApprover: false,
  environment: "prod",
  production: true,
  pendingRenewal: null,
  revokedAt: null,
  revokedBy: null,
  revokeNote: null,
} satisfies Partial<Exception>;

const none = { chart: "sample-app", cluster: { id: PROD, name: "prod-use1-a" }, release: ref, object: null, container: null, image: null, digest: null };

export const sampleExceptions: Exception[] = [
  {
    ...base,
    id: id(1),
    kind: "misconfiguration",
    finding: "run-as-root",
    title: "Runs as root",
    severity: "high",
    scope: "object",
    covers: { ...none, label: "sample-app · Deployment/api · api on prod-use1-a", object: { kind: "Deployment", name: "api", namespace: "sample" }, container: "api" },
    reasonKind: "compensating_control",
    reason: "Sample: the image drops every capability and the namespace enforces restricted PodSecurity.",
    requestedBy: "Sample Owner",
    createdAt: at(-7),
    approvedBy: "Sample Admin",
    approvedAt: at(-6),
    secondApprover: true,
    expiresAt: at(83),
    status: "active",
    matches: 1,
  },
  {
    ...base,
    id: id(2),
    kind: "misconfiguration",
    finding: "privileged",
    title: "Privileged container",
    severity: "critical",
    scope: "chart",
    covers: { ...none, label: "chart sample-agent · every cluster", chart: "sample-agent", cluster: null, release: null },
    reasonKind: "does_not_apply",
    reason: "Sample: the node agent needs host devices to read disk health; there is no unprivileged mode.",
    requestedBy: "Sample Owner",
    createdAt: at(-84),
    approvedBy: "Sample Admin",
    approvedAt: at(-84),
    secondApprover: true,
    environment: null,
    expiresAt: at(6),
    status: "expires_soon",
    matches: 2,
  },
  {
    ...base,
    id: id(3),
    kind: "misconfiguration",
    finding: "host-path",
    title: "Mounts a host path",
    severity: "high",
    scope: "release",
    covers: { ...none, label: "sample-app · every object on prod-use1-a" },
    reasonKind: "accepted_risk",
    reason: "Sample: log shipping reads /var/log until the sidecar migration lands next quarter.",
    requestedBy: "Sample Member",
    createdAt: at(-1),
    secondApprover: true,
    expiresAt: at(41),
    status: "pending_approval",
    matches: 1,
  },
  {
    ...base,
    id: id(4),
    kind: "misconfiguration",
    finding: "no-memory-limit",
    title: "No memory limit",
    severity: "medium",
    scope: "release",
    covers: { ...none, label: "sample-app · every object on prod-use1-a" },
    reasonKind: "false_positive",
    reason: "Sample: limits come from the namespace LimitRange, which the check can't see.",
    requestedBy: "Sample Member",
    createdAt: at(-30),
    expiresAt: at(60),
    status: "fixed",
    matches: 0,
  },
];

const sampleCve: Exception = {
  ...base,
  id: id(5),
  kind: "cve",
  finding: "CVE-2011-3389",
  title: "CVE-2011-3389",
  scope: "image",
  covers: { label: "docker.io/sample/worker image", chart: null, cluster: null, release: null, object: null, container: null, image: "docker.io/sample/worker", digest: null },
  reasonKind: "not_affected",
  reason: "Sample: TLS 1.0 is disabled at the ingress; the library's CBC path is never reached.",
  requestedBy: "Sample Owner",
  createdAt: at(-200),
  environment: null,
  production: false,
  expiresAt: null,
  status: "active",
  matches: null,
};

function detail(e: Exception): ExceptionDetail {
  const history: ExceptionDetail["history"] = [{ kind: "accepted", actor: e.requestedBy, note: e.reason, expiresAt: e.expiresAt, at: e.createdAt }];
  if (e.approvedBy && e.approvedAt) history.push({ kind: "approved", actor: e.approvedBy, note: null, expiresAt: null, at: e.approvedAt });
  return { ...e, history, viewer: { canApprove: e.status === "pending_approval", approveProblem: null, canChange: true } };
}

const occ = (o: { kind: string; name: string; container: string | null; message: string; fix: string; exceptionId: string | null }) => ({
  release,
  object: { apiVersion: "apps/v1", kind: o.kind, name: o.name, namespace: "sample" },
  container: o.container,
  message: o.message,
  fix: o.fix,
  fixIn: "chart" as const,
  exceptionId: o.exceptionId,
});

/** The Misconfigurations page over the sample release: two rules partly accepted, one fully. */
export const sampleMisconfigurations: MisconfigRollup = {
  view: "defaults",
  deployedAvailable: false,
  facets: {},
  groups: null,
  totals: { failingRules: 2, criticalOrHigh: 1, fixableInValues: null, releasesFailing: 1, checked: 1, releases: 1, notImported: { releases: 0, charts: [] }, versionNotImported: 0, notScanned: 0, notRendered: 1, accepted: { exceptions: 2, expiresSoon: 1, findings: 2 } },
  rules: [
    {
      rule: "privileged",
      title: "Privileged container",
      why: "A privileged container has every capability and the host's devices: a compromise is a compromise of the node.",
      severity: "critical",
      releases: 0,
      objects: 0,
      fixIn: null,
      occurrences: [occ({ kind: "DaemonSet", name: "node-probe", container: "probe", message: "Container probe runs privileged", fix: "securityContext.privileged: false", exceptionId: id(2) })],
      accepted: 1,
    },
    {
      rule: "run-as-root",
      title: "Runs as root",
      why: "Without runAsNonRoot (or with runAsUser 0) the container can run as UID 0; if it's compromised, the attacker starts as root inside it.",
      severity: "high",
      releases: 1,
      objects: 1,
      fixIn: "chart",
      occurrences: [
        occ({ kind: "StatefulSet", name: "db", container: "postgres", message: "Container postgres can run as root", fix: "securityContext.runAsNonRoot: true", exceptionId: null }),
        occ({ kind: "Deployment", name: "api", container: "api", message: "Container api can run as root", fix: "securityContext.runAsNonRoot: true", exceptionId: id(1) }),
      ],
      accepted: 1,
    },
    {
      rule: "no-memory-limit",
      title: "No memory limit",
      why: "Without resources.limits.memory one container can use the node's memory and get its neighbours evicted.",
      severity: "medium",
      releases: 1,
      objects: 1,
      fixIn: "chart",
      occurrences: [occ({ kind: "Deployment", name: "worker", container: "worker", message: "Container worker has no memory limit", fix: "resources.limits.memory", exceptionId: null })],
      accepted: 0,
    },
  ],
};

export function exceptionsMock(): ContractRouterClient<Contract>["exceptions"] {
  return {
    list: async (input) => {
      const all = [...sampleExceptions, sampleCve, sampleSignatureException];
      const kind = input?.kind ?? "all";
      const items = all.filter((e) => kind === "all" || e.kind === kind);
      const m = sampleExceptions;
      return {
        items,
        totals: {
          all: all.length,
          misconfiguration: m.length,
          cve: 1,
          signature: 1,
          applying: m.filter((e) => e.status === "active" || e.status === "expires_soon" || e.status === "fixed").length,
          expiresSoon: m.filter((e) => e.status === "expires_soon").length + 1,
          pendingApproval: m.filter((e) => e.status === "pending_approval").length,
        },
        policy: DEFAULT_EXCEPTION_POLICY,
      };
    },
    get: async ({ id: wanted }) => {
      const e = sampleExceptions.find((x) => x.id === wanted);
      if (!e) throw new ORPCError("NOT_FOUND", { status: 404, message: "Acceptance not found" });
      return detail(e);
    },
    accept: needsApi,
    approve: needsApi,
    renew: needsApi,
    revoke: needsApi,
    policy: async () => ({ ...DEFAULT_EXCEPTION_POLICY, updatedBy: null, updatedAt: null }),
    savePolicy: needsApi,
  };
}
