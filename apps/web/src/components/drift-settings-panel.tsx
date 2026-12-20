"use client";

/**
 * Drift settings as a slide-in panel (`?panel=drift-settings:cluster:<id>` or `…:environment:<name>`): look for drift,
 * compare live objects, the response, and the ignore rules (built-ins shown as Built-in; custom ones removable).
 * A cluster inherits its environment's settings unless it overrides them. Changing them needs Admin (cluster
 * changes); others see the controls disabled with the reason in our tooltip.
 */
import type { DriftResponse, DriftSettingsView } from "@charthouse/contracts";
import { useEffect, useState, type ReactNode } from "react";

import { loadDriftSettings, updateDriftSettings, type DriftSettingsData, type SettingsChange, type SettingsScope } from "@/lib/drift-actions";

import { DisabledReason } from "./disabled-reason";
import { SlidePanel } from "./slide-panel";
import { Tooltip } from "./tooltip";
import { Badge, inputClass } from "./ui";

const RESPONSE: Record<DriftResponse, { label: string; hint: string }> = {
  notify: { label: "Notify", hint: "An Issues entry and a notification." },
  notify_and_plan: { label: "Notify and plan a restore", hint: "Also drafts a restore rollout (or pull request) for approval. Never applies without one." },
  track: { label: "Track only", hint: "Listed on the Drift page; no Issues entry or notification." },
};
const FROM: Record<DriftSettingsView["from"]["enabled"], string> = { default: "default", environment: "from the environment", cluster: "set here" };

const H3 = ({ children }: { children: ReactNode }) => <h3 className="text-[11px] font-medium tracking-wider text-muted uppercase">{children}</h3>;

export function parseSettingsId(id: string): SettingsScope | null {
  const i = id.indexOf(":");
  const kind = id.slice(0, i);
  const rest = id.slice(i + 1);
  if (!rest) return null;
  return kind === "cluster" ? { kind: "cluster", clusterId: rest } : kind === "environment" ? { kind: "environment", environment: rest } : null;
}

