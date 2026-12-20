import Link from "next/link";

import { Badge, ErrorNotice, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { ReencryptBadge, ScopeEditor, SecretKeysForm } from "./secrets-editor";

/**
 * The chart's secrets: its keys and, per scope (environment → label →
 * cluster), External Secrets KEYs or SOPS values encrypted in the browser.
 * Charthouse stores references and ciphertext only.
 */
export async function SecretsTab({ chartId }: { chartId: string }) {
  const viewer = await getViewer();
  let data: Awaited<ReturnType<ReturnType<typeof api>["secrets"]["chart"]>> | null = null;
  let clusters: { id: string; name: string; environment: string | null }[] = [];
  let error: string | null = null;
  try {
    [data, clusters] = await Promise.all([api().secrets.chart({ chartId }), api().secrets.clusters()]);
  } catch (err) {
    error = errorMessage(err);
  }
  if (!data) return <ErrorNotice>{error}</ErrorNotice>;
  return (
    <div className="space-y-6">
      <p className="text-sm text-muted">
        Secret values never reach Charthouse: External Secrets keys are fetched in the cluster by ESO, and SOPS values are encrypted in your browser to the age keys of the clusters a scope covers (
        <Link href="/settings/secrets" className="text-brass">
          Settings → Secrets
        </Link>
        ) plus the editors below. See the <Link href="/docs/secrets" className="text-brass">secrets guide</Link> for what each driver does.
      </p>
      <Panel title={`Keys (${data.keys.length})`}>
        {viewer.canManage ? (
          <SecretKeysForm chartId={chartId} keys={data.keys} editors={data.editors} />
        ) : (
          <ul className="space-y-1">
            {data.keys.map((k) => (
              <li key={k.key} className="font-mono text-sm">
                {k.key} <Badge>{k.mode === "secret" ? `Secret name → ${k.valuePath}` : `values → ${k.valuePath || k.key}`}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      {data.scopes.map((s) => (
        <Panel key={s.id} title={s.label} action={<ReencryptBadge row={s} />}>
          <div className="mb-3 space-y-1 text-sm">
            {s.external && (
              <div>
                External Secrets: <span className="font-mono">{s.external.keys.join(", ")}</span>
                {s.external.prefixTemplate && <span className="text-muted"> · prefix {s.external.prefixTemplate}</span>}
              </div>
            )}
            {s.sops && (
              <div>
                SOPS Secret <span className="font-mono">{s.sops.namespace}/{s.sops.name}</span>: <span className="font-mono">{s.sops.keys.join(", ")}</span>
                <span className="text-muted"> · {s.sops.recipients.length} recipients · updated by {s.updatedBy ?? "?"}</span>
              </div>
            )}
            {s.needsReencryption && (
              <div className="text-warn">
                Recipients changed since this was encrypted{s.missingRecipients.length ? ` (${s.missingRecipients.length} missing` : " ("}
                {s.staleRecipients.length ? `${s.missingRecipients.length ? ", " : ""}${s.staleRecipients.length} no longer needed` : ""}): clusters without their key are held. Decrypt with your editor key or re-enter the values, then save.
              </div>
            )}
          </div>
          {viewer.canManage && (
            <details>
              <summary className="cursor-pointer text-sm text-brass">Edit</summary>
              <div className="mt-2">
                <ScopeEditor chartId={chartId} keys={data.keys} clusters={clusters} existing={s} />
              </div>
            </details>
          )}
        </Panel>
      ))}
      {viewer.canManage && data.keys.length > 0 && (
        <Panel title="Add a scope">
          <ScopeEditor chartId={chartId} keys={data.keys} clusters={clusters} />
        </Panel>
      )}
    </div>
  );
}
