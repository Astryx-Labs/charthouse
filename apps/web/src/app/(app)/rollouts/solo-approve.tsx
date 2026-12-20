"use client";

/**
 * Single-operator approval of a direct-driver plan (packages/domain/src/single-operator.ts): the owner of a
 * one-person organization approves their own helm/managed plan only after re-entering their password (or, without
 * one, having signed in within the last few minutes) and typing the cluster names. An in-page dialog inside the
 * rollout's action form: its confirm button submits `action=approve` with `password` and `phrase`, which go
 * straight to the API (never stored). The inputs are disabled while the dialog is closed, so other actions
 * never carry them.
 */
import { useEffect, useId, useRef, useState } from "react";

import { inputClass } from "@/components/ui";

const BTN = "inline-flex min-h-10 items-center justify-center rounded-md px-3.5 font-medium disabled:opacity-50";

export function SoloApprove({ label, confirm, disabled, className, pending, error }: { label: string; confirm: { phrase: string; password: boolean }; disabled?: boolean; className: string; pending: boolean; error: string | null }) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [phrase, setPhrase] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const was = useRef(false);
  const id = useId();

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      first.current?.focus();
    } else if (!open && d.open) d.close();
  }, [open]);

  // After a submit: the password never lingers; on success the dialog closes, on a refusal it stays with the reason.
  useEffect(() => {
    if (was.current && !pending) {
      setPassword("");
      if (!error) {
        setOpen(false);
        setPhrase("");
      }
    }
    was.current = pending;
  }, [pending, error]);

  const close = () => {
    if (pending) return;
    setOpen(false);
    setPassword("");
    setPhrase("");
  };
  const ready = phrase.trim() === confirm.phrase && (!confirm.password || password.length > 0);
  const many = confirm.phrase.includes(", ");

  return (
    <>
      <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)} className={className}>
        {label}
      </button>
      <dialog
        ref={dialog}
        role="alertdialog"
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-body`}
        onCancel={(e) => {
          e.preventDefault();
          close();
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) close();
        }}
        className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-line-strong bg-panel p-0 text-left text-sm font-normal text-fg shadow-2xl backdrop:bg-black/50"
      >
        <div className="space-y-3 px-5 pt-5">
          <h2 id={`${id}-title`} className="text-base font-semibold">
            Approve your own direct-driver plan?
          </h2>
          <div id={`${id}-body`} className="space-y-2 text-fg-2">
            <p>
              Single-operator mode is on. Helm and managed clusters have no Git review behind them, so this approval is the only gate before signed commands reach{" "}
              <span className="font-mono text-fg">{confirm.phrase}</span>. It&apos;s recorded in the rollout, the direct-delivery trail and the audit log as a single-operator approval.
            </p>
          </div>
          {confirm.password ? (
            <label className="block space-y-1.5">
              <span className="block font-medium">Your password</span>
              <input ref={first} type="password" name="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} disabled={!open} className={inputClass} />
            </label>
          ) : (
            <p className="text-muted">Your account has no password: the approval counts only if you signed in within the last 10 minutes. Sign out and in again first if it&apos;s been longer.</p>
          )}
          <label className="block space-y-1.5">
            <span className="block font-medium">
              Type <span className="font-mono">{confirm.phrase}</span> to confirm{many ? " (every cluster, as shown)" : ""}
            </span>
            <input
              ref={confirm.password ? undefined : first}
              name="phrase"
              value={phrase}
              onChange={(e) => setPhrase(e.target.value)}
              disabled={!open}
              autoComplete="off"
              spellCheck={false}
              className={`${inputClass} font-mono`}
            />
          </label>
          {error && open && (
            <p role="alert" className="text-break">
              {error}
            </p>
          )}
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-5 pt-4 pb-5">
          <button type="button" onClick={close} disabled={pending} className={`${BTN} border border-line-strong bg-panel text-fg hover:bg-hover`}>
            Cancel
          </button>
          <button type="submit" name="action" value="approve" disabled={!ready || pending} className={`${BTN} border border-break/50 bg-break/10 text-break hover:bg-break/20`}>
            {pending ? "Approving…" : "Approve as single operator"}
          </button>
        </div>
      </dialog>
    </>
  );
}