function Toggle({ label, hint, value, from, own, onChange, disabled }: { label: string; hint: ReactNode; value: boolean; from: string; own: boolean | null; onChange: (v: boolean | null) => void; disabled: string | null }) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-md border border-line p-3 text-sm">
      <div className="min-w-0">
        <div className="font-medium">{label}</div>
        <div className="text-fg-2">{hint}</div>
        <div className="text-xs text-muted">
          {value ? "On" : "Off"} ({from})
        </div>
      </div>
      {disabled ? (
        <DisabledReason reason={disabled}>{value ? "Turn off" : "Turn on"}</DisabledReason>
      ) : (
        <div className="flex shrink-0 gap-2">
          <button type="button" onClick={() => onChange(!value)} className="inline-flex min-h-9 items-center rounded-md border border-line-strong px-3 hover:bg-hover">
            {value ? "Turn off" : "Turn on"}
          </button>
          {own !== null && (
            <button type="button" onClick={() => onChange(null)} className="inline-flex min-h-9 items-center rounded-md px-2 text-info hover:underline">
              Inherit
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function Body({ scope, s, onSaved }: { scope: SettingsScope; s: DriftSettingsView; onSaved: (s: DriftSettingsView) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [rule, setRule] = useState({ kind: "", path: "", namespace: "", label: "", note: "" });
  const locked = s.canChange.allowed ? null : (s.canChange.reason ?? "Needs Admin (cluster changes)");
  const save = async (change: SettingsChange) => {
    const r = await updateDriftSettings(scope, change);
    if (r.ok) {
      setError(null);
      onSaved(r.settings);
    } else setError(r.error);
  };
  const addRule = async () => {
    const t = (v: string) => v.trim() || null;
    await save({ addRule: { kind: t(rule.kind), path: rule.path.trim(), namespace: t(rule.namespace), label: t(rule.label), note: t(rule.note) } });
    setRule({ kind: "", path: "", namespace: "", label: "", note: "" });
  };

  return (
    <div className="space-y-5">
      {s.scope.kind === "cluster" && <p className="text-sm text-fg-2">Settings not set here come from {s.scope.environment ? `the ${s.scope.environment} environment` : "the defaults"}.</p>}
      {error && <p className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-sm text-break">{error}</p>}
      <section className="space-y-2">
        <Toggle label="Look for drift" hint="Compare releases Charthouse delivered or adopted with what runs. On by default for clusters with an agent." value={s.enabled} from={FROM[s.from.enabled]} own={s.own.enabled} onChange={(v) => save({ enabled: v })} disabled={locked} />
        <Toggle
          label="Compare live objects"
          hint="Live objects against the release manifest, as field paths only. Needs a newer agent: today's agents don't compare objects, so this has no effect until the cluster's agent is upgraded. Argo CD's OutOfSync works with any agent."
          value={s.compareObjects}
          from={FROM[s.from.compareObjects]}
          own={s.own.compareObjects}
          onChange={(v) => save({ compareObjects: v })}
          disabled={locked}
        />
      </section>
      <section className="space-y-2">
        <H3>Response</H3>
        <fieldset className="space-y-2" disabled={!!locked}>
          <legend className="sr-only">Response to drift</legend>
          {(Object.keys(RESPONSE) as DriftResponse[]).map((r) => (
            <label key={r} className={`flex gap-2.5 rounded-md border p-3 text-sm ${s.response === r ? "border-brass/60 bg-brass/5" : "border-line"} ${locked ? "opacity-60" : ""}`}>
              <input type="radio" name="drift-response" checked={s.response === r} onChange={() => save({ response: r })} className="mt-0.5" />
              <span>
                <span className="font-medium">{RESPONSE[r].label}</span>
                <span className="block text-fg-2">{RESPONSE[r].hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <p className="text-xs text-muted">
          {s.from.response === "cluster" ? "Set here." : `${FROM[s.from.response][0]!.toUpperCase()}${FROM[s.from.response].slice(1)}.`}
          {s.own.response && !locked && (
            <button type="button" onClick={() => save({ response: null })} className="ml-2 text-info hover:underline">
              Inherit
            </button>
          )}
        </p>
      </section>
      <section className="space-y-2">
        <H3>Ignore rules</H3>
        <p className="text-xs text-muted">Field paths that never count as drift. Applied to the paths agents report; label rules and the HPA replicas rule are applied by agents that compare objects.</p>
        <ul className="divide-y divide-line rounded-md border border-line text-sm">
          {s.rules.map((r) => (
            <li key={r.id} className="flex items-start justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <div className="font-mono text-[13px] break-all">{r.path}</div>
                <div className="text-xs text-muted">
                  {[r.kind, r.namespace ? `namespace ${r.namespace}` : null, r.label ? `label ${r.label}` : null, r.note].filter(Boolean).join(" · ") || "any object"}
                </div>
              </div>
              {r.source === "builtin" ? (
                <Badge>Built-in</Badge>
              ) : r.source !== s.scope.kind ? (
                <Badge>From the environment</Badge>
              ) : locked ? (
                <Badge>Custom</Badge>
              ) : (
                <Tooltip label={`Remove the rule for ${r.path}`} side="left">
                  <button type="button" aria-label={`Remove the rule for ${r.path}`} onClick={() => save({ removeRuleId: r.id })} className="inline-flex size-8 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-break">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </button>
                </Tooltip>
              )}
            </li>
          ))}
        </ul>
        {!locked && (
          <div className="space-y-2 rounded-md border border-line p-3">
            <div className="text-sm font-medium">Add a rule</div>
            <input className={inputClass} placeholder='Field path, e.g. spec.template.spec.containers[*].image or metadata.annotations["x/y"]' value={rule.path} onChange={(e) => setRule({ ...rule, path: e.target.value })} />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <input className={inputClass} placeholder="Kind (optional)" value={rule.kind} onChange={(e) => setRule({ ...rule, kind: e.target.value })} />
              <input className={inputClass} placeholder="Namespace glob (optional)" value={rule.namespace} onChange={(e) => setRule({ ...rule, namespace: e.target.value })} />
              <input className={inputClass} placeholder="Label key=value (optional)" value={rule.label} onChange={(e) => setRule({ ...rule, label: e.target.value })} />
            </div>
            <input className={inputClass} placeholder="Why (optional)" value={rule.note} onChange={(e) => setRule({ ...rule, note: e.target.value })} />
            <button type="button" onClick={addRule} disabled={!rule.path.trim()} className="inline-flex min-h-9 items-center rounded-md border border-line-strong px-3 hover:bg-hover disabled:opacity-50">
              Add rule
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

export function DriftSettingsPanel({ id }: { id: string }) {
  const scope = parseSettingsId(id);
  const [d, setD] = useState<DriftSettingsData | null>(null);
  useEffect(() => {
    let live = true;
    if (scope) loadDriftSettings(scope).then((x) => live && setD(x));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  const s = d?.ok ? d.settings : null;
  return (
    <SlidePanel
      title={s ? (s.scope.kind === "cluster" ? `Drift settings: ${s.scope.name}` : `Drift settings: ${s.scope.environment}`) : "Drift settings"}
      crumbs={
        <>
          Drift <span aria-hidden="true">/</span> Settings
        </>
      }
    >
      {!scope ? <p className="text-sm text-break">Unknown settings scope.</p> : !d ? <p className="text-sm text-muted">Loading…</p> : !d.ok ? <p className="text-sm text-break">{d.error}</p> : <Body scope={scope} s={d.settings} onSaved={(x) => setD({ ok: true, settings: x })} />}
    </SlidePanel>
  );
}
