"use client";

import { plural } from "@charthouse/core/format";
import { useActionState, useEffect, useRef, useState } from "react";

import { ConfirmSubmit } from "@/components/confirm-dialog";
import { inputClass } from "@/components/ui";

import { assignRepo, createRepo, repoAction, startGithubApp, type GithubAppState, type RepoState } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

type Provider = "github" | "gitlab" | "gitea" | "local";

const PROVIDER_HELP: Record<Provider, { url: string; api?: { label: string; placeholder: string }; secret?: string; token?: string }> = {
  github: { url: "https://github.com/acme/infrastructure", api: { label: "API URL (GitHub Enterprise only)", placeholder: "https://ghe.example.com/api/v3" }, secret: "charthouse-gitops-github" },
  gitlab: {
    url: "https://gitlab.com/acme/platform/infrastructure",
    api: { label: "API URL (only if not https://<host>/api/v4)", placeholder: "https://gitlab.example.com/api/v4" },
    secret: "charthouse-gitops-gitlab",
    token: "A project (or group) access token with the api scope and the Developer role. Self-managed hosts must be listed in GITOPS_GITLAB_API_HOSTS on the API; gitlab.com is always allowed.",
  },
  gitea: {
    url: "https://gitea.example.com/acme/infrastructure",
    api: { label: "API URL (only if not https://<host>/api/v1)", placeholder: "https://gitea.example.com/api/v1" },
    secret: "charthouse-gitops-gitea",
    token: "A Gitea or Forgejo access token with the write:repository scope, from a bot user with write access to the repo. The host must be listed in GITOPS_GITEA_API_HOSTS on the API.",
  },
  local: { url: "file:///path/to/infrastructure.git" },
};

export function AddRepo({ localEnabled, githubApp }: { localEnabled: boolean; githubApp: boolean }) {
  const [state, action, pending] = useActionState<RepoState, FormData>(createRepo, { error: null });
  const [provider, setProvider] = useState<Provider>("github");
  const [auth, setAuth] = useState<"app" | "token">(githubApp ? "app" : "token");
  const help = PROVIDER_HELP[provider];
  const tokenAuth = provider === "gitlab" || provider === "gitea" || (provider === "github" && auth === "token");
  return (
    <form action={action} className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1">
        <span className="block text-xs text-muted">Name</span>
        <input name="name" required placeholder="infrastructure" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Provider</span>
        <select name="provider" value={provider} onChange={(e) => setProvider(e.target.value as Provider)} className={inputClass}>
          <option value="github">GitHub / GitHub Enterprise</option>
          <option value="gitlab">GitLab (gitlab.com or self-managed)</option>
          <option value="gitea">Gitea / Forgejo</option>
          {localEnabled && <option value="local">Local bare repo (development)</option>}
        </select>
      </label>
      <label className="space-y-1 sm:col-span-2">
        <span className="block text-xs text-muted">Repository URL</span>
        <input name="url" required placeholder={help.url} className={`${inputClass} font-mono`} />
      </label>
      {help.api && (
        <label className="space-y-1 sm:col-span-2">
          <span className="block text-xs text-muted">{help.api.label}</span>
          <input name="apiUrl" placeholder={help.api.placeholder} className={`${inputClass} font-mono`} />
        </label>
      )}
      <label className="space-y-1">
        <span className="block text-xs text-muted">Base branch</span>
        <input name="baseBranch" placeholder="main" className={`${inputClass} font-mono`} />
      </label>
      <label className="space-y-1">
        <span className="block text-xs text-muted">Path in the repo</span>
        <input name="pathPrefix" placeholder="(repo root)" className={`${inputClass} font-mono`} />
      </label>
      {provider === "github" && (
        <fieldset className="space-y-2 sm:col-span-2">
          <legend className="text-xs text-muted">Authentication</legend>
          <label className="flex items-start gap-2">
            <input type="radio" name="auth" value="app" checked={auth === "app"} onChange={() => setAuth("app")} className="mt-1" />
            <span>
              <span className="font-medium">Charthouse GitHub App</span> <span className="text-xs text-safe">recommended</span>
              <span className="block text-xs text-muted">
                Short-lived tokens scoped to this repo (contents and pull requests only); PRs come from the App, not a person. Install the App on the repo first.
                {!githubApp && <span className="text-warn"> No App is configured yet: create one below (or in Setup), then mount its private key.</span>}
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input type="radio" name="auth" value="token" checked={auth === "token"} onChange={() => setAuth("token")} className="mt-1" />
            <span>
              <span className="font-medium">Token from a secret</span>
              <span className="block text-xs text-muted">A fine-grained token in a Kubernetes/SOPS secret, for when an App isn&apos;t an option.</span>
            </span>
          </label>
        </fieldset>
      )}
      {tokenAuth && (
        <label className="block space-y-1 sm:col-span-2">
          <span className="block text-xs text-muted">Secret name</span>
          <input name="credentialsRef" required={provider !== "github"} placeholder={help.secret} className={`${inputClass} font-mono`} />
          {help.token && <span className="block text-xs text-muted">{help.token}</span>}
          <span className="block text-xs text-muted">
            Mounted at <code className="font-mono">/var/run/secrets/charthouse/gitops/&lt;name&gt;/token</code>. The token never goes in the database or this form.
          </span>
        </label>
      )}
      <div className="flex items-center gap-3 sm:col-span-2">
        <button type="submit" disabled={pending} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {pending ? "Connecting…" : "Connect repo"}
        </button>
        {state.error && <span className="text-sm text-break">{state.error}</span>}
        {state.ok && !state.error && <span className="text-sm text-safe">Connected</span>}
      </div>
    </form>
  );
}

