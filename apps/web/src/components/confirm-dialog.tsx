"use client";

/**
 * In-page confirmation dialogs.
 *
 * Never use the browser's native `window.confirm`, `alert` or `prompt` in the web UI: embedded
 * browsers dismiss them silently (returning false/null), which once swallowed an approval on prod.
 * Use `ConfirmSubmit` for a form button, or `useConfirm` for code that needs an answer first.
 *
 * Built on the native `<dialog>` with `showModal()`: the browser traps focus, makes the rest of the
 * page inert and closes it on Escape.
 */

import { useCallback, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject } from "react";

import { inputClass } from "./ui";

export type ConfirmOptions = {
  /** Dialog heading. Defaults to the body's first question ("Remove x?"), the rest becoming the body. */
  title?: string;
  body?: ReactNode;
  /** Confirm button text. Defaults to the trigger button's text, or "Confirm". */
  confirmLabel?: string;
  /** Destructive action: red confirm button, and focus starts on Cancel. */
  danger?: boolean;
};

const BTN = "inline-flex min-h-10 items-center justify-center rounded-md px-3.5 font-medium disabled:opacity-50";
const CONFIRM = {
  primary: "bg-accent text-on-accent hover:bg-accent/90",
  danger: "border border-break/50 bg-break/10 text-break hover:bg-break/20",
};

/** Split "Remove x? It goes away." into a title and body when no title is given. */
export function splitConfirm(opts: ConfirmOptions): { title: string; body: ReactNode } {
  if (opts.title) return { title: opts.title, body: opts.body };
  if (typeof opts.body === "string") {
    const i = opts.body.indexOf("?");
    if (i > 0 && i < 160) return { title: opts.body.slice(0, i + 1), body: opts.body.slice(i + 1).trim() || null };
    return { title: "Please confirm", body: opts.body };
  }
  return { title: "Please confirm", body: opts.body };
}

function toOptions(confirm: ConfirmOptions | string): ConfirmOptions {
  return typeof confirm === "string" ? { body: confirm } : confirm;
}

/** Opens/closes a `<dialog>` and moves focus to the right button once it's shown. */
function useModal(open: boolean, dialog: RefObject<HTMLDialogElement | null>, focus: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      focus.current?.focus();
    } else if (!open && d.open) d.close();
  }, [open, dialog, focus]);
}

