import type { ApiToken } from "@charthouse/contracts";
import type { Metadata } from "next";

import { NEW_TOKEN_LEVELS, TOKEN_LEVEL_HELP, TOKEN_LEVEL_LABEL } from "@charthouse/core/access";

import { Tooltip } from "@/components/tooltip";
import { Badge, ErrorNotice, fmtDate, PageHeader, Panel, Table } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";

import { CreateToken, RevokeToken } from "./forms";

export const metadata: Metadata = { title: "API tokens" };
export const dynamic = "force-dynamic";

const TONE = { active: "safe", expired: "warning", revoked: "muted" } as const;

export default async function ApiTokensPage() {
  let tokens: ApiToken[] = [];
  let clusters: { id: string; name: string; environment: string | null }[] = [];
  let error: string | null = null;
  try {
    [tokens, clusters] = await Promise.all([api().tokens.list(), api().clusters.list()]);
  } catch (err) {
    error = errorMessage(err);
  }
  const environments = [...new Set(clusters.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  const legacy = tokens.filter((t) => t.legacy && t.state === "active").length;
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[{ href: "/settings", label: "Settings" }]}
        title="API tokens"
        subtitle="Tokens get only the access you pick, never more than yours. Send them as Authorization: Bearer chk_… to the API; each is shown only once."
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {legacy > 0 && (
        <p className="rounded-lg border border-warn/40 bg-warn/5 px-4 py-3 text-fg-2">
          {legacy === 1 ? "One token was" : `${legacy} tokens were`} made before access levels: Full (legacy) acts with all of your access except what no token may do (approve, people, drivers and opt-ins). Replace {legacy === 1 ? "it" : "them"} with a token that has just the level it needs.
        </p>
      )}
      <Panel title="New token">
        <CreateToken levels={NEW_TOKEN_LEVELS.map((l) => ({ value: l, label: TOKEN_LEVEL_LABEL[l], help: TOKEN_LEVEL_HELP[l] }))} environments={environments} clusters={clusters.map((c) => ({ value: c.id, label: c.name }))} />
      </Panel>
      <Panel title={`Your tokens (${tokens.length})`} flush>
        {tokens.length === 0 ? (
          <p className="p-4 text-muted">No tokens yet.</p>
        ) : (
          <Table head={["Name", "Access", "Scope", "Token", "Expires", "Last used", ""]} minWidth={860}>
            {tokens.map((t) => (
              <tr key={t.id}>
                <td>
                  <div className="font-medium">{t.name}</div>
                  <Badge tone={TONE[t.state]}>{t.state}</Badge>
                </td>
                <td className="whitespace-nowrap">
                  {t.legacy ? (
                    <Tooltip fromServer label={TOKEN_LEVEL_HELP.legacy} side="top" wrap>
                      <span tabIndex={0}>
                        <Badge tone="warning">{TOKEN_LEVEL_LABEL.legacy}</Badge>
                      </span>
                    </Tooltip>
                  ) : (
                    TOKEN_LEVEL_LABEL[t.level]
                  )}
                </td>
                <td className="text-fg-2">{t.scopeText}</td>
                <td className="font-mono text-xs">{t.prefix}…</td>
                <td className="whitespace-nowrap">{t.expiresAt ? fmtDate(t.expiresAt) : <span className="text-muted">never</span>}</td>
                <td className="whitespace-nowrap">{t.lastUsedAt ? fmtDate(t.lastUsedAt) : <span className="text-muted">never</span>}</td>
                <td className="text-right">{t.state === "active" && <RevokeToken id={t.id} name={t.name} />}</td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
  );
}
