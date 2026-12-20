"use client";

/**
 * A drifted release as a slide-in panel (`?panel=drift:<clusterId>|<namespace>|<name>`): delivered vs live, the
 * live objects' field paths (never values), what happened, and the three actions (Restore what Charthouse
 * delivered, Accept as the new baseline, Snooze) as radio options with a reason. Viewers see the buttons disabled
 * with the reason in our tooltip.
 */
import type { DriftDetail, DriftKind, DriftSeverity } from "@charthouse/contracts";
import { driftSettingsPanel, rolloutPanel } from "@charthouse/core/panel-stack";
import { useEffect, useState, type ReactNode } from "react";

import { DRIVER_LABEL } from "@/lib/drift-labels";
import { acceptDrift, loadDriftPanel, restoreDrift, snoozeDrift, type DriftPanelData } from "@/lib/drift-actions";

import { DisabledReason } from "./disabled-reason";
import { PanelLink, SlidePanel } from "./slide-panel";
import { RelativeTime } from "./time";
import { Badge, inputClass } from "./ui";



const SEVERITY_TONE: Record<DriftSeverity, "breaking" | "warning" | "info"> = { breaking: "breaking", warning: "warning", notice: "info" };
export function DriftSeverityBadge({ severity }: { severity: DriftSeverity }) {
  return (
    <Badge tone={SEVERITY_TONE[severity]} className="font-medium">
      {severity}
    </Badge>
  );
}

const NEEDS: Record<"values" | "objects" | "flux", string> = {
  values: "Values changed: needs a newer agent (it sends a keyed values fingerprint)",
  objects: "Objects edited: needs a newer agent (it compares live objects with the release manifest)",
  flux: "Flux paused or not Ready: needs a newer agent (it reports the HelmRelease's suspend and Ready)",
};

const H3 = ({ children }: { children: ReactNode }) => <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{children}</h3>;
const TONE_DOT: Record<string, string> = { info: "bg-info", warning: "bg-warn", breaking: "bg-break", safe: "bg-safe" };

type Action = "restore" | "accept" | "snooze";
const BUTTON: Record<Action, string> = { restore: "Plan restore", accept: "Accept", snooze: "Snooze" };

function inDays(n: number) {
  return new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
}

