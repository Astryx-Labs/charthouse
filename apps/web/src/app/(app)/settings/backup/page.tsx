import { plural } from "@charthouse/core/format";
import type { Metadata } from "next";
import Link from "next/link";

import { Badge, ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { LocalTime } from "../freezes/forms";
import { BackupForm, BackupNow, TurnOff } from "./forms";

export const metadata: Metadata = { title: "Backup" };
export const dynamic = "force-dynamic";

type Api = ReturnType<typeof api>;

export default async function BackupPage() {
  const viewer = await getViewer();
  let current: Awaited<ReturnType<Api["backup"]["get"]>> = null;
  let repos: { id: string; name: string }[] = [];
  let error: string | null = null;
  try {
    [current, repos] = await Promise.all([api().backup.get(), api().gitops.list()]);
  } catch (err) {
    error = errorMessage(err);
  }
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="Backup"
        subtitle="A Git mirror of what lives only in Charthouse: authored chart sources, values layers, chart secrets (External Secrets keys and SOPS ciphertext only), rollout history, policies and configuration without credentials. Written as one commit on the repo's charthouse/backup branch, never the base branch and never merged; nothing changed, no commit."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Panel title="Last run">
        {!current ? (
          <p className="text-muted">Not configured.</p>
        ) : (
          <div className="space-y-2 text-sm">
            <div>
              <span className="font-mono">{current.repoName}</span> · branch <span className="font-mono">{current.branch}</span>
              {current.pathPrefix && (
                <>
                  {" "}
                  · folder <span className="font-mono">{current.pathPrefix}/</span>
                </>
              )}{" "}
              {!current.enabled && <Badge>schedule off</Badge>}
            </div>
            {current.lastRunAt ? (
              <div>
                <Badge tone={current.lastStatus === "ok" ? "safe" : "breaking"}>{current.lastStatus}</Badge> <LocalTime iso={current.lastRunAt} /> · {current.lastMessage}
                {current.lastFiles != null && <span className="text-muted"> · {plural(current.lastFiles, "file")}</span>}
              </div>
            ) : (
              <div className="text-muted">Never run yet.</div>
            )}
            {viewer.canManage && (
              <div className="flex flex-wrap gap-3 pt-2">
                <BackupNow />
                <TurnOff />
              </div>
            )}
          </div>
        )}
      </Panel>
      {viewer.canManage && (
        <Panel title={current ? "Settings" : "Set up backups"}>
          {repos.length === 0 ? (
            <p className="text-muted">
              Connect a GitOps repo first (<Link href="/settings/gitops" className="text-brass">Settings → GitOps repos</Link>). A private repo of its own is best.
            </p>
          ) : (
            <BackupForm repos={repos} current={current} />
          )}
        </Panel>
      )}
      <Panel title="Reading it back">
        <p className="text-sm text-muted">
          The snapshot&apos;s README explains the layout. Restore is manual: recreate settings, <span className="font-mono">helm package charts/&lt;chart&gt;/&lt;version&gt;</span> and import the archive, paste values layers back, and save SOPS documents again from a browser with an editor key. See the <Link href="/docs/backup" className="text-brass">backup guide</Link>.
        </p>
      </Panel>
    </div>
  );
}
