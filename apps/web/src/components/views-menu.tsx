"use client";

/**
 * "Views: All ▾" in a list page's header: your saved views and the ones shared with the organization,
 * which one you open the page with (your default), and "Save view…" for the current filters. Everything
 * happens in in-page dialogs; views are the page's filter query string (core/list-filter canonical form).
 */

import type { ListPageId, SavedView } from "@charthouse/contracts";
import { canonicalQuery, type ListPageDef } from "@charthouse/core/list-filter";
import { LIST_PAGES } from "@charthouse/core/list-pages";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { changeView, makeDefaultView, removeView, saveView } from "@/lib/view-actions";

import { useConfirm } from "./confirm-dialog";
import { Tooltip } from "./tooltip";
import { inputClass } from "./ui";

const BTN = "inline-flex min-h-10 items-center gap-1.5 rounded-md border border-line-strong bg-panel px-3.5 font-medium hover:bg-hover";

export function ViewsMenu({ page, views, canShare }: { page: ListPageId; views: SavedView[]; canShare: boolean }) {
  const def = LIST_PAGES[page] as ListPageDef;
  const sp = useSearchParams();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState<null | { edit?: SavedView }>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const { ask, dialog: confirmDialog } = useConfirm();
  const menu = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  const current = canonicalQuery(def, sp.toString());
  const active = views.find((v) => v.query === current) ?? null;
  const path = (q: string) => (q ? `${def.path}?${q}` : `${def.path}?noview=1`);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("a,button")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onDown = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);

  const run = (fn: () => Promise<{ ok: boolean; message?: string }>) =>
    startTransition(async () => {
      const r = await fn();
      setMessage(r.ok ? null : (r.message ?? "Something went wrong"));
      if (r.ok) router.refresh();
    });

  const mine = views.filter((v) => v.mine);
  const shared = views.filter((v) => !v.mine);

  const row = (v: SavedView) => (
    <li key={v.id} className="flex items-center gap-1 rounded-md hover:bg-hover">
      <Link href={path(v.query)} role="menuitem" onClick={() => setOpen(false)} aria-current={active?.id === v.id ? "true" : undefined} className="min-w-0 flex-1 truncate px-2.5 py-1.5 text-sm">
        {active?.id === v.id && <span aria-hidden="true">✓ </span>}
        {v.name}
        {v.shared && <span className="ml-1.5 text-xs text-muted">{v.mine ? "shared" : `by ${v.owner.name}`}</span>}
      </Link>
      <Tooltip label={v.isDefault ? "Your default: opening the page shows it" : "Open the page with this view"} side="left">
        <button type="button" aria-pressed={v.isDefault} aria-label={v.isDefault ? `${v.name} is your default view; stop using it as default` : `Make ${v.name} your default view`} onClick={() => run(() => makeDefaultView(page, v.isDefault ? null : v.id))} className={`inline-flex size-7 items-center justify-center rounded ${v.isDefault ? "text-brass" : "text-muted hover:text-fg"}`}>
          <span aria-hidden="true">{v.isDefault ? "★" : "☆"}</span>
        </button>
      </Tooltip>
      {v.canEdit && (
        <>
          <Tooltip label="Rename or share" side="left">
            <button type="button" aria-label={`Edit ${v.name}`} onClick={() => (setOpen(false), setSaving({ edit: v }))} className="inline-flex size-7 items-center justify-center rounded text-muted hover:text-fg">
              <span aria-hidden="true">✎</span>
            </button>
          </Tooltip>
          <Tooltip label="Delete view" side="left">
            <button
              type="button"
              aria-label={`Delete ${v.name}`}
              onClick={async () => {
                setOpen(false);
                if (await ask({ title: `Delete the view “${v.name}”?`, body: v.shared ? "It's shared: it goes away for everyone in the organization." : "Only the saved filters go; nothing else changes.", confirmLabel: "Delete view", danger: true })) run(() => removeView(page, v.id));
              }}
              className="inline-flex size-7 items-center justify-center rounded text-muted hover:text-break"
            >
              <span aria-hidden="true">✕</span>
            </button>
          </Tooltip>
        </>
      )}
    </li>
  );

  return (
    <div className="relative flex flex-wrap items-center gap-2">
      <button ref={button} type="button" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen((o) => !o)} className={BTN}>
        <span className="text-muted">Views:</span> {active ? active.name : current ? "Unsaved filters" : "All"}
        <span aria-hidden="true" className="text-muted">
          ▾
        </span>
      </button>
      <button type="button" onClick={() => setSaving({})} disabled={!current} className={`${BTN} disabled:opacity-50`}>
        Save view…
      </button>
      {message && (
        <p role="alert" className="w-full text-xs text-break">
          {message}
        </p>
      )}
      {open && (
        <div ref={menu} id={menuId} role="menu" aria-label="Saved views" className="absolute top-full right-0 z-40 mt-1.5 w-72 rounded-xl border border-line-strong bg-panel p-1.5 shadow-2xl">
          <ul className="space-y-0.5">
            <li>
              <Link href={`${def.path}?noview=1`} role="menuitem" onClick={() => setOpen(false)} aria-current={!current ? "true" : undefined} className="block rounded-md px-2.5 py-1.5 text-sm hover:bg-hover">
                {!current && <span aria-hidden="true">✓ </span>}All {def.noun}
              </Link>
            </li>
          </ul>
          {mine.length > 0 && <p className="px-2.5 pt-2 pb-1 text-[11px] uppercase tracking-wide text-muted">Yours</p>}
          <ul className="space-y-0.5">{mine.map(row)}</ul>
          {shared.length > 0 && <p className="px-2.5 pt-2 pb-1 text-[11px] uppercase tracking-wide text-muted">Shared with the organization</p>}
          <ul className="space-y-0.5">{shared.map(row)}</ul>
          {views.length === 0 && <p className="px-2.5 py-2 text-xs text-muted">No saved views yet. Filter the list, then “Save view…”.</p>}
        </div>
      )}
      {saving && (
        <SaveDialog
          edit={saving.edit}
          canShare={canShare}
          onClose={() => setSaving(null)}
          onSave={async (v) => {
            const r = saving.edit
              ? await changeView(page, { id: saving.edit.id, name: v.name, shared: canShare ? v.shared : undefined, ...(v.useCurrent ? { query: current } : {}) })
              : await saveView({ page, name: v.name, query: current, shared: canShare && v.shared, isDefault: v.isDefault });
            if (r.ok && saving.edit && v.isDefault !== saving.edit.isDefault) await makeDefaultView(page, v.isDefault ? saving.edit.id : null);
            if (r.ok) router.refresh();
            return r.ok ? null : r.message;
          }}
        />
      )}
      {confirmDialog}
    </div>
  );
}