function Body({ d, onChanged }: { d: DriftDetail; onChanged: () => void }) {
  const [action, setAction] = useState<Action>(d.actions.restore.allowed ? "restore" : "snooze");
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState(inDays(7));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string; ref?: string | null } | null>(null);
  const gate = d.actions[action];
  const onlyPaused = d.kinds.every((k) => k === "paused");

  const submit = async () => {
    if (!d.namespace) return;
    const ref = { clusterId: d.clusterId, namespace: d.namespace, name: d.name };
    setBusy(true);
    const r = action === "restore" ? await restoreDrift(ref, reason) : action === "accept" ? await acceptDrift(ref, reason) : await snoozeDrift(ref, reason, new Date(`${until}T00:00:00Z`).toISOString());
    setBusy(false);
    setResult(r.ok ? { ok: true, text: r.message, ref: r.ref } : { ok: false, text: r.error });
    if (r.ok) {
      setReason("");
      onChanged();
    }
  };

  const rows: [string, ReactNode, ReactNode][] = [
    ["Chart version", d.delivered?.version ?? "—", <span key="v" className={d.kinds.includes("version") ? "text-break" : ""}>{d.live?.version ?? "—"}</span>],
    ["Values fingerprint", d.delivered?.valuesFingerprint ?? "not recorded", d.live?.valuesFingerprint ?? (d.needsNewerAgent.includes("values") ? "needs a newer agent" : "—")],
    ["Helm revision", d.delivered?.revision ?? "—", <span key="r" className={d.kinds.includes("outside") ? "text-warn" : ""}>{d.live?.revision ?? "—"}</span>],
    ["Status", "deployed", d.live?.status ?? "—"],
  ];

  return (
    <div className="space-y-5">
      {d.snoozed && (
        <p className="rounded-md border border-line bg-panel-2 px-3 py-2 text-sm">
          Snoozed by {d.snoozed.by} until {d.snoozed.until.slice(0, 10)}: {d.snoozed.reason}. It comes back sooner if the drift changes.
        </p>
      )}
      {d.tracked && <p className="rounded-md border border-line bg-panel-2 px-3 py-2 text-sm">This cluster tracks drift only: no Issues entry and no notification.</p>}
      {d.restoreRef && (
        <p className="rounded-md border border-info/40 bg-info/5 px-3 py-2 text-sm">
          A restore is planned:{" "}
          <PanelLink entry={rolloutPanel(d.restoreRef)} className="font-mono text-info hover:underline">
            {d.restoreRef}
          </PanelLink>
          . It waits for an approval.
        </p>
      )}

      <section className="space-y-2">
        <H3>What drifted</H3>
        <ul className="space-y-1.5 text-sm">
          {d.findings.map((f, i) => (
            <li key={i} className="flex gap-2">
              <DriftSeverityBadge severity={f.severity} />
              <span className="min-w-0">
                <span className="font-medium">{f.title}</span> <span className="text-fg-2">{f.detail}</span>
              </span>
            </li>
          ))}
        </ul>
        {d.needsNewerAgent.length > 0 && (
          <ul className="space-y-0.5 text-xs text-muted">
            {d.needsNewerAgent.map((n) => (
              <li key={n}>{NEEDS[n]}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <H3>Delivered vs live</H3>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted">
              <th className="py-1 font-normal" />
              <th className="py-1 font-normal">{d.delivered?.accepted ? "Accepted baseline" : "Charthouse delivered"}</th>
              <th className="py-1 font-normal">Live</th>
            </tr>
          </thead>
          <tbody className="font-mono text-[13px]">
            {rows.map(([label, a, b]) => (
              <tr key={label} className="border-t border-line">
                <td className="py-1.5 pr-3 font-sans text-muted">{label}</td>
                <td className="py-1.5 pr-3">{a}</td>
                <td className="py-1.5">{b}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-xs text-muted">Charthouse never sees release values: agents send a keyed fingerprint it can only compare, and live objects as field paths, never their contents.</p>
      </section>

      {(d.objects.length > 0 || d.kinds.includes("objects")) && (
        <section className="space-y-2">
          <H3>Live objects</H3>
          {d.objects.length === 0 ? (
            <p className="text-sm text-muted">The objects that differ aren&apos;t named in this report.</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {d.objects.map((o) => (
                <li key={`${o.kind}/${o.namespace}/${o.name}`}>
                  <span className="font-medium">
                    {o.kind}/{o.name}
                  </span>
                  {o.namespace && <span className="text-muted"> in {o.namespace}</span>}
                  {o.fieldPaths.length > 0 && (
                    <ul className="mt-0.5 ml-3 font-mono text-xs text-fg-2">
                      {o.fieldPaths.map((p) => (
                        <li key={p}>{p}</li>
                      ))}
                      {o.pathsTruncated && <li className="font-sans text-muted">more paths not listed</li>}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {d.objectsTruncated && <p className="text-xs text-muted">More objects differ than the agent lists.</p>}
        </section>
      )}

      {d.gitPaths.length > 0 && (
        <section className="space-y-2">
          <H3>Edited in Git</H3>
          <ul className="font-mono text-xs text-fg-2">
            {d.gitPaths.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
          {d.gitCheckedAt && <RelativeTime iso={d.gitCheckedAt} prefix="checked " className="text-xs text-muted" />}
        </section>
      )}

      <section className="space-y-2">
        <H3>What happened</H3>
        <ol className="space-y-2 text-sm">
          {d.timeline.map((e, i) => (
            <li key={i} className="flex gap-2.5">
              <span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${TONE_DOT[e.tone]}`} />
              <span className="min-w-0">
                <span className="text-fg-2">{e.message}</span>
                <RelativeTime iso={e.at} className="ml-2 text-xs text-muted" />
              </span>
            </li>
          ))}
        </ol>
      </section>

      <section className="space-y-3">
        <H3>Resolve</H3>
        <fieldset className="space-y-2">
          <legend className="sr-only">What to do</legend>
          {(["restore", "accept", "snooze"] as const).map((a) => (
            <label key={a} className={`flex gap-2.5 rounded-md border p-3 text-sm ${action === a ? "border-brass/60 bg-brass/5" : "border-line"}`}>
              <input type="radio" name="drift-action" value={a} checked={action === a} onChange={() => setAction(a)} className="mt-0.5" />
              <span className="min-w-0">
                <span className="font-medium">{a === "restore" ? "Restore what Charthouse delivered" : a === "accept" ? "Accept as the new baseline" : "Snooze"}</span>
                <span className="block text-fg-2">{a === "restore" ? (onlyPaused ? "Nothing to restore: it's only paused or out of sync. Resume or sync it where it's paused." : d.restoreNote) : a === "accept" ? d.acceptNote : "Hide it from Drift and Issues until a date. It comes back sooner if anything else changes."}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {action === "snooze" && (
          <label className="block space-y-1 text-sm">
            <span className="font-medium">Until</span>
            <input type="date" className={inputClass} value={until} min={inDays(1)} max={inDays(90)} onChange={(e) => setUntil(e.target.value)} />
          </label>
        )}
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Reason</span>
          <textarea className={inputClass} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Recorded in the audit log" />
        </label>
        {result && (
          <p role="status" className={`rounded-md border px-3 py-2 text-sm ${result.ok ? "border-safe/40 bg-safe/5" : "border-break/40 bg-break/5 text-break"}`}>
            {result.text}{" "}
            {result.ref && (
              <PanelLink entry={rolloutPanel(result.ref)} className="font-mono text-info hover:underline">
                Open {result.ref}
              </PanelLink>
            )}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {!gate.allowed ? (
            <DisabledReason reason={gate.reason ?? "Not allowed"}>{BUTTON[action]}</DisabledReason>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={busy || reason.trim().length < 3 || (action === "restore" && onlyPaused)}
              className="inline-flex min-h-10 items-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50"
            >
              {busy ? "Working…" : BUTTON[action]}
            </button>
          )}
          <PanelLink entry={driftSettingsPanel({ kind: "cluster", clusterId: d.clusterId })} className="text-sm text-info hover:underline">
            Drift settings for {d.cluster}
          </PanelLink>
        </div>
        <p className="text-xs text-muted">{d.approvers}</p>
      </section>
    </div>
  );
}

export function DriftPanel({ id }: { id: string }) {
  const [d, setD] = useState<DriftPanelData | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    loadDriftPanel(id).then((x) => live && setD(x));
    return () => {
      live = false;
    };
  }, [id, tick]);
  const x = d?.ok ? d.drift : null;
  return (
    <SlidePanel
      title={x ? x.name : "Drift"}
      crumbs={
        <>
          Drift <span aria-hidden="true">/</span> Review
        </>
      }
      meta={
        x ? (
          <>
            <DriftSeverityBadge severity={x.severity} />
            <span className="text-xs text-muted">
              {x.namespace} · {x.cluster}
              {x.environment ? ` (${x.environment})` : ""} · {DRIVER_LABEL[x.driver]}
            </span>
          </>
        ) : undefined
      }
    >
      {!d ? <p className="text-sm text-muted">Loading…</p> : !d.ok ? <p className="text-sm text-break">{d.error}</p> : <Body d={d.drift} onChanged={() => setTick((t) => t + 1)} />}
    </SlidePanel>
  );
}
