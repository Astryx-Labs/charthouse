import { ACTION_LABEL, ACTIONS, TOKEN_LEVEL_LABEL } from "@charthouse/core/access";
import type { Metadata } from "next";

import { ErrorNotice, PageHeader, Panel } from "@/components/ui";
import { errorMessage } from "@/lib/errors";
import { api } from "@/lib/rpc";
import { getViewer } from "@/lib/session";

import { CheckAccessForm } from "./check-form";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Check access" };

/** Settings › Teams and access › Check access: who can do what, and why (API access.check). */
export default async function CheckAccessPage() {
  const viewer = await getViewer();
  let error: string | null = null;
  let subjects: Awaited<ReturnType<ReturnType<typeof api>["access"]["subjects"]>> = { people: [], tokens: [] };
  let clusters: { id: string; name: string; environment: string | null }[] = [];
  try {
    [subjects, clusters] = await Promise.all([api().access.subjects(), api().clusters.list()]);
  } catch (err) {
    error = errorMessage(err);
  }
  const environments = [...new Set(clusters.map((c) => c.environment).filter((e): e is string => !!e))].sort();
  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/settings", label: "Settings" },
          { href: "/settings/access", label: "Teams and access" },
        ]}
        title="Check access"
        subtitle={`Who can do what, and why. Also shown wherever an action is disabled.${viewer.canManage ? "" : " You can check yourself and your own tokens; owners and admins can check anyone."}`}
      />
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Panel>
        <CheckAccessForm
          defaultWho={viewer.id ? `user:${viewer.id}` : ""}
          subjects={{
            people: subjects.people.map((p) => ({ value: p.id, label: `${p.name}${p.id === viewer.id ? " (you)" : ""}` })),
            tokens: subjects.tokens.map((t) => ({ value: t.id, label: `${t.name} (${TOKEN_LEVEL_LABEL[t.level]}, ${t.creator})` })),
          }}
          actions={ACTIONS.filter((a) => a !== "read").map((a) => ({ value: a, label: ACTION_LABEL[a] }))}
          clusters={clusters.map((c) => ({ value: c.id, label: c.name }))}
          environments={environments}
        />
      </Panel>
      <p className="text-sm text-muted">
        Migration: existing members became Operator organization-wide and owners and admins stayed as they were. Existing API tokens keep working as &quot;Full (legacy)&quot; until they expire or are replaced; the token list flags them.
      </p>
    </div>
  );
}
