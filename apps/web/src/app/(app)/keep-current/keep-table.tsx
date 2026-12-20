"use client";

import type { KeepCurrentEnvironment, KeepCurrentRow, KeepFollow, KeepMode } from "@charthouse/contracts";
import { FOLLOW_LABEL, MODE_LABEL } from "@charthouse/core/keep-current";
import { plural } from "@charthouse/core/format";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { useConfirm } from "@/components/confirm-dialog";
import { Badge } from "@/components/ui";

import { planKeepCurrentNow, saveKeepCurrentRows } from "./actions";
import { gateText } from "./gate";

const MODES: KeepMode[] = ["off", "propose", "auto"];
const FOLLOWS: KeepFollow[] = ["patch", "minor", "any"];
const key = (r: { chartId: string; environment: string }) => `${r.chartId}|${r.environment}`;
type Draft = { mode: KeepMode; follow: KeepFollow };
type Notice = { tone: "safe" | "break" | "info"; text: string; link?: { href: string; label: string } };

/**
 * Policy per chart × environment: mode and follow range, edited in place and saved together. After saving, the
 * catch-up offer ("N clusters behind; plan now?") asks in an in-page dialog. Read-only without `canManage`.
 */
export function KeepTable({ rows, environments, canManage, showChart = true }: { rows: KeepCurrentRow[]; environments: KeepCurrentEnvironment[]; canManage: boolean; showChart?: boolean }) {
  const router = useRouter();
  const { ask, dialog } = useConfirm();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [notices, setNotices] = useState<Notice[]>([]);
  const [pending, setPending] = useState(false);
  // Not a transition: the catch-up dialog's state must update while we wait for the answer.
  const start = (fn: () => Promise<void>) => {
    setPending(true);
    fn().finally(() => setPending(false));
  };
  const envOf = useMemo(() => new Map(environments.map((e) => [e.name, e])), [environments]);
  const valueOf = (r: KeepCurrentRow): Draft => drafts[key(r)] ?? { mode: r.mode, follow: r.follow };
  const dirty = rows.filter((r) => {
    const d = drafts[key(r)];
    return d && (d.mode !== r.mode || d.follow !== r.follow || !r.saved);
  });
  const set = (r: KeepCurrentRow, patch: Partial<Draft>) => setDrafts((all) => ({ ...all, [key(r)]: { ...valueOf(r), ...patch } }));

  const planNow = async (chartId: string, chart: string, environment: string, behind: number, target: string | null) => {
    const ok = await ask({
      title: `Plan ${chart} ${target ?? ""} for ${environment} now?`.replace("  ", " "),
      body: `${plural(behind, "cluster")} Charthouse delivers ${behind === 1 ? "is" : "are"} behind. Keep-current plans one rollout under ${environment}'s rules: Propose waits for approval; Auto-start approves it only for versions with no breaking or CRD changes and a passing scan policy.`,
      confirmLabel: "Plan now",
      danger: false,
    });
    if (!ok) return;
    const res = await planKeepCurrentNow({ chartId, environment });
    if (!res.ok) setNotices((n) => [...n, { tone: "break", text: `${chart} in ${environment}: ${res.error}` }]);
    else if (res.outcome.ref) setNotices((n) => [...n, { tone: "safe", text: `${chart} in ${environment}: ${res.outcome.message}`, link: { href: `/rollouts/${res.outcome.ref}`, label: `Open ${res.outcome.ref}` } }]);
    else setNotices((n) => [...n, { tone: "info", text: `${chart} in ${environment}: ${res.outcome.message}` }]);
    router.refresh();
  };

  const save = () =>
    start(async () => {
      const results = await saveKeepCurrentRows(dirty.map((r) => ({ chartId: r.chartId, chart: r.chart, environment: r.environment, ...valueOf(r) })));
      setDrafts({});
      setNotices(results.map((x) => (x.error ? { tone: "break" as const, text: `${x.chart} in ${x.environment}: ${x.error}` } : { tone: "safe" as const, text: `Saved ${x.chart} in ${x.environment}` })));
      router.refresh();
      // The catch-up offer, one row at a time.
      for (const x of results.filter((y) => !y.error && y.behind > 0)) await planNow(x.chartId, x.chart, x.environment, x.behind, x.target);
    });

  return (
    <div className="space-y-3">
      {dialog}
      <div className="overflow-x-auto rounded-xl border border-line bg-panel">
        <table className="w-full min-w-[960px] text-sm">
          <thead>
            <tr className="text-left text-[11px] font-medium tracking-wider text-muted uppercase">
              {showChart && <th scope="col" className="px-4 py-2.5 font-medium">Chart</th>}
              <th scope="col" className="px-4 py-2.5 font-medium">Environment</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Mode</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Follow</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Gate (from the environment)</th>
              <th scope="col" className="px-4 py-2.5 font-medium">Now</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const v = valueOf(r);
              const env = envOf.get(r.environment);
              return (
                <tr key={key(r)} className="border-t border-line align-top">
                  {showChart && (
                    <td className="px-4 py-3">
                      <Link href={`/charts/${r.chartId}?tab=policy`} className="font-medium hover:text-brass">
                        {r.chart}
                      </Link>
                      <div className="text-xs text-muted">
                        <span className="font-mono">{r.running.length ? `chart ${r.running.join(", ")}` : "not running here"}</span>
                        {r.runningImages.length > 0 && <span className="font-mono"> · images {r.runningImages.join(", ")}</span>}
                      </div>
                    </td>
                  )}
                  <td className="px-4 py-3">
                    <span className="font-mono">{r.environment}</span>
                    <div className="text-xs text-muted">{plural(r.clusters, "cluster")}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div role="radiogroup" aria-label={`Mode for ${r.chart} in ${r.environment}`} className="inline-flex rounded-md border border-line-strong p-0.5">
                      {MODES.map((m) => (
                        <button
                          key={m}
                          type="button"
                          role="radio"
                          aria-checked={v.mode === m}
                          disabled={!canManage || pending}
                          onClick={() => set(r, { mode: m })}
                          className={`min-h-8 rounded px-2.5 text-xs font-medium ${v.mode === m ? (m === "auto" ? "bg-accent text-on-accent" : m === "propose" ? "bg-info/15 text-fg" : "bg-hover text-fg") : "text-fg-2 hover:text-fg"} disabled:cursor-default`}
                        >
                          {MODE_LABEL[m]}
                        </button>
                      ))}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <select
                      aria-label={`Versions to follow for ${r.chart} in ${r.environment}`}
                      value={v.follow}
                      disabled={!canManage || pending}
                      onChange={(e) => set(r, { follow: e.target.value as KeepFollow })}
                      className="min-h-8 rounded-md border border-line bg-ink px-2 text-sm text-fg disabled:opacity-70"
                    >
                      {FOLLOWS.map((f) => (
                        <option key={f} value={f}>
                          {FOLLOW_LABEL[f]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-4 py-3 text-xs text-fg-2">{gateText(env)}</td>
                  <td className="px-4 py-3 text-xs">
                    <div className="space-y-1">
                      {r.pending ? (
                        <div>
                          <Link href={`/rollouts/${r.pending.ref}`} className="text-brass hover:underline">
                            {r.pending.ref}
                          </Link>{" "}
                          <span className="text-muted">
                            → <span className="font-mono">{r.pending.version}</span>, {r.pending.status}
                          </span>
                        </div>
                      ) : r.target ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone="warning">
                            {plural(r.behind, "cluster")} behind {r.target}
                          </Badge>
                          {canManage && r.saved && r.mode !== "off" && (
                            <button type="button" disabled={pending} onClick={() => start(() => planNow(r.chartId, r.chart, r.environment, r.behind, r.target))} className="text-brass hover:underline">
                              Plan now…
                            </button>
                          )}
                        </div>
                      ) : r.delivered > 0 ? (
                        <span className="text-safe">current ({FOLLOW_LABEL[v.follow]})</span>
                      ) : null}
                      {r.imageAutomation.map((a) => (
                        <div key={`${a.cluster}-${a.kind}`} className="text-muted">
                          {a.cluster}: images by {a.kind === "flux" ? "Flux image automation" : "Argo CD Image Updater"}
                          {a.owner === "charthouse" && " (handed over to Charthouse)"}
                        </div>
                      ))}
                      {r.note && <div className="text-muted">{r.note}</div>}
                      {r.updatedBy && <div className="text-muted">set by {r.updatedBy}</div>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {canManage && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={save} disabled={pending || dirty.length === 0} className="inline-flex min-h-10 items-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50">
            {pending ? "Saving…" : dirty.length > 1 ? `Save ${dirty.length} changes` : "Save"}
          </button>
          {dirty.length > 0 && <span className="text-xs text-muted">{plural(dirty.length, "unsaved change")}</span>}
        </div>
      )}
      {notices.length > 0 && (
        <ul aria-live="polite" className="space-y-1 text-sm">
          {notices.map((n, i) => (
            <li key={i} className={n.tone === "break" ? "text-break" : n.tone === "safe" ? "text-safe" : "text-fg-2"}>
              {n.text}
              {n.link && (
                <>
                  {" "}
                  <Link href={n.link.href} className="text-brass hover:underline">
                    {n.link.label}
                  </Link>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
