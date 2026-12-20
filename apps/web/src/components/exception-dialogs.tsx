"use client";

/**
 * "Accept with a reason": the in-page dialogs that accept a misconfiguration finding, renew an acceptance and
 * revoke one. Native `<dialog>` with `showModal()` like confirm-dialog.tsx (focus trapped, page inert, Escape
 * closes); never the browser's confirm/prompt.
 */

import type { AcceptInput, ExceptionPolicy, ReasonKind } from "@charthouse/contracts";
import { defaultDays, isHigh, maxDays, MIN_REASON, REASON_KINDS, REASON_LABEL } from "@charthouse/core/exceptions";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { acceptFinding, renewException, revokeException, type ExceptionResult } from "@/lib/exception-actions";

import { inputClass } from "./ui";

type Severity = "critical" | "high" | "medium" | "low";

const BTN = "inline-flex min-h-10 items-center justify-center rounded-md px-3.5 font-medium disabled:opacity-50";
const SECONDARY = `${BTN} border border-line-strong bg-panel text-fg hover:bg-hover`;
const PRIMARY = `${BTN} bg-accent text-on-accent hover:bg-accent/90`;
const DANGER = `${BTN} border border-break/50 bg-break/10 text-break hover:bg-break/20`;
const SEG = "inline-flex min-h-9 cursor-pointer items-center rounded-md border px-3 text-sm has-[:checked]:border-info has-[:checked]:bg-info/10 has-[:checked]:text-fg has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-info";
const SEG_OFF = "border-line-strong bg-panel text-fg-2 hover:bg-hover";

const DAY = 86_400_000;

export function Dialog({ open, onClose, title, intro, children, footer, wide }: { open: boolean; onClose: () => void; title: string; intro?: ReactNode; children: ReactNode; footer: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={`${id}-title`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className={`m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] ${wide ? "max-w-xl" : "max-w-md"} overflow-y-auto rounded-xl border border-line-strong bg-panel p-0 text-left text-sm font-normal text-fg shadow-2xl backdrop:bg-black/50`}
    >
      <div className="space-y-1.5 px-5 pt-5">
        <h2 id={`${id}-title`} className="text-base font-semibold">
          {title}
        </h2>
        {intro && <div className="text-fg-2">{intro}</div>}
      </div>
      <div className="space-y-4 px-5 pt-4">{children}</div>
      <div className="flex flex-wrap items-center justify-end gap-2 px-5 pt-4 pb-5">{footer}</div>
    </dialog>
  );
}

const Legend = ({ children }: { children: ReactNode }) => <legend className="mb-1.5 text-[11px] font-medium tracking-wider text-muted uppercase">{children}</legend>;

/** Reason kind + reason text, shared by accept and renew. */
function ReasonFields({ kind, setKind, text, setText, name }: { kind: ReasonKind; setKind: (k: ReasonKind) => void; text: string; setText: (t: string) => void; name: string }) {
  const id = useId();
  const short = text.trim().length < MIN_REASON;
  return (
    <fieldset>
      <Legend>Why</Legend>
      <div role="radiogroup" aria-label="Kind of reason" className="mb-2 flex flex-wrap gap-1.5">
        {REASON_KINDS.map((k) => (
          <label key={k} className={`${SEG} ${SEG_OFF}`}>
            <input type="radio" name={`${name}-kind`} value={k} checked={kind === k} onChange={() => setKind(k)} className="sr-only" />
            {REASON_LABEL[k]}
          </label>
        ))}
      </div>
      <label htmlFor={`${id}-reason`} className="sr-only">
        Reason
      </label>
      <textarea id={`${id}-reason`} value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={2000} aria-describedby={`${id}-hint`} className={inputClass} placeholder="What makes this safe here, and who checked it" />
      <p id={`${id}-hint`} className={`mt-1 text-xs ${short && text.length > 0 ? "text-warn" : "text-muted"}`}>
        Required, at least {MIN_REASON} characters ({text.trim().length} so far). People see it next to the finding and in the audit log.
      </p>
    </fieldset>
  );
}

type ExpiryChoice = { days: number } | { date: string };

/** 30 / 90 / 180 days or a date; options past the policy's maximum are off. */
function ExpiryFields({ value, onChange, severity, policy, name }: { value: ExpiryChoice; onChange: (v: ExpiryChoice) => void; severity: Severity; policy: ExceptionPolicy; name: string }) {
  const max = maxDays(severity, policy);
  const minDate = new Date(Date.now() + DAY).toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + max * DAY).toISOString().slice(0, 10);
  const id = useId();
  return (
    <fieldset>
      <Legend>Expires</Legend>
      <div role="radiogroup" aria-label="Expires" className="flex flex-wrap items-center gap-1.5">
        {[30, 90, 180].map((d) => (
          <label key={d} className={`${SEG} ${SEG_OFF}`}>
            <input type="radio" name={`${name}-exp`} checked={"days" in value && value.days === d} disabled={d > max} onChange={() => onChange({ days: d })} className="sr-only" />
            {d} days
          </label>
        ))}
        <label className={`${SEG} ${SEG_OFF}`}>
          <input type="radio" name={`${name}-exp`} checked={"date" in value} onChange={() => onChange({ date: maxDate < minDate ? minDate : new Date(Date.now() + Math.min(60, max) * DAY).toISOString().slice(0, 10) })} className="sr-only" />
          Pick a date
        </label>
        {"date" in value && (
          <>
            <label htmlFor={`${id}-date`} className="sr-only">
              Expiry date
            </label>
            <input id={`${id}-date`} type="date" value={value.date} min={minDate} max={maxDate} onChange={(e) => onChange({ date: e.target.value })} className={`${inputClass} w-auto`} />
          </>
        )}
      </div>
      <p className="mt-1 text-xs text-muted">
        On expiry it&apos;s failing again and appears in Issues 7 days before. {isHigh(severity) ? "High and critical" : "Medium and low"} can be accepted for {max} days at most (a policy setting).
      </p>
    </fieldset>
  );
}

