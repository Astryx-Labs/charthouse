"use client";

import type { OciChartVersions } from "@charthouse/contracts";
import type { ImportForm as Prefill } from "@charthouse/core/import-prefill";
import Link from "next/link";
import { startTransition, useActionState, useState, useTransition } from "react";

import { Badge, Field, SeverityBadge, inputClass } from "@/components/ui";

import { importChart, loadOciVersions, type ImportState } from "./actions";

const RANK = { breaking: 2, warning: 1, safe: 0 } as const;

const submitCls = "inline-flex min-h-10 items-center justify-center rounded-md bg-accent px-4 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-60";
const secondaryCls = "inline-flex min-h-10 shrink-0 items-center justify-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover disabled:opacity-60";

/** Chart reference plus a Version field the registry's tags can fill (Load versions). */
function OciFields({ initialRef = "", initialVersion = "" }: { initialRef?: string; initialVersion?: string }) {
  const [ref, setRef] = useState(initialRef);
  const [loaded, setLoaded] = useState<OciChartVersions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, startLoading] = useTransition();

  const load = () =>
    startLoading(async () => {
      const out = await loadOciVersions(ref);
      setError(out.error);
      setLoaded(out.data ?? null);
    });

  return (
    <>
      <Field
        label="Chart reference"
        htmlFor="ref"
        hint={
          <>
            Helm 3.8+ charts pushed with <code className="font-mono">helm push</code>. Public packages (such as ghcr.io) pull anonymously; private registries use the credentials of the registry on the same host in{" "}
            <Link href="/settings/registries" className="text-brass hover:underline">
              Settings → Registries
            </Link>{" "}
            (its credentialsRef secret, never stored here). Fetched server-side over HTTPS with timeouts and size caps.
          </>
        }
      >
        <input
          id="ref"
          name="ref"
          required
          value={ref}
          onChange={(e) => {
            setRef(e.target.value);
            setLoaded(null);
          }}
          placeholder="oci://ghcr.io/acme/charts/storefront"
          className={`${inputClass} font-mono`}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <Field
        label="Version"
        htmlFor="version"
        hint={
          error ? (
            <span className="text-break">{error}</span>
          ) : loaded ? (
            loaded.total === 0 ? (
              "No SemVer tags in this repository."
            ) : (
              `${loaded.total} version${loaded.total === 1 ? "" : "s"}${loaded.truncated ? ` (newest ${loaded.versions.length} listed)` : ""}${loaded.registry ? `, read with the ${loaded.registry} registry's credentials` : ""}. Leave empty for the newest stable version.`
            )
          ) : (
            "Leave empty for the newest stable version, or load the registry's versions to pick one."
          )
        }
      >
        <div className="flex gap-2">
          <input id="version" name="version" list="oci-versions" placeholder="latest" defaultValue={initialVersion} className={`${inputClass} font-mono`} autoComplete="off" />
          <button type="button" onClick={load} disabled={loading || !ref.trim()} className={secondaryCls}>
            {loading ? "Loading…" : "Load versions"}
          </button>
        </div>
        <datalist id="oci-versions">
          {loaded?.versions.map((v) => (
            <option key={v.tag} value={v.version}>
              {v.prerelease ? "prerelease" : undefined}
            </option>
          ))}
        </datalist>
      </Field>
    </>
  );
}

const SECRETS_DIR = "/var/run/secrets/charthouse/sources";

/** "Credentials: secret name": a mounted source secret, named here, never its content. */
function SecretField({ forGit = false }: { forGit?: boolean }) {
  return (
    <Field
      label="Credentials: secret name"
      htmlFor="credentialsRef"
      hint={
        <>
          A secret mounted at <code className="font-mono">{SECRETS_DIR}/&lt;name&gt;/</code> with{" "}
          {forGit ? (
            <>
              <code className="font-mono">token</code> (a read-only access token)
            </>
          ) : (
            <>
              <code className="font-mono">username</code> and <code className="font-mono">password</code>, or <code className="font-mono">token</code>; optionally <code className="font-mono">ca.crt</code> for a private CA
            </>
          )}
          . Its <code className="font-mono">hosts</code> key must list this {forGit ? "repository's" : "repo's"} host (and <code className="font-mono">orgs</code> may limit it to organizations). Only the name is stored; the credentials go to that host alone, never across a redirect.
          {forGit ? "" : " Leave empty for a public repo, or to keep the secret this source already uses."}
        </>
      }
    >
      <input id="credentialsRef" name="credentialsRef" placeholder={forGit ? "charthouse-git" : "charthouse-charts"} pattern="[a-z0-9]([\-a-z0-9.]*[a-z0-9])?" className={`${inputClass} font-mono`} autoComplete="off" spellCheck={false} />
    </Field>
  );
}