function SaveDialog({ edit, canShare, onClose, onSave }: { edit?: SavedView; canShare: boolean; onClose: () => void; onSave: (v: { name: string; shared: boolean; isDefault: boolean; useCurrent: boolean }) => Promise<string | null | undefined> }) {
  const ref = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(edit?.name ?? "");
  const [shared, setShared] = useState(edit?.shared ?? false);
  const [isDefault, setIsDefault] = useState(edit?.isDefault ?? false);
  const [useCurrent, setUseCurrent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    nameRef.current?.focus();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={`${id}-t`}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-xl border border-line-strong bg-panel p-0 text-sm text-fg shadow-2xl backdrop:bg-black/50"
    >
      <form
        className="space-y-4 p-5"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!name.trim()) return setError("Give the view a name.");
          setBusy(true);
          const err = await onSave({ name: name.trim(), shared, isDefault, useCurrent });
          setBusy(false);
          if (err) setError(err);
          else onClose();
        }}
      >
        <h2 id={`${id}-t`} className="text-base font-semibold">
          {edit ? `Edit “${edit.name}”` : "Save view"}
        </h2>
        <label className="block space-y-1.5">
          <span className="block font-medium">Name</span>
          <input ref={nameRef} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} className={inputClass} placeholder="e.g. Prod, exploited" />
        </label>
        {edit && (
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={useCurrent} onChange={(e) => setUseCurrent(e.target.checked)} className="mt-1" />
            <span>Replace its filters with the ones on the page now</span>
          </label>
        )}
        <label className={`flex items-start gap-2 ${canShare ? "" : "text-muted"}`}>
          <input type="checkbox" checked={shared} disabled={!canShare} onChange={(e) => setShared(e.target.checked)} className="mt-1" />
          <span>
            Share with the organization
            <span className="block text-xs text-muted">{canShare ? "Everyone sees it in their Views menu; only owners and admins can change it." : "Owners and admins can share views."}</span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} className="mt-1" />
          <span>
            Make it my default
            <span className="block text-xs text-muted">Opening this page applies it, shown as filters you can clear.</span>
          </span>
        </label>
        {error && (
          <p role="alert" className="text-break">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="inline-flex min-h-10 items-center rounded-md border border-line-strong px-3.5 font-medium hover:bg-hover">
            Cancel
          </button>
          <button type="submit" disabled={busy} className="inline-flex min-h-10 items-center rounded-md bg-accent px-3.5 font-medium text-on-accent hover:bg-accent/90 disabled:opacity-50">
            {busy ? "Saving…" : edit ? "Save changes" : "Save view"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