const expiryInput = (v: ExpiryChoice) => ("days" in v ? { days: v.days } : { expiresAt: new Date(`${v.date}T23:59:59Z`).toISOString() });
const expiryLabel = (v: ExpiryChoice) => ("days" in v ? `${v.days} days` : `until ${v.date}`);

function ApproverNote({ severity, policy }: { severity: Severity; policy: ExceptionPolicy }) {
  const high = isHigh(severity);
  const rule = policy.secondApprover;
  let text: string;
  if (!high || rule === "never") text = "Your acceptance takes effect now.";
  else if (rule === "high_everywhere") text = "High and critical need a second owner or admin to approve it before it applies; if you're the only member, it's recorded as a solo-owner acceptance.";
  else text = "High and critical in production need a second owner or admin to approve it before it applies; elsewhere it takes effect now. If you're the only member, it's recorded as a solo-owner acceptance.";
  return (
    <p className="rounded-md border border-line bg-panel-2 px-3 py-2 text-xs text-fg-2">
      {text} Recorded with your name, the scope and the reason.
    </p>
  );
}

function Result({ r }: { r: ExceptionResult | null }) {
  if (!r?.error) return null;
  return (
    <p role="alert" className="mr-auto max-w-xs text-xs text-break">
      {r.error}
    </p>
  );
}

// ---------------------------------------------------------------------------
// Accept

export type ScopeOption = {
  id: string;
  scope: AcceptInput["scope"];
  label: ReactNode;
  sub: ReactNode;
  input: Pick<AcceptInput, "release" | "object" | "container" | "chart">;
  /** Chart-wide and the viewer may not: shown, not selectable. */
  disabled?: boolean;
};

/**
 * "Accept…" for a finding: what it covers (`options`, the first selected), why, and when it expires. The
 * trigger is a small text button; `onDone` gets the outcome message.
 */
