import type { Metadata } from "next";

import { ErrorNotice, PageHeader, Panel, Table } from "@/components/ui";
import { navCrumbs } from "@/lib/nav";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { AddRepo, CreateGithubApp, RepoRowActions } from "./repo-forms";

const PROVIDER_LABEL: Record<string, string> = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea / Forgejo", local: "local (development)" };

export const metadata: Metadata = { title: "GitOps repos" };
export const dynamic = "force-dynamic";

export default async function GitopsReposPage() {
  const viewer = await getViewer();
  let repos: Awaited<ReturnType<ReturnType<typeof api>["gitops"]["list"]>> = [];
  let error: string | null = null;
  let config = { githubApp: false, localRepos: false };
  try {
    [repos, config] = await Promise.all([api().gitops.list(), api().gitops.config()]);
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={navCrumbs("/settings/gitops")}
        title="GitOps repos"
        subtitle="Where rollouts propose changes for Flux and Argo CD clusters. Charthouse pushes charthouse/… branches and opens pull requests; merging is the deploy. It never commits to the base branch."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Panel title={`Repos (${repos.length})`} flush>
        {repos.length === 0 ? (
          <p className="p-4 text-muted">No repos connected. Flux and Argo CD clusters are held at delivery until their cluster page names one.</p>
        ) : (
          <Table head={["Repo", "Branch / path", "Auth", "Clusters", ""]} minWidth={820}>
            {repos.map((r) => (
              <tr key={r.id} className="align-top">
                <td>
                  <div className="font-medium">{r.name}</div>
                  <div className="font-mono text-xs text-muted">{r.url}</div>
                  <div className={`text-xs ${r.provider === "local" ? "text-warn" : "text-muted"}`}>{PROVIDER_LABEL[r.provider] ?? r.provider}</div>
                </td>
                <td className="font-mono text-xs">
                  {r.baseBranch}
                  <div className="text-muted">/{r.pathPrefix}</div>
                </td>
                <td className="text-xs">{r.provider === "local" ? <span className="text-muted">n/a</span> : r.auth === "app" ? "GitHub App" : <span className="font-mono">secret {r.credentialsRef}</span>}</td>
                <td className="tabular-nums">{r.clusters}</td>
                <td className="text-right">{viewer.canManage && <RepoRowActions id={r.id} name={r.name} clusters={r.clusters} />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
      {viewer.canManage ? (
        <Panel title="Connect a repo">
          <AddRepo localEnabled={config.localRepos} githubApp={config.githubApp} />
        </Panel>
      ) : (
        <p className="text-muted">Owners and admins connect repos.</p>
      )}
      {viewer.isOwner && (
        <Panel title="Charthouse GitHub App">
          <p className="mb-3 text-sm text-muted">
            {config.githubApp ? "An App is configured for this organization. To create another (for example under a different GitHub organization), " : "No App is configured for this organization yet. "}
            Create one from a manifest: GitHub asks you to confirm, then shows you here its ID and private key once (Charthouse never stores the key). It gets repository permissions Contents and Pull requests (read and write) and Metadata (read), no webhook and no events.
          </p>
          <CreateGithubApp />
        </Panel>
      )}
    </div>
  );
}
