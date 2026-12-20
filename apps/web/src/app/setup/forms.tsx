"use client";

import { checkPathPrefix } from "@charthouse/core/bootstrap";
import { useActionState, useState, useTransition } from "react";

import { ArgoSettingsFields, argoDefaults, argoSettingsError } from "@/components/argocd-settings";
import { Field, inputClass } from "@/components/ui";

import { checkRegistry } from "../(app)/settings/registries/actions";
import { assignClusterRepo, checkRepo, connectRepo, openBootstrap, previewBootstrap, registerSetupCluster, type ActionState, type PreviewState } from "./actions";
import { CodeBlock } from "./client";
import { primaryBtn, secondaryBtn } from "./styles";

type Provider = "github" | "gitlab" | "gitea" | "local";

const URL_HINT: Record<Provider, string> = {
  github: "https://github.com/acme/infrastructure",
  gitlab: "https://gitlab.com/acme/platform/infrastructure",
  gitea: "https://gitea.example.com/acme/infrastructure",
  local: "file:///path/to/infrastructure.git",
};

/** Step 3: connect the GitOps repo. The path prefix defaults to `charthouse`; everything Charthouse writes goes under it. */
export function SetupRepoForm({ provider: initial, githubApp, localEnabled }: { provider: Provider; githubApp: boolean; localEnabled: boolean }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(connectRepo, { error: null });
  const [provider, setProvider] = useState<Provider>(initial);
  const [auth, setAuth] = useState<"app" | "token">(initial === "github" && githubApp ? "app" : "token");
  const [prefix, setPrefix] = useState("charthouse");
  const checked = checkPathPrefix(prefix);
  const at = "prefix" in checked ? (checked.prefix ? `${checked.prefix}/` : "") : "";
  const tokenAuth = provider === "gitlab" || provider === "gitea" || (provider === "github" && auth === "token");
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor="repo-name" hint="Lowercase letters, digits and dashes.">
          <input id="repo-name" name="name" required defaultValue="infrastructure" pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" className={`${inputClass} font-mono`} />
        </Field>
        <Field label="Provider" htmlFor="repo-provider">
          <select id="repo-provider" name="provider" value={provider} onChange={(e) => setProvider(e.target.value as Provider)} className={inputClass}>
            <option value="github">GitHub / GitHub Enterprise</option>
            <option value="gitlab">GitLab</option>
            <option value="gitea">Gitea / Forgejo</option>
            {localEnabled && <option value="local">Local bare repo (development)</option>}
          </select>
        </Field>
      </div>
      <Field label="Repository URL" htmlFor="repo-url" hint="The repo Flux or Argo CD watches.">
        <input id="repo-url" name="url" required placeholder={URL_HINT[provider]} className={`${inputClass} font-mono`} />
      </Field>
      {provider !== "local" && (
        <Field label="API URL (only for GitHub Enterprise or a self-managed host)" htmlFor="repo-api">
          <input id="repo-api" name="apiUrl" placeholder={provider === "github" ? "https://ghe.example.com/api/v3" : provider === "gitlab" ? "https://gitlab.example.com/api/v4" : "https://gitea.example.com/api/v1"} className={`${inputClass} font-mono`} />
        </Field>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Base branch" htmlFor="repo-branch" hint="Charthouse never pushes to it: it opens pull requests against it.">
          <input id="repo-branch" name="baseBranch" placeholder="main" className={`${inputClass} font-mono`} />
        </Field>
        <Field label="Path prefix" htmlFor="repo-prefix" hint={"error" in checked ? <span className="text-break">{checked.error}</span> : checked.prefix ? undefined : "Empty: Charthouse writes at the repo root."}>
          <input id="repo-prefix" name="pathPrefix" value={prefix} onChange={(e) => setPrefix(e.target.value)} className={`${inputClass} font-mono`} aria-invalid={"error" in checked} />
        </Field>
      </div>
      <div className="rounded-lg border border-info/40 bg-info/5 px-3.5 py-3 text-sm">
        <div className="font-medium">Everything Charthouse writes goes under {at ? <code className="font-mono">{at}</code> : "the repo root"}</div>
        <pre className="mt-1.5 overflow-x-auto font-mono text-xs leading-relaxed text-fg-2">{`${at}clusters/<cluster>/      the index and one file per chart, per cluster\n${at}bootstrap/<cluster>.yaml the one-time Flux Kustomization / Argo CD Application\n${at}namespaces/<ns>.yaml     namespaces releases may install into\n${at}apps/<chart>/…           shared release, values and CRD files per chart version`}</pre>
        <p className="mt-1.5 text-xs text-muted">Nothing else in the repo is touched.</p>
      </div>
      {provider === "github" && (
        <fieldset className="grid gap-2">
          <legend className="mb-1 font-medium">Authentication</legend>
          <label className="flex items-start gap-2">
            <input type="radio" name="auth" value="app" checked={auth === "app"} onChange={() => setAuth("app")} className="mt-1" />
            <span>
              Charthouse GitHub App <span className="text-xs text-safe">recommended</span>
              {!githubApp && <span className="block text-xs text-warn">The App isn&apos;t fully configured yet (step 2). You can connect now; Check access passes once it is.</span>}
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" name="auth" value="token" checked={auth === "token"} onChange={() => setAuth("token")} className="mt-1" />
            <span>Token from a secret</span>
          </label>
        </fieldset>
      )}
      {tokenAuth && (
        <Field label="Secret name (credentialsRef)" htmlFor="repo-secret" hint={<>Mounted at <code className="font-mono">/var/run/secrets/charthouse/gitops/&lt;name&gt;/token</code>. The token never goes in the database or this form.</>}>
          <input id="repo-secret" name="credentialsRef" required placeholder={`charthouse-gitops-${provider}`} className={`${inputClass} font-mono`} />
        </Field>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending || "error" in checked} className={primaryBtn}>
          {pending ? "Connecting…" : "Connect and check access"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">{state.message}</span>}
      </div>
    </form>
  );
}

export function RepoCheckButton({ id }: { id: string }) {
  const [state, setState] = useState<ActionState | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col items-end gap-1">
      <button type="button" disabled={pending} onClick={() => start(async () => setState(await checkRepo(id)))} className={secondaryBtn}>
        {pending ? "Checking…" : "Check access"}
      </button>
      {state?.error && <span className="max-w-sm text-right text-xs text-break">{state.error}</span>}
      {state?.ok && <span className="max-w-sm text-right text-xs text-safe">{state.message}</span>}
    </div>
  );
}

const DRIVERS = [
  { id: "flux", label: "Flux", hint: "Pull requests to your GitOps repo; Flux applies on merge", tag: "GitOps" },
  { id: "argocd", label: "Argo CD", hint: "Pull requests with Applications; Argo CD syncs them, automatically or by hand", tag: "GitOps" },
  { id: "helm", label: "Helm", hint: "The agent runs helm upgrade from signed, approved commands", tag: "Direct · opt-in" },
  { id: "managed", label: "Agent-managed", hint: "Like Helm today (signed helm commands), with the agent reporting workload health after each change", tag: "Direct · opt-in" },
] as const;

/** The cluster step: register a cluster, with the driver as cards (the ones chosen in "How you deliver") and, for Flux / Argo CD, the repo to deliver through. */
export function SetupClusterForm({ repos, drivers }: { repos: { id: string; name: string; pathPrefix: string }[]; drivers: (typeof DRIVERS)[number]["id"][] }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(registerSetupCluster, { error: null });
  const offered = DRIVERS.filter((d) => drivers.includes(d.id));
  const [driver, setDriver] = useState<(typeof DRIVERS)[number]["id"]>(offered[0]?.id ?? "flux");
  const [name, setName] = useState("");
  const [repoId, setRepoId] = useState(repos[0]?.id ?? "");
  const [argo, setArgo] = useState(argoDefaults);
  const repo = repos.find((r) => r.id === repoId);
  const gitops = driver === "flux" || driver === "argocd";
  return (
    <form action={action} className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor="cl-name" hint={gitops && repo ? <>Also its folder in the repo: <code className="font-mono">{`${repo.pathPrefix ? `${repo.pathPrefix}/` : ""}clusters/${name || "<name>"}/`}</code></> : "Lowercase letters, digits and dashes."}>
          <input id="cl-name" name="name" required value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z0-9]([-a-z0-9]*[a-z0-9])?" maxLength={63} placeholder="k8s-prod" className={`${inputClass} font-mono`} />
        </Field>
        <Field label="Environment" htmlFor="cl-env">
          <input id="cl-env" name="environment" list="cl-envs" placeholder="prod" className={inputClass} />
          <datalist id="cl-envs">
            <option value="prod" />
            <option value="staging" />
            <option value="dev" />
          </datalist>
        </Field>
      </div>
      <fieldset>
        <legend className="mb-2 text-[11px] font-medium tracking-wider text-muted uppercase">Delivery driver</legend>
        <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
          {offered.map((d) => (
            <label key={d.id} className="grid cursor-pointer content-start gap-1.5 rounded-lg border border-line bg-panel p-3 has-checked:border-accent has-checked:bg-hover">
              <input type="radio" name="driver" value={d.id} checked={driver === d.id} onChange={() => setDriver(d.id)} className="sr-only" />
              <span className="font-semibold">{d.label}</span>
              <span className="text-xs text-muted">{d.hint}</span>
              <span className={`justify-self-start rounded border px-1.5 py-0.5 text-xs ${d.tag === "GitOps" ? "border-info/40 bg-info/10 text-info" : "border-warn/40 bg-warn/10 text-warn"}`}>{d.tag}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {gitops && (
        <Field label="GitOps repo" htmlFor="cl-repo" hint={repos.length ? undefined : <span className="text-warn">Connect a repo in the GitOps repo step first, or register now and connect it later.</span>}>
          <select id="cl-repo" name="repoId" value={repoId} onChange={(e) => setRepoId(e.target.value)} className={inputClass}>
            <option value="">not yet</option>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {driver === "argocd" && (
        <fieldset className="grid gap-2 rounded-lg border border-line p-3">
          <legend className="px-1 text-[11px] font-medium tracking-wider text-muted uppercase">Argo CD settings</legend>
          <p className="text-xs text-muted">The defaults fit Argo CD installed in this cluster. The bootstrap pull request and every Application Charthouse writes use these.</p>
          <ArgoSettingsFields value={argo} onChange={setArgo} name="argocd" />
        </fieldset>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" disabled={pending || (driver === "argocd" && !!argoSettingsError(argo))} className={primaryBtn}>
          {pending ? "Registering…" : "Register the cluster"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
      </div>
    </form>
  );
}

/** Step 4 (Flux / Argo CD): namespaces, preview and open the one bootstrap pull request. */
export function BootstrapActions({ clusterId, initialNamespaces, opened }: { clusterId: string; initialNamespaces: string; opened: boolean }) {
  const [namespaces, setNamespaces] = useState(initialNamespaces);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [result, setResult] = useState<ActionState | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="grid gap-3">
      <Field label="Namespaces Charthouse may install into" htmlFor="bs-ns" hint="Comma separated. Included in the PR as Namespace objects (never pruned). Releases never create namespaces themselves.">
        <input id="bs-ns" value={namespaces} onChange={(e) => setNamespaces(e.target.value)} placeholder="charthouse-test" className={`${inputClass} font-mono`} />
      </Field>
      <div className="flex flex-wrap items-center gap-2.5">
        <button type="button" disabled={pending} onClick={() => start(async () => setPreview(await previewBootstrap(clusterId, namespaces)))} className={secondaryBtn}>
          Preview files
        </button>
        <button type="button" disabled={pending} onClick={() => start(async () => setResult(await openBootstrap(clusterId, namespaces)))} className={primaryBtn}>
          {pending ? "Working…" : opened ? "Update the bootstrap PR" : "Open the bootstrap PR"}
        </button>
        {result?.error && <span className="text-sm text-break">{result.error}</span>}
        {result?.ok && <span className="text-sm text-safe">{result.message}</span>}
        {preview?.error && <span className="text-sm text-break">{preview.error}</span>}
      </div>
      {preview?.files && (
        <div className="grid gap-2">
          {preview.files.map((f) => (
            <details key={f.path} className="rounded-lg border border-line bg-panel-2">
              <summary className="cursor-pointer px-3 py-2 font-mono text-xs">
                {f.path} <span className="font-sans text-muted">· {f.note}</span>
              </summary>
              <pre className="overflow-x-auto border-t border-line px-3 py-2 font-mono text-xs leading-relaxed">{f.content}</pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

function pemOf(label: string, der: ArrayBuffer) {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN ${label}-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

/**
 * Step 4 (Helm / Managed): generate the Ed25519 command-signing key in the browser. The private half is shown once
 * here and never sent to Charthouse; the API reads it from COMMAND_SIGNING_KEY_FILE, and derives the public half agents get.
 */
export function SigningKeyGenerator() {
  const [key, setKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function generate() {
    setError(null);
    try {
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      setKey(pemOf("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
    } catch {
      setError("This browser can't generate Ed25519 keys. Use: openssl genpkey -algorithm ed25519 -out command-signing-key.pem");
    }
  }
  const secret = `kubectl -n charthouse create secret generic charthouse-command-signing \\\n  --from-file=private-key.pem=./command-signing-key.pem\nrm ./command-signing-key.pem`;
  const env = "- { name: COMMAND_SIGNING_KEY_FILE, value: /var/run/secrets/charthouse/command-signing/private-key.pem }";
  // The API Deployment's projected secrets volume (deploy/charthouse/api.yaml): optional, so a missing Secret never stops the pod.
  const volume = `- secret:\n    name: charthouse-command-signing\n    optional: true\n    items: [{ key: private-key.pem, path: command-signing/private-key.pem }]`;
  return (
    <div className="grid gap-3">
      {!key ? (
        <div className="flex flex-wrap items-center gap-2.5">
          <button type="button" onClick={generate} className={secondaryBtn}>
            Generate the signing key in this browser
          </button>
          <span className="text-xs text-muted">Or: <code className="font-mono">openssl genpkey -algorithm ed25519 -out command-signing-key.pem</code></span>
        </div>
      ) : (
        <>
          <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2 text-sm">
            <span className="font-semibold text-warn">Shown once.</span> The private key never leaves this browser: save it as <code className="font-mono">command-signing-key.pem</code> and put it in your secret store.
          </div>
          <CodeBlock text={key} label="command signing private key" />
          <a href={`data:application/x-pem-file;charset=utf-8,${encodeURIComponent(key)}`} download="command-signing-key.pem" className={`${secondaryBtn} justify-self-start`}>
            Download .pem
          </a>
        </>
      )}
      {error && <p className="text-sm text-break">{error}</p>}
      <CodeBlock text={secret} label="signing key secret" />
      <p className="text-xs text-muted">
        Mount it into the API: add this source to the <code className="font-mono">charthouse-secrets</code> projected volume in the API Deployment (<code className="font-mono">deploy/charthouse/api.yaml</code>, under{" "}
        <code className="font-mono">volumes → projected → sources</code>)…
      </p>
      <CodeBlock text={volume} label="projected volume source" />
      <p className="text-xs text-muted">…and this to the api container&apos;s env:</p>
      <CodeBlock text={env} label="API setting" />
      <p className="text-xs text-muted">
        Charthouse stores no copy of either half. The API picks the key up when the file appears or changes (no restart), derives the public key, shows it on the cluster page, and puts it in each direct agent&apos;s install command. Until
        then, direct deliveries are held with &quot;command signing key not configured&quot;. Keep a backup of the private key in your secret store: rotating it means every direct agent needs the new public key.
      </p>
    </div>
  );
}

/** Step 4: point a Flux / Argo CD cluster at a repo. */
export function AssignRepoForm({ clusterId, repos }: { clusterId: string; repos: { id: string; name: string }[] }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(assignClusterRepo, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-end gap-2">
      <input type="hidden" name="clusterId" value={clusterId} />
      <label className="space-y-1">
        <span className="block text-xs text-muted">GitOps repo</span>
        <select name="repoId" defaultValue={repos[0]?.id ?? ""} className={`${inputClass} w-auto`}>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" disabled={pending || !repos.length} className={secondaryBtn}>
        {pending ? "Saving…" : "Connect"}
      </button>
      {state.error && <span className="text-sm text-break">{state.error}</span>}
    </form>
  );
}

/** Step 6: the existing registry check (credentials from the secret named by credentialsRef). */
export function RegistryCheckButton({ id }: { id: string }) {
  const [state, setState] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="flex flex-col items-start gap-1">
      <button type="button" disabled={pending} onClick={() => start(async () => setState(await checkRegistry(id)))} className={secondaryBtn}>
        {pending ? "Checking…" : "Check"}
      </button>
      {state && <span className={`text-xs ${state.ok ? "text-safe" : "text-break"}`}>{state.message}</span>}
    </div>
  );
}
