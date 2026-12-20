import { plural } from "@charthouse/core/format";
import type { CrdDiff } from "@charthouse/contracts";
import Link from "next/link";
import { notFound } from "next/navigation";

import { YamlView } from "@/components/yaml-view";
import { Badge, ErrorNotice, PageHeader, Panel, SeverityBadge, fmtDate } from "@/components/ui";
import { errorMessage, isNotFound } from "@/lib/errors";
import { api } from "@/lib/rpc";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ name: string }>; searchParams: Promise<{ to?: string }> };

export async function generateMetadata({ params }: Props) {
  return { title: decodeURIComponent((await params).name) };
}

export default async function CrdPage({ params, searchParams }: Props) {
  const name = decodeURIComponent((await params).name);
  const client = api();
  let crd;
  try {
    crd = await client.crds.get({ name });
  } catch (err) {
    if (isNotFound(err)) notFound();
    throw err;
  }

  const { to } = await searchParams;
  const revisions = crd.revisions;
  const toIndex = Math.max(0, revisions.findIndex((r) => r.id === to));
  const toRev = revisions[toIndex];
  const fromRev = revisions[toIndex + 1];

  // Severity of each revision against the one before it, for the timeline badges.
  const pairs = revisions.map((r, i) => (revisions[i + 1] ? client.crds.diff({ toRevisionId: r.id, fromRevisionId: revisions[i + 1]!.id }) : Promise.resolve(null)));
  const diffs = await Promise.allSettled(pairs);
  const diffAt = (i: number): CrdDiff | null => {
    const d = diffs[i];
    return d?.status === "fulfilled" ? d.value : null;
  };
  const diff = toRev && fromRev ? diffAt(toIndex) : null;
  const diffError = toRev && fromRev && diffs[toIndex]?.status === "rejected" ? errorMessage((diffs[toIndex] as PromiseRejectedResult).reason) : null;
  const base = `/crds/${encodeURIComponent(name)}`;

  const count = (k: CrdDiff["severity"]) => diff?.changes.filter((c) => c.severity === k).length ?? 0;
  const RANK = { breaking: 2, warning: 1, safe: 0 } as const;
  const changes = diff ? [...diff.changes].sort((a, b) => RANK[b.severity] - RANK[a.severity]) : [];
  const breaking = changes.filter((c) => c.severity === "breaking");
  // Version removals and storage moves need a storage migration; schema tightening needs existing objects checked.
  const needsMigration = changes.some((c) => c.path === "storage" || /^version .* (removed|no longer served)/.test(c.message));

  return (
    <div className="space-y-6">
      <PageHeader
        crumbs={[
          { href: "/crds", label: "CRDs" },
          { href: base, label: crd.kind },
        ]}
        title={<span className="break-all font-mono text-xl">{crd.name}</span>}
        subtitle={`${crd.kind} · ${crd.scope} · shipped by ${crd.charts.join(", ") || "no chart"} · ${plural(crd.revisionCount, "revision")}`}
      />

      {revisions.length === 0 ? (
        <Panel>
          <p className="text-muted">No revisions recorded for this CRD.</p>
        </Panel>
      ) : (
        <div className="flex flex-wrap items-start gap-6">
          <Panel title="Revisions" className="flex-[1_1_20rem]" flush>
            <ol className="space-y-1 p-2">
              {revisions.map((r, i) => {
                const sev = diffAt(i)?.severity;
                const active = r.id === toRev?.id;
                return (
                  <li key={r.id}>
                    <Link
                      href={`${base}?to=${r.id}`}
                      aria-current={active ? "true" : undefined}
                      className={`block rounded-md border px-3 py-2.5 ${active ? "border-brass/60 bg-ink" : "border-transparent hover:bg-hover"}`}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span>
                          {r.chart ?? "standalone"} {r.chartVersion && <span className="font-mono">{r.chartVersion}</span>}
                          {r.subchart && <span className="block text-xs text-muted">via subchart {r.subchart}</span>}
                          {r.templated && <span className="block text-xs text-info">extracted from a template (best effort)</span>}
                        </span>
                        {sev ? <SeverityBadge severity={sev} /> : !revisions[i + 1] ? <Badge>first</Badge> : null}
                      </span>
                      <span className="mt-1 flex flex-wrap justify-between gap-x-3 font-mono text-xs text-muted">
                        <span>
                          served {r.servedVersions.join(", ")} · storage {r.storageVersion ?? "none"}
                        </span>
                        <span>{fmtDate(r.createdAt)}</span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ol>
          </Panel>

          <div className="min-w-0 flex-[999_1_34rem] space-y-4">
            {!fromRev ? (
              <Panel title="First revision">
                <p className="text-muted">Nothing to compare: this is the oldest revision Charthouse has. Applying it to a cluster without the CRD is a plain create.</p>
              </Panel>
            ) : diffError ? (
              <ErrorNotice>{diffError}</ErrorNotice>
            ) : (
              diff && (
                <Panel
                  title={
                    <span className="font-mono">
                      {fromRev.chartVersion ?? fromRev.digest.slice(0, 12)} → {toRev?.chartVersion ?? toRev?.digest.slice(0, 12)}
                    </span>
                  }
                  action={
                    <span className="flex items-center gap-3 text-xs text-muted">
                      {count("breaking")} breaking · {count("warning")} warning · {count("safe")} safe
                      <SeverityBadge severity={diff.severity} />
                    </span>
                  }
                  flush
                >
                  {changes.length === 0 ? (
                    <p className="p-4 text-muted">Identical manifests.</p>
                  ) : (
                    <ul className="divide-y divide-line/70 px-4">
                      {changes.map((c, i) => (
                        <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5">
                          <span className="w-20 shrink-0">
                            <SeverityBadge severity={c.severity} />
                          </span>
                          <code className="w-56 shrink-0 truncate font-mono text-xs text-muted" title={c.path}>
                            {c.path || "."}
                          </code>
                          <span className="min-w-48 flex-1">{c.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Panel>
              )
            )}

            {breaking.length > 0 && (
              <div className="rounded-lg border border-break/40 bg-break/5 px-4 py-3">
                <p className="font-semibold text-break">
                  {breaking.length} breaking change{breaking.length === 1 ? "" : "s"} for clusters on {fromRev?.chartVersion ?? "the earlier revision"}
                </p>
                <p className="mt-1 leading-relaxed text-fg-2">
                  Helm won&apos;t apply this CRD on upgrade, so it has to be applied ahead of the release.{" "}
                  {needsMigration
                    ? "Objects stored as a removed or replaced version need a storage migration first, and a rollout asks for an explicit acknowledgement."
                    : "The schema got stricter: existing objects that don't satisfy it will be rejected on their next update, so check them before rolling out."}
                </p>
              </div>
            )}

            {crd.manifest && toIndex === 0 && (
              <Panel title="Manifest" action={<span className="font-mono text-xs text-muted">{toRev?.digest}</span>}>
                <YamlView source={crd.manifest} maxHeight="28rem" />
              </Panel>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