/**
 * Owners: create Charthouse's GitHub App from a manifest. The API returns the manifest and a
 * single-use state; this posts them to GitHub, which creates the App and sends the owner back
 * to /settings/gitops/github-app.
 */
export function CreateGithubApp({ returnTo = "settings" }: { returnTo?: "settings" | "setup" }) {
  const [state, action, pending] = useActionState<GithubAppState, FormData>(startGithubApp, { error: null });
  const toGithub = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (state.postUrl && state.manifest) toGithub.current?.submit();
  }, [state]);
  return (
    <>
      <form action={action} className="grid gap-3 sm:grid-cols-2">
        <input type="hidden" name="returnTo" value={returnTo} />
        <label className="space-y-1">
          <span className="block text-xs text-muted">GitHub organization (blank: your personal account)</span>
          <input name="githubOrg" placeholder="acme" maxLength={39} className={`${inputClass} font-mono`} />
        </label>
        <label className="space-y-1">
          <span className="block text-xs text-muted">App name (unique on GitHub)</span>
          <input name="appName" placeholder="Charthouse" maxLength={34} className={inputClass} />
        </label>
        <div className="flex items-center gap-3 sm:col-span-2">
          <button type="submit" disabled={pending || !!state.postUrl} className={`${btn} border border-line-strong hover:bg-hover`}>
            {pending || state.postUrl ? "Opening GitHub…" : "Create the Charthouse GitHub App"}
          </button>
          {state.error && <span className="text-sm text-break">{state.error}</span>}
        </div>
      </form>
      {state.postUrl && state.manifest && (
        <form ref={toGithub} method="post" action={state.postUrl} className="hidden">
          <input type="hidden" name="manifest" value={state.manifest} />
        </form>
      )}
    </>
  );
}

export function RepoRowActions({ id, name, clusters }: { id: string; name: string; clusters: number }) {
  const [state, action, pending] = useActionState<RepoState, FormData>(repoAction, { error: null });
  return (
    <form action={action} className="flex flex-col items-end gap-1">
      <input type="hidden" name="id" value={id} />
      <div className="flex gap-2">
        <button type="submit" name="action" value="check" disabled={pending} className={`${btn} border border-line-strong hover:bg-hover`}>
          Check access
        </button>
        <ConfirmSubmit
          name="action"
          value="delete"
          disabled={pending}
          confirm={`Disconnect ${name}?${clusters ? ` ${plural(clusters, "cluster")} will need another repo before ${clusters === 1 ? "its" : "their"} next rollout.` : ""}`}
          className={`${btn} text-muted hover:text-break`}
        >
          Disconnect
        </ConfirmSubmit>
      </div>
      {state.error && <span className="max-w-sm text-right text-xs text-break">{state.error}</span>}
      {state.message && <span className="max-w-sm text-right text-xs text-safe">{state.message}</span>}
    </form>
  );
}

export function AssignRepo({ clusterId, current, repos }: { clusterId: string; current: string | null; repos: { id: string; name: string; url: string }[] }) {
  const [state, action, pending] = useActionState<RepoState, FormData>(assignRepo, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="clusterId" value={clusterId} />
      <select name="repoId" defaultValue={current ?? ""} aria-label="GitOps repo" className={`${inputClass.replace("w-full", "w-auto")} py-1.5`}>
        <option value="">not connected</option>
        {repos.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name} ({r.url})
          </option>
        ))}
      </select>
      <button type="submit" disabled={pending} className={`${btn} border border-line-strong hover:bg-hover`}>
        {pending ? "Saving…" : "Save"}
      </button>
      {state.error && <span className="text-sm text-break">{state.error}</span>}
      {state.message && !state.error && <span className="text-sm text-safe">{state.message}</span>}
    </form>
  );
}
