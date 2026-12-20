"use client";

import { useState } from "react";

/**
 * Install steps with the token filled in. Shown once: the hub only keeps the token's hash. For helm / managed
 * clusters (`direct`), the Secret also carries the hub's command signing public key and the cluster id the agent
 * pins; write rights stay separate opt-ins (deploy/agent/direct/).
 */
export function AgentInstall({ name, token, hubUrl, direct }: { name: string; token: string; hubUrl: string; direct?: { publicKey: string; clusterId: string } }) {
  const [copied, setCopied] = useState<string | null>(null);
  const directLiterals = direct ? ` \\\n  --from-literal=COMMAND_PUBLIC_KEY=${direct.publicKey} \\\n  --from-literal=CHARTHOUSE_CLUSTER_ID=${direct.clusterId}` : "";
  const k8s = [
    "kubectl create namespace charthouse-agent",
    `kubectl -n charthouse-agent create secret generic charthouse-agent \\\n  --from-literal=CHARTHOUSE_URL=${hubUrl} \\\n  --from-literal=CHARTHOUSE_AGENT_TOKEN=${token}${directLiterals}`,
    "kubectl apply -f deploy/agent/   # RBAC (read-only) + Deployment",
    // Plain-Helm releases live in Secrets; reading them is an opt-in (it grants Secret access cluster-wide).
    direct
      ? "# Direct delivery installs plain Helm releases; to see them, also read release Secrets:\n#   kubectl apply -f deploy/agent/opt-in/rbac-helm-secrets.yaml   # and set COLLECT_HELM_SECRETS=true"
      : "# Releases installed with plain Helm (no Flux / Argo CD object): kubectl apply -f deploy/agent/opt-in/rbac-helm-secrets.yaml\n#   and set COLLECT_HELM_SECRETS=true in deployment.yaml (grants reading Secrets cluster-wide)",
    ...(direct
      ? [
          "# Direct delivery, only after opting the cluster in on its page:",
          "#   kubectl apply -f deploy/agent/direct/rbac-direct.yaml   # per release namespace (edit it first)",
          '#   kubectl apply -f deploy/agent/direct/rbac-crds.yaml     # only with "Apply CRDs" on',
        ]
      : []),
  ].join("\n");
  const local = `kubectl proxy &   # or any KUBE_API_URL that needs no credentials\nCHARTHOUSE_URL=${hubUrl} CHARTHOUSE_AGENT_TOKEN=${token} \\\n  KUBE_API_URL=http://127.0.0.1:8001 bun run --cwd apps/agent start -- --once`;

  async function copy(id: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(id);
    setTimeout(() => setCopied(null), 1500);
  }

  return (
    <div className="space-y-4">
      <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2.5 text-fg-2">
        <span className="font-semibold text-warn">Copy the token now.</span> Charthouse keeps only its hash, so it can&apos;t show it again (rotate it from the cluster page if
        it&apos;s lost).
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="font-medium">Agent token for {name}</span>
          <button type="button" onClick={() => copy("token", token)} className="text-brass hover:underline">
            {copied === "token" ? "Copied" : "Copy"}
          </button>
        </div>
        <code className="block overflow-x-auto rounded-md bg-ink px-3 py-2 font-mono text-xs break-all">{token}</code>
      </div>
      {[
        { id: "k8s", title: "Install in the cluster", text: k8s },
        { id: "local", title: "Or run it once from your machine", text: local },
      ].map((b) => (
        <div key={b.id} className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="font-medium">{b.title}</span>
            <button type="button" onClick={() => copy(b.id, b.text)} className="text-brass hover:underline">
              {copied === b.id ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="overflow-x-auto rounded-md bg-ink px-3 py-2 font-mono text-xs leading-relaxed text-fg-2">{b.text}</pre>
        </div>
      ))}
    </div>
  );
}