function Shell({
  dialogRef,
  title,
  body,
  danger,
  onCancel,
  children,
}: {
  dialogRef: RefObject<HTMLDialogElement | null>;
  title: string;
  body: ReactNode;
  danger?: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <dialog
      ref={dialogRef}
      role={danger ? "alertdialog" : "dialog"}
      aria-labelledby={`${id}-title`}
      aria-describedby={body ? `${id}-body` : undefined}
      // Escape fires "cancel"; keep our state in step with the browser closing it.
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      // A click on the backdrop lands on the <dialog> itself.
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-line-strong bg-panel p-0 text-left text-sm font-normal text-fg shadow-2xl backdrop:bg-black/50"
    >
      <div className="space-y-2 px-5 pt-5">
        <h2 id={`${id}-title`} className="text-base font-semibold">
          {title}
        </h2>
        {body && (
          <div id={`${id}-body`} className="text-fg-2">
            {body}
          </div>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 px-5 pt-4 pb-5">{children}</div>
    </dialog>
  );
}

type SubmitProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "onClick"> & {
  /** Ask first. A string is the dialog body (its first question becomes the title). Omit to submit directly. */
  confirm?: ConfirmOptions | string | null;
};

/**
 * A submit button that asks in an in-page dialog before submitting. The dialog's confirm button is
 * itself a submit button of the same form, with the same name/value/formAction, so server actions and
 * `useActionState` work unchanged.
 */
export function ConfirmSubmit({ confirm, children, ...button }: SubmitProps) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  const opts = confirm ? toOptions(confirm) : null;
  const danger = opts?.danger ?? true;
  useModal(open, dialog, danger ? cancel : ok);

  if (!opts) {
    return (
      <button type="submit" {...button}>
        {children}
      </button>
    );
  }
  const { title, body } = splitConfirm(opts);
  // The submission attributes belong on the dialog's confirm button, the one that actually submits.
  const { name, value, formAction, formNoValidate, formMethod, formEncType, formTarget, form, disabled, ...trigger } = button;
  return (
    <>
      <button type="button" {...trigger} form={form} disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {children}
      </button>
      <Shell dialogRef={dialog} title={title} body={body} danger={danger} onCancel={() => setOpen(false)}>
        <button ref={cancel} type="button" onClick={() => setOpen(false)} className={`${BTN} border border-line-strong bg-panel text-fg hover:bg-hover`}>
          Cancel
        </button>
        <button
          ref={ok}
          type="submit"
          name={name}
          value={value}
          formAction={formAction}
          formNoValidate={formNoValidate}
          formMethod={formMethod}
          formEncType={formEncType}
          formTarget={formTarget}
          form={form}
          disabled={disabled}
          // Closing doesn't remove the button, so the browser still submits the form with it.
          onClick={() => setOpen(false)}
          className={`${BTN} ${danger ? CONFIRM.danger : CONFIRM.primary}`}
        >
          {opts.confirmLabel ?? (typeof children === "string" ? children : "Confirm")}
        </button>
      </Shell>
    </>
  );
}

type Request = { opts: ConfirmOptions; input?: { label: string; placeholder?: string }; resolve: (v: string | null) => void };

/**
 * Ask before running code: `const { ask, askText, dialog } = useConfirm()`, render `{dialog}`, then
 * `if (!(await ask("Delete x?"))) return;`. `askText` replaces `window.prompt`.
 */
export function useConfirm() {
  const [req, setReq] = useState<Request | null>(null);
  const [text, setText] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const danger = req ? (req.opts.danger ?? !req.input) : false;
  useModal(!!req, dialog, req?.input ? input : danger ? cancel : ok);

  const finish = useCallback(
    (v: string | null) => {
      req?.resolve(v);
      setReq(null);
    },
    [req],
  );

  const ask = useCallback((confirm: ConfirmOptions | string) => new Promise<boolean>((resolve) => setReq({ opts: toOptions(confirm), resolve: (v) => resolve(v !== null) })), []);
  const askText = useCallback(
    (opts: ConfirmOptions & { label: string; placeholder?: string }) =>
      new Promise<string | null>((resolve) => {
        setText("");
        setReq({ opts: { danger: false, ...opts }, input: { label: opts.label, placeholder: opts.placeholder }, resolve });
      }),
    [],
  );

  const { title, body } = req ? splitConfirm(req.opts) : { title: "", body: null };
  const node = (
    <Shell dialogRef={dialog} title={title} body={body} danger={danger} onCancel={() => finish(null)}>
      {req?.input && (
        <form
          id="confirm-dialog-input"
          className="w-full"
          onSubmit={(e) => {
            e.preventDefault();
            finish(text);
          }}
        >
          <label className="block space-y-1.5">
            <span className="block font-medium">{req.input.label}</span>
            <input ref={input} value={text} onChange={(e) => setText(e.target.value)} placeholder={req.input.placeholder} className={inputClass} />
          </label>
        </form>
      )}
      <button ref={cancel} type="button" onClick={() => finish(null)} className={`${BTN} border border-line-strong bg-panel text-fg hover:bg-hover`}>
        Cancel
      </button>
      <button ref={ok} type="button" onClick={() => finish(text)} className={`${BTN} ${danger ? CONFIRM.danger : CONFIRM.primary}`}>
        {req?.opts.confirmLabel ?? "Confirm"}
      </button>
    </Shell>
  );
  return { ask, askText, dialog: node };
}

/**
 * A destructive action that needs its target's name typed first (deregister a cluster, delete a chart).
 * The trigger opens an in-page dialog; the confirm button stays disabled until the typed text matches
 * `name` exactly. `onConfirm` runs the action and returns an error message to show in the dialog, or null.
 */
export function TypeToConfirm({
  name,
  title,
  body,
  confirmLabel,
  trigger,
  triggerClassName,
  disabled,
  onConfirm,
}: {
  name: string;
  title: string;
  body: ReactNode;
  confirmLabel: string;
  trigger: ReactNode;
  triggerClassName?: string;
  disabled?: boolean;
  onConfirm: () => Promise<string | null>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  useModal(open, dialog, input);
  const matches = text.trim() === name;
  const close = () => {
    if (busy) return;
    setOpen(false);
    setText("");
    setError(null);
  };
  const submit = async () => {
    if (!matches || busy) return;
    setBusy(true);
    setError(null);
    const err = await onConfirm().catch((e: unknown) => (e instanceof Error ? e.message : "Something went wrong"));
    setBusy(false);
    if (err) setError(err);
    else {
      setOpen(false);
      setText("");
    }
  };
  return (
    <>
      <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => setOpen(true)} className={triggerClassName}>
        {trigger}
      </button>
      <Shell dialogRef={dialog} title={title} body={body} danger onCancel={close}>
        <form
          className="w-full space-y-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label htmlFor={`${id}-name`} className="block font-medium">
            Type <span className="font-mono">{name}</span> to confirm
          </label>
          <input id={`${id}-name`} ref={input} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} className={`${inputClass} font-mono`} />
          {error && (
            <p role="alert" className="text-break">
              {error}
            </p>
          )}
        </form>
        <button type="button" onClick={close} disabled={busy} className={`${BTN} border border-line-strong bg-panel text-fg hover:bg-hover`}>
          Cancel
        </button>
        <button type="button" onClick={() => void submit()} disabled={!matches || busy} className={`${BTN} ${CONFIRM.danger}`}>
          {busy ? "Working…" : confirmLabel}
        </button>
      </Shell>
    </>
  );
}
