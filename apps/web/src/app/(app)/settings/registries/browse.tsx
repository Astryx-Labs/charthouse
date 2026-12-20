"use client";

import { useState, useTransition } from "react";

import { inputClass } from "@/components/ui";

import { checkRegistry, listRegistryTags, resolveRegistryTags, type CheckResult, type DigestResult, type TagsResult } from "./actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";

/** Check access to a registry and browse a repository's tags, resolving digests on demand. */
export function RegistryBrowser({ registries }: { registries: { id: string; name: string; url: string }[] }) {
  const [id, setId] = useState(registries[0]?.id ?? "");
  const [repository, setRepository] = useState("");
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [tags, setTags] = useState<TagsResult | null>(null);
  const [digests, setDigests] = useState<Record<string, DigestResult>>({});
  const [checking, startCheck] = useTransition();
  const [listing, startList] = useTransition();
  const [resolving, startResolve] = useTransition();

  const reset = () => {
    setCheck(null);
    setTags(null);
    setDigests({});
  };
  const resolve = (list: string[]) =>
    startResolve(async () => {
      if (!tags?.repository) return;
      const out = await resolveRegistryTags(id, tags.repository, list);
      setDigests((prev) => ({ ...prev, ...Object.fromEntries(out.map((d) => [d.tag, d])) }));
    });

  if (registries.length === 0) return <p className="text-muted">Add a registry first.</p>;
  return (
    <div className="space-y-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!repository.trim()) return;
          setDigests({});
          startList(async () => setTags(await listRegistryTags(id, repository)));
        }}
      >
        <label className="space-y-1">
          <span className="block text-xs text-muted">Registry</span>
          <select
            value={id}
            onChange={(e) => {
              setId(e.target.value);
              reset();
            }}
            className={`${inputClass.replace("w-full", "w-auto")} py-1.5`}
          >
            {registries.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} ({r.url})
              </option>
            ))}
          </select>
        </label>
        <label className="min-w-0 flex-1 space-y-1">
          <span className="block text-xs text-muted">Repository (optional for a check)</span>
          <input value={repository} onChange={(e) => setRepository(e.target.value)} placeholder="acme/api" className={`${inputClass} py-1.5 font-mono`} />
        </label>
        <button type="button" disabled={checking} onClick={() => startCheck(async () => setCheck(await checkRegistry(id, repository)))} className={`${btn} border border-line hover:bg-panel-2`}>
          {checking ? "Checking…" : "Check access"}
        </button>
        <button type="submit" disabled={listing || !repository.trim()} className={`${btn} bg-accent text-on-accent hover:bg-accent/90`}>
          {listing ? "Listing…" : "Browse tags"}
        </button>
      </form>

      {check && <p className={`text-sm ${check.ok ? "text-safe" : "text-break"}`}>{check.message}</p>}
      {tags?.error && <p className="text-sm text-break">{tags.error}</p>}

      {tags?.tags && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted">
              <span className="font-mono">{tags.repository}</span>: {tags.total} tags{tags.truncated ? `, newest ${tags.tags.length} shown` : ""}. Click a tag for its digest.
            </p>
            {tags.tags.length > 0 && (
              <button type="button" disabled={resolving} onClick={() => resolve(tags.tags!.slice(0, 20))} className={`${btn} border border-line text-sm hover:bg-panel-2`}>
                {resolving ? "Resolving…" : "Resolve newest 20"}
              </button>
            )}
          </div>
          {tags.tags.length === 0 ? (
            <p className="text-muted">No tags.</p>
          ) : (
            <ul className="divide-y divide-line rounded-md border border-line">
              {tags.tags.map((tag) => {
                const d = digests[tag];
                return (
                  <li key={tag} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                    <button type="button" disabled={resolving} onClick={() => resolve([tag])} className="font-mono text-sm hover:text-brass">
                      {tag}
                    </button>
                    <span className="min-w-0 break-all font-mono text-xs text-muted">{d ? (d.error ? <span className="text-break">{d.error}</span> : (d.digest ?? "tag not found")) : ""}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