export function AcceptButton({
  rule,
  title,
  severity,
  options,
  policy,
  label = "Accept…",
  className,
  ariaLabel,
}: {
  rule: string;
  title: string;
  severity: Severity;
  options: ScopeOption[];
  policy: ExceptionPolicy;
  label?: string;
  className?: string;
  ariaLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const first = options.find((o) => !o.disabled)?.id ?? "";
  const [scope, setScope] = useState(first);
  const [kind, setKind] = useState<ReasonKind>("compensating_control");
  const [text, setText] = useState("");
  const [expiry, setExpiry] = useState<ExpiryChoice>({ days: defaultDays(severity, policy) });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExceptionResult | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const name = useId();
  const chosen = options.find((o) => o.id === scope);

  const submit = async () => {
    if (!chosen) return;
    setBusy(true);
    const r = await acceptFinding({ rule, scope: chosen.scope, ...chosen.input, reasonKind: kind, reason: text.trim(), ...expiryInput(expiry) });
    setBusy(false);
    setResult(r);
    if (r.ok) {
      setOpen(false);
      setDone(r.message ?? "Accepted.");
    }
  };

  if (done) return <span className="text-xs text-safe">{done}</span>;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={ariaLabel} className={className ?? "inline-flex min-h-8 items-center rounded-md border border-line-strong bg-panel px-2.5 text-xs hover:bg-hover"}>
        {label}
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        wide
        title={`Accept "${title}"`}
        intro="It stops counting as failing and stops holding rollouts, until it expires or you revoke it. Charthouse keeps checking it."
        footer={
          <>
            <Result r={result} />
            <button type="button" onClick={() => setOpen(false)} className={SECONDARY}>
              Cancel
            </button>
            <button type="button" onClick={submit} disabled={busy || !chosen || text.trim().length < MIN_REASON} className={PRIMARY}>
              {busy ? "Accepting…" : `Accept for ${expiryLabel(expiry)}`}
            </button>
          </>
        }
      >
        <fieldset>
          <Legend>What it covers</Legend>
          <div className="space-y-1.5">
            {options.map((o) => (
              <label key={o.id} className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 has-[:checked]:border-info has-[:checked]:bg-info/5 border-line ${o.disabled ? "cursor-not-allowed opacity-60" : "hover:bg-hover"}`}>
                <input type="radio" name={`${name}-scope`} value={o.id} checked={scope === o.id} disabled={o.disabled} onChange={() => setScope(o.id)} className="mt-1" />
                <span className="min-w-0">
                  <span className="block font-medium">{o.label}</span>
                  <span className="block text-xs break-words text-muted">{o.sub}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <ReasonFields kind={kind} setKind={setKind} text={text} setText={setText} name={name} />
        <ExpiryFields value={expiry} onChange={setExpiry} severity={severity} policy={policy} name={name} />
        <ApproverNote severity={severity} policy={policy} />
      </Dialog>
    </>
  );
}

// ---------------------------------------------------------------------------
// Renew and revoke

export function RenewButton({ id, title, severity, policy, reasonKind, reason, onDone }: { id: string; title: string; severity: Severity; policy: ExceptionPolicy; reasonKind: ReasonKind; reason: string; onDone: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ReasonKind>(reasonKind);
  const [text, setText] = useState(reason);
  const [expiry, setExpiry] = useState<ExpiryChoice>({ days: defaultDays(severity, policy) });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExceptionResult | null>(null);
  const name = useId();
  const submit = async () => {
    setBusy(true);
    const r = await renewException({ id, reasonKind: kind, reason: text.trim(), ...expiryInput(expiry) });
    setBusy(false);
    setResult(r);
    if (r.ok) {
      setOpen(false);
      onDone(r.message ?? "Renewed.");
    }
  };
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className={PRIMARY}>
        Renew for {defaultDays(severity, policy)} days…
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        wide
        title={`Renew "${title}"`}
        intro="The reason is asked again (prefilled with the current one): check it still holds."
        footer={
          <>
            <Result r={result} />
            <button type="button" onClick={() => setOpen(false)} className={SECONDARY}>
              Cancel
            </button>
            <button type="button" onClick={submit} disabled={busy || text.trim().length < MIN_REASON} className={PRIMARY}>
              {busy ? "Renewing…" : `Renew for ${expiryLabel(expiry)}`}
            </button>
          </>
        }
      >
        <ReasonFields kind={kind} setKind={setKind} text={text} setText={setText} name={name} />
        <ExpiryFields value={expiry} onChange={setExpiry} severity={severity} policy={policy} name={name} />
        <ApproverNote severity={severity} policy={policy} />
      </Dialog>
    </>
  );
}

export function RevokeButton({ id, title, onDone }: { id: string; title: string; onDone: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ExceptionResult | null>(null);
  const fieldId = useId();
  const submit = async () => {
    setBusy(true);
    const r = await revokeException(id, note.trim());
    setBusy(false);
    setResult(r);
    if (r.ok) {
      setOpen(false);
      onDone(r.message ?? "Revoked.");
    }
  };
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" className={SECONDARY}>
        Revoke…
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Revoke the acceptance of "${title}"?`}
        intro="The finding counts as failing again right away, and holds rollouts where a policy says so."
        footer={
          <>
            <Result r={result} />
            <button type="button" onClick={() => setOpen(false)} className={SECONDARY}>
              Cancel
            </button>
            <button type="button" onClick={submit} disabled={busy || note.trim().length < 3} className={DANGER}>
              {busy ? "Revoking…" : "Revoke"}
            </button>
          </>
        }
      >
        <label htmlFor={fieldId} className="block space-y-1.5">
          <span className="block font-medium">A short note</span>
          <input id={fieldId} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Fixed in 0.4.2, no longer needed" className={inputClass} />
          <span className="block text-xs text-muted">Kept in the history and the audit log.</span>
        </label>
      </Dialog>
    </>
  );
}
