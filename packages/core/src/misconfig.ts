/**
 * Misconfiguration checks over rendered objects (what the sandboxed renderer
 * returns for a chart + values), beside the other rendered checks
 * (rendered.ts). Pure, on parsed objects; the identities are rendered.ts's
 * RenderedObject.
 *
 *   run-as-root            neither the container nor the pod sets runAsNonRoot (or runAsUser is 0)
 *   privileged             securityContext.privileged: true
 *   privilege-escalation   allowPrivilegeEscalation not set to false
 *   no-memory-limit        resources.limits.memory missing
 *   host-path              a hostPath volume
 *   host-port              a container port with hostPort
 *   host-network           hostNetwork: true
 */
import type { RenderedObject } from "./rendered";
import { podSpecs } from "./vulnerabilities";

export type MisconfigRule = "run-as-root" | "privileged" | "privilege-escalation" | "no-memory-limit" | "host-path" | "host-port" | "host-network";
export type MisconfigSeverity = "critical" | "high" | "medium" | "low";

export type Misconfiguration = {
  rule: MisconfigRule;
  severity: MisconfigSeverity;
  message: string;
  object: RenderedObject;
  container: string | null;
  /** Where to fix it, as a securityContext / values hint. */
  fix: string;
};

export const MISCONFIG_SEVERITY: Record<MisconfigRule, MisconfigSeverity> = {
  privileged: "critical",
  "run-as-root": "high",
  "host-network": "high",
  "host-path": "high",
  "privilege-escalation": "medium",
  "no-memory-limit": "medium",
  "host-port": "low",
};

const MAX_MISCONFIGS = 500;
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export function misconfigurations(objects: readonly unknown[], releaseNamespace: string): Misconfiguration[] {
  const out: Misconfiguration[] = [];
  const add = (m: Omit<Misconfiguration, "severity">) => {
    if (out.length < MAX_MISCONFIGS) out.push({ ...m, severity: MISCONFIG_SEVERITY[m.rule] });
  };
  for (const { object, spec } of podSpecs(objects, releaseNamespace)) {
    const podSc = rec(spec.securityContext);
    if (spec.hostNetwork === true) add({ rule: "host-network", message: "Pod uses the host network", object, container: null, fix: "hostNetwork: false" });
    for (const v of Array.isArray(spec.volumes) ? spec.volumes : []) {
      const hp = rec(rec(v).hostPath);
      if (rec(v).hostPath != null) add({ rule: "host-path", message: `hostPath volume ${String(rec(v).name ?? "")} mounts ${String(hp.path ?? "a host directory")}`.trim(), object, container: null, fix: "use an emptyDir, a PVC or a projected volume" });
    }
    const containers = [...(Array.isArray(spec.initContainers) ? spec.initContainers : []), ...(Array.isArray(spec.containers) ? spec.containers : [])];
    for (const c of containers) {
      const container = rec(c);
      const name = typeof container.name === "string" ? container.name : "";
      const sc = rec(container.securityContext);
      if (sc.privileged === true) add({ rule: "privileged", message: `Container ${name} runs privileged`, object, container: name, fix: "securityContext.privileged: false" });
      const user = typeof sc.runAsUser === "number" ? sc.runAsUser : typeof podSc.runAsUser === "number" ? podSc.runAsUser : null;
      const nonRoot = sc.runAsNonRoot ?? podSc.runAsNonRoot;
      if (user === 0) add({ rule: "run-as-root", message: `Container ${name} runs as root (runAsUser: 0)`, object, container: name, fix: "securityContext.runAsUser: a non-zero UID" });
      else if (nonRoot !== true && (user === null || user < 1)) add({ rule: "run-as-root", message: `Container ${name} can run as root`, object, container: name, fix: "securityContext.runAsNonRoot: true" });
      if (sc.allowPrivilegeEscalation !== false && sc.privileged !== true) add({ rule: "privilege-escalation", message: `Container ${name} allows privilege escalation`, object, container: name, fix: "securityContext.allowPrivilegeEscalation: false" });
      if (!rec(rec(container.resources).limits).memory) add({ rule: "no-memory-limit", message: `Container ${name} has no memory limit`, object, container: name, fix: "resources.limits.memory" });
      for (const p of Array.isArray(container.ports) ? container.ports : []) {
        const hostPort = rec(p).hostPort;
        if (typeof hostPort === "number" && hostPort > 0) add({ rule: "host-port", message: `Container ${name} binds hostPort ${hostPort}`, object, container: name, fix: "drop hostPort; expose it with a Service" });
      }
    }
  }
  const rank: Record<MisconfigSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