const AUTH = [
  { id: "none", label: "Public", hint: "No credentials." },
  { id: "token", label: "Token secret", hint: "A forge access token from a mounted secret." },
  { id: "app", label: "GitHub App", hint: "Charthouse's GitHub App, installed on the repository (read-only token)." },
] as const;

/** Repository URL, ref, chart path, and how to authenticate. */
function GitFields() {
  const [auth, setAuth] = useState<(typeof AUTH)[number]["id"]>("none");
  return (
    <>
      <Field
        label="Repository URL"
        htmlFor="repoUrl"
        hint="HTTPS only: GitHub, GitLab or Gitea (github.com, gitlab.com, and hosts your operator allow-lists). Charthouse downloads the commit's archive through the forge API; git never runs and nothing from the repository is executed."
      >
        <input id="repoUrl" name="repoUrl" type="url" required placeholder="https://github.com/acme/platform-charts" className={`${inputClass} font-mono`} autoComplete="off" spellCheck={false} />
      </Field>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field label="Ref" htmlFor="ref" hint="Branch, tag or commit SHA. Sync follows a branch to new commits.">
          <input id="ref" name="ref" required placeholder="main" className={`${inputClass} font-mono`} autoComplete="off" spellCheck={false} />
        </Field>
        <Field label="Chart path" htmlFor="path" hint="The directory with Chart.yaml, from the repository root. Empty for the root.">
          <input id="path" name="path" placeholder="charts/my-app" className={`${inputClass} font-mono`} autoComplete="off" spellCheck={false} />
        </Field>
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-1.5 font-medium">Access</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {AUTH.map((a) => (
            <label key={a.id} className={`flex cursor-pointer items-start gap-2.5 rounded-md border px-3 py-2.5 ${auth === a.id ? "border-accent bg-accent/5" : "border-line hover:bg-hover"}`}>
              <input type="radio" name="auth" value={a.id} checked={auth === a.id} onChange={() => setAuth(a.id)} className="mt-1 shrink-0" />
              <span>
                <span className="block font-medium">{a.label}</span>
                <span className="block text-xs text-muted">{a.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {auth === "token" && <SecretField forGit />}
      {auth === "app" && (
        <p className="text-sm text-muted">
          Uses the App configured in{" "}
          <Link href="/settings/gitops" className="text-brass hover:underline">
            Settings → GitOps repos
          </Link>
          . A repository read through the App belongs to the first organization that connects it.
        </p>
      )}
    </>
  );
}

export function ImportForm({ kind, prefill = null }: { kind: "repo" | "oci" | "upload" | "git"; prefill?: Prefill | null }) {
  const repo = prefill?.tab === "repo" ? prefill : null;
  const [state, action, pending] = useActionState<ImportState, FormData>(importChart, { status: "idle" });

  return (
    <div className="space-y-6">
      {/* Submitted by hand, not through the form action, so React doesn't reset the fields: an error keeps what was typed. */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          startTransition(() => action(data));
        }}
        className="flex flex-wrap items-start gap-6"
      >
        <input type="hidden" name="kind" value={kind} />
        <section className="min-w-0 flex-[999_1_32rem] space-y-5 rounded-lg border border-line bg-panel p-5">
          {kind === "repo" ? (
            <>
              <Field label="Repository URL" htmlFor="repoUrl" hint="A classic Helm repo serving index.yaml. Fetched server-side with a timeout and a size cap.">
                <input id="repoUrl" name="repoUrl" type="url" required placeholder="https://charts.example.com" defaultValue={repo?.repoUrl ?? ""} className={inputClass} />
              </Field>
              <div className="grid gap-5 sm:grid-cols-2">
                <Field label="Chart" htmlFor="chart">
                  <input id="chart" name="chart" required placeholder="cert-manager" defaultValue={repo?.chart ?? ""} className={`${inputClass} font-mono`} />
                </Field>
                <Field label="Version" htmlFor="version" hint="Leave empty for the newest stable version.">
                  <input id="version" name="version" placeholder="latest" defaultValue={repo?.version ?? ""} className={`${inputClass} font-mono`} />
                </Field>
              </div>
              <SecretField />
            </>
          ) : kind === "git" ? (
            <GitFields />
          ) : kind === "oci" ? (
            <OciFields initialRef={prefill?.tab === "oci" ? prefill.ref : ""} initialVersion={prefill?.tab === "oci" ? prefill.version : ""} />
          ) : (
            <Field label="Packaged chart" htmlFor="archive" hint="As produced by helm package. Up to 20 MiB; symlinks and absolute paths are rejected.">
              <input
                id="archive"
                name="archive"
                type="file"
                required
                accept=".tgz,.tar.gz,application/gzip"
                className={`${inputClass} file:mr-3 file:rounded file:border-0 file:bg-panel-2 file:px-3 file:py-1 file:text-fg`}
              />
            </Field>
          )}
        </section>
        <aside className="flex-[1_1_18rem] space-y-4">
          <div className="rounded-lg border border-line bg-panel p-5">
            <h2 className="mb-3 font-medium">What happens</h2>
            <ul className="list-disc space-y-1.5 pl-4 text-fg-2">
              {kind === "oci" && <li>Pull the Helm chart layer and check its sha256 digest</li>}
              {kind === "git" && (
                <>
                  <li>Resolve the ref to a commit and record it</li>
                  <li>Download that commit&apos;s archive and keep only the chart directory (in memory, size-capped)</li>
                  <li>Package it like helm package; charts/ subcharts included</li>
                </>
              )}
              <li>Validate Chart.yaml and the SemVer version</li>
              <li>Store every file and values.yaml</li>
              <li>Extract the CRDs and diff each against its last revision</li>
              <li>Nothing from the chart is executed</li>
            </ul>
          </div>
          <button type="submit" disabled={pending} className={`${submitCls} w-full`}>
            {pending ? "Importing…" : "Import"}
          </button>
        </aside>
      </form>

      {state.status === "error" && (
        <div role="alert" className="rounded-md border border-break/40 bg-break/5 px-4 py-3">
          <p className="font-medium text-break">{state.message}</p>
          {state.problems && state.problems.length > 0 && (
            <ul className="mt-2 space-y-1 text-fg-2">
              {state.problems.map((p) => (
                <li key={p.field}>
                  <code className="font-mono text-xs">{p.field}</code>: {p.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {state.status === "done" && (
        <section role="status" className="rounded-lg border border-line bg-panel">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <h2 className="font-medium">
              Imported {state.result.name} <span className="font-mono">{state.result.version}</span>
            </h2>
            <Badge tone={state.result.created ? "safe" : "muted"}>{state.result.created ? "new version" : "already imported"}</Badge>
          </div>
          <div className="space-y-4 p-4">
            {state.git && (
              <p className="text-fg-2">
                From <span className="break-all font-mono">{state.git.source}</span> at commit <span className="font-mono">{state.git.commit.slice(0, 12)}</span>
                {state.result.created ? "." : ": that version's files are unchanged."} Source sync checks the ref for new commits.
              </p>
            )}
            {state.result.created && (
              <p className="text-muted">
                {state.result.comparedTo ? (
                  <>
                    CRDs compared with <span className="font-mono">{state.result.comparedTo}</span>, the previous version.
                  </>
                ) : (
                  "First version of this chart: every CRD is new."
                )}
              </p>
            )}
            {state.result.removedCrds.length > 0 && (
              <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2.5">
                <p className="font-medium text-warn">
                  {state.result.removedCrds.length} CRD{state.result.removedCrds.length === 1 ? "" : "s"} no longer shipped
                </p>
                <p className="mt-0.5 text-fg-2">Helm never deletes CRDs, so clusters upgrading from {state.result.comparedTo} keep these until someone removes them.</p>
                <ul className="mt-2 space-y-0.5 font-mono text-xs">
                  {state.result.removedCrds.map((n) => (
                    <li key={n}>
                      <Link href={`/crds/${n}`} className="hover:text-brass">
                        {n}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {state.result.crds.length === 0 ? (
              <p className="text-muted">This version ships no CRDs.</p>
            ) : (
              <ul className="space-y-2">
                {[...state.result.crds].sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.name.localeCompare(b.name)).map((c) => (
                  <li key={c.name} className="flex items-center justify-between gap-3">
                    <span className="min-w-0">
                      <Link href={`/crds/${c.name}`} className="font-mono hover:text-brass">
                        {c.name}
                      </Link>
                      {c.subchart && <span className="ml-2 text-xs text-muted">via {c.subchart}</span>}
                      {c.templated && <span className="ml-2 text-xs text-info">from template</span>}
                    </span>
                    <SeverityBadge severity={c.severity} />
                  </li>
                ))}
              </ul>
            )}
            {state.result.problems.length > 0 && (
              <div className="rounded-md border border-warn/40 bg-warn/5 px-3 py-2">
                {state.result.problems.map((p) => (
                  <div key={p.field}>
                    <code className="font-mono text-xs">{p.field}</code>: {p.message}
                  </div>
                ))}
              </div>
            )}
            <Link href={`/charts/${state.result.chartId}`} className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
              Open chart
            </Link>
          </div>
        </section>
      )}
    </div>
  );
}
