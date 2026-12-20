import type { Metadata } from "next";
import Link from "next/link";

import { ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { PemHandoff } from "@/app/setup/client";

export const metadata: Metadata = { title: "GitHub App created" };
export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<{ code?: string; state?: string }> };

/**
 * Where GitHub sends an owner back after creating the App from Charthouse's manifest. The code is
 * exchanged once (the state is single-use), and the private key is shown here once: Charthouse
 * never stores it. Reloading this page can't show it again.
 */
export default async function GithubAppCreatedPage({ searchParams }: Props) {
  const { code, state } = await searchParams;
  let app: Awaited<ReturnType<ReturnType<typeof api>["gitops"]["githubAppConvert"]>> | null = null;
  let error: string | null = null;
  if (!code || !state) error = "This page is opened by GitHub after it creates the App. Start from Settings → GitOps repos.";
  else {
    try {
      app = await api().gitops.githubAppConvert({ code, state });
    } catch (err) {
      error = errorMessage(err);
    }
  }
  const crumbs = [{ href: "/settings/gitops", label: "GitOps repos" }];
  if (!app) {
    return (
      <div className="space-y-6">
        <PageHeader crumbs={crumbs} title="Charthouse GitHub App" />
        <ErrorNotice>{error}</ErrorNotice>
        <p className="text-muted">
          The private key is shown only once. If you lost it, generate a new one in the App&apos;s settings on GitHub. <Link href="/settings/gitops" className="underline">Back to GitOps repos</Link>
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <PageHeader crumbs={crumbs} title={`GitHub App ${app.name} created`} subtitle="Save the private key now: this is the only time Charthouse shows it, and it never stores it." />
      <Panel title="App">
        <dl className="grid gap-2 text-sm sm:grid-cols-[10rem_1fr]">
          <dt className="text-muted">App ID</dt>
          <dd className="font-mono">{app.appId}</dd>
          <dt className="text-muted">Slug</dt>
          <dd className="font-mono">{app.slug}</dd>
          {app.owner && (
            <>
              <dt className="text-muted">Owner</dt>
              <dd className="font-mono">{app.owner}</dd>
            </>
          )}
          <dt className="text-muted">Settings</dt>
          <dd>
            <a href={app.htmlUrl} className="underline" target="_blank" rel="noreferrer">
              {app.htmlUrl}
            </a>
          </dd>
        </dl>
      </Panel>
      <Panel title="Private key (shown once)">
        <PemHandoff pem={app.pem} slug={app.slug} />
      </Panel>
      <Panel title="Finish">
        <ol className="list-decimal space-y-3 pl-5 text-sm">
          <li>
            The App ID <span className="font-mono">{app.appId}</span> is saved for this organization (it isn&apos;t a secret; <span className="font-mono">GITHUB_APP_ID</span> on the API still wins when set).
          </li>
          <li>Put the key in your secret store with one of the snippets above. The API picks it up without a restart.</li>
          <li>
            <a href={app.installUrl} className="font-medium underline" target="_blank" rel="noreferrer">
              Install the App
            </a>{" "}
            on your GitOps repositories (only those).
          </li>
          <li>
            Connect each repo on <Link href="/settings/gitops" className="underline">GitOps repos</Link> with <span className="font-medium">Charthouse GitHub App</span> auth.
          </li>
        </ol>
      </Panel>
    </div>
  );
}
