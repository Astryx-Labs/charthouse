"use client";

/**
 * The chart's Secrets tab, client side. SOPS values are encrypted HERE, in the
 * browser, to the scope's age public keys before anything is sent; an editor's
 * age identity pasted to decrypt stays in this component's state (never sent,
 * never stored, gone when you leave the page).
 */
import type { ChartSecrets } from "@charthouse/contracts";
import { setPath } from "@charthouse/core/secrets";
import { decryptSops, encryptSecretManifest, encryptSops, isAgeIdentity } from "@charthouse/core/sops";
import { useState, useTransition } from "react";

import { Badge, inputClass } from "@/components/ui";

import { deleteScopeSecrets, saveScopeSecrets, saveSecretSettings, scopeTarget } from "./secrets-actions";

const btn = "inline-flex min-h-9 items-center rounded-md px-3 font-medium disabled:opacity-50";
const primary = `${btn} bg-accent text-on-accent hover:bg-accent/90`;
const secondary = `${btn} border border-line hover:bg-hover`;

type KeySpec = ChartSecrets["keys"][number];
type ScopeRow = ChartSecrets["scopes"][number];
type Scope = { kind: "environment" | "label" | "cluster"; value: string };
type ClusterOption = { id: string; name: string; environment: string | null };

export function SecretKeysForm({ chartId, keys, editors }: { chartId: string; keys: KeySpec[]; editors: ChartSecrets["editors"] }) {
  const [rows, setRows] = useState<KeySpec[]>(keys.length ? keys : [{ key: "", mode: "values", valuePath: null }]);
  const [eds, setEds] = useState(editors);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const save = () =>
    start(async () => {
      const out = await saveSecretSettings({ chartId, keys: rows.filter((r) => r.key.trim()).map((r) => ({ ...r, valuePath: r.valuePath?.trim() || null })), editors: eds.filter((e) => e.recipient.trim()) });
      setMsg(out.error ?? "Saved");
    });
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        {rows.map((r, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[1fr_10rem_1fr_auto]">
            <input aria-label="Key" value={r.key} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} placeholder="MAPBOX_TOKEN or auth.password" className={`${inputClass} font-mono`} />
            <select aria-label="Mode" value={r.mode} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, mode: e.target.value as KeySpec["mode"] } : x)))} className={inputClass}>
              <option value="values">into Helm values</option>
              <option value="secret">chart reads the Secret</option>
            </select>
            <input
              aria-label="Value path"
              value={r.valuePath ?? ""}
              onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, valuePath: e.target.value } : x)))}
              placeholder={r.mode === "secret" ? "value path for the Secret name, e.g. auth.existingSecret" : "value path (default: the key)"}
              className={`${inputClass} font-mono`}
            />
            <button type="button" onClick={() => setRows(rows.filter((_, j) => j !== i))} className={secondary}>
              Remove
            </button>
          </div>
        ))}
        <button type="button" onClick={() => setRows([...rows, { key: "", mode: "values", valuePath: null }])} className={secondary}>
          Add key
        </button>
      </div>
      <div className="space-y-2">
        <div className="text-xs text-muted">Editors: team members&apos; age public keys. Every SOPS document is also encrypted to them, so they can decrypt in this page to edit.</div>
        {eds.map((e, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[12rem_1fr_auto]">
            <input aria-label="Editor name" value={e.name} onChange={(ev) => setEds(eds.map((x, j) => (j === i ? { ...x, name: ev.target.value } : x)))} placeholder="alice" className={inputClass} />
            <input aria-label="Editor public key" value={e.recipient} onChange={(ev) => setEds(eds.map((x, j) => (j === i ? { ...x, recipient: ev.target.value } : x)))} placeholder="age1…" className={`${inputClass} font-mono`} />
            <button type="button" onClick={() => setEds(eds.filter((_, j) => j !== i))} className={secondary}>
              Remove
            </button>
          </div>
        ))}
        <button type="button" onClick={() => setEds([...eds, { name: "", recipient: "" }])} className={secondary}>
          Add editor
        </button>
      </div>
      <div className="flex items-center gap-3">
        <button type="button" disabled={pending} onClick={save} className={primary}>
          {pending ? "Saving…" : "Save keys"}
        </button>
        {msg && <span className="text-sm">{msg}</span>}
      </div>
    </div>
  );
}

/** Edit (or create) one scope: per key, External Secrets or a SOPS value encrypted in the browser. */
export function ScopeEditor({ chartId, keys, clusters, existing }: { chartId: string; keys: KeySpec[]; clusters: ClusterOption[]; existing?: ScopeRow }) {
  const [scope, setScope] = useState<Scope>(existing?.scope ?? { kind: "environment", value: "" });
  const initialBackend = (k: string) => (existing?.external?.keys.includes(k) ? "external" : existing?.sops?.keys.includes(k) ? "sops" : "none");
  const [backend, setBackend] = useState<Record<string, "none" | "external" | "sops">>(Object.fromEntries(keys.map((k) => [k.key, initialBackend(k.key)])));
  const [values, setValues] = useState<Record<string, string>>({});
  const [prefix, setPrefix] = useState(existing?.external?.prefixTemplate ?? "");
  const [nameTemplate, setNameTemplate] = useState(existing?.external?.nameTemplate ?? "");
  const [identity, setIdentity] = useState("");
  const [removeSops, setRemoveSops] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const decrypt = () =>
    start(async () => {
      if (!existing?.sops) return;
      try {
        if (!isAgeIdentity(identity)) throw new Error("Not an age identity (AGE-SECRET-KEY-1…)");
        const plain = (await decryptSops(existing.sops.document, [identity])) as { stringData?: Record<string, string> };
        setValues({ ...values, ...(plain.stringData ?? {}) });
        setMsg("Decrypted in your browser: edit and save to encrypt again to the current recipients.");
      } catch (err) {
        setMsg((err as Error).message);
      }
    });

  const save = () =>
    start(async () => {
      setMsg(null);
      try {
        const externalKeys = keys.filter((k) => backend[k.key] === "external").map((k) => k.key);
        const sopsKeys = keys.filter((k) => backend[k.key] === "sops").map((k) => k.key);
        const entered = Object.fromEntries(sopsKeys.filter((k) => values[k]).map((k) => [k, values[k]!]));
        let sops: { document: string; valuesDocument?: string | null } | null | undefined;
        if (removeSops || (!sopsKeys.length && existing?.sops)) sops = null;
        else if (Object.keys(entered).length) {
          const missing = sopsKeys.filter((k) => !values[k]);
          if (missing.length) throw new Error(`Enter every SOPS value (${missing.join(", ")}), or decrypt the current ones with your editor key first: the hub can't merge what it can't read.`);
          const { target, error } = await scopeTarget(chartId, scope);
          if (!target) throw new Error(error ?? "Couldn't get the recipients");
          const recipients = target.recipients.map((r) => r.recipient);
          if (!recipients.length) throw new Error("No age keys cover this scope: add the clusters' or environment's public keys in Settings → Secrets first");
          const document = await encryptSecretManifest({ name: target.secretName, namespace: target.namespace, values: entered, recipients });
          // For helm-secrets on Argo CD: the values-mode keys as an encrypted values file.
          let tree: Record<string, unknown> = {};
          for (const k of keys) if (k.mode === "values" && entered[k.key]) tree = setPath(tree, k.valuePath || k.key, entered[k.key]);
          const valuesDocument = Object.keys(tree).length ? await encryptSops(tree, { recipients }) : null;
          sops = { document, valuesDocument };
        } else if (sopsKeys.some((k) => !existing?.sops?.keys.includes(k))) {
          throw new Error("New SOPS keys need values: enter them (and the existing ones, or decrypt first)");
        }
        const out = await saveScopeSecrets({
          chartId,
          scope,
          external: externalKeys.length ? { keys: externalKeys, prefixTemplate: prefix.trim() || null, nameTemplate: nameTemplate.trim() || null } : null,
          ...(sops !== undefined ? { sops } : {}),
        });
        setValues({}); // plaintext leaves memory as soon as it's encrypted
        setMsg(out.error ?? "Saved (encrypted in your browser)");
      } catch (err) {
        setMsg((err as Error).message);
      }
    });

  return (
    <div className="space-y-3">
      {!existing && (
        <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
          <select aria-label="Scope" value={scope.kind} onChange={(e) => setScope({ kind: e.target.value as Scope["kind"], value: "" })} className={inputClass}>
            <option value="environment">Environment</option>
            <option value="label">Label group</option>
            <option value="cluster">Cluster</option>
          </select>
          {scope.kind === "cluster" ? (
            <select aria-label="Cluster" value={scope.value} onChange={(e) => setScope({ ...scope, value: e.target.value })} className={inputClass}>
              <option value="">Choose a cluster</option>
              {clusters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          ) : (
            <input aria-label="Scope value" value={scope.value} onChange={(e) => setScope({ ...scope, value: e.target.value })} placeholder={scope.kind === "environment" ? "prod" : "tier=edge"} className={inputClass} />
          )}
        </div>
      )}
      {keys.length === 0 && <p className="text-muted">Declare the chart&apos;s secret keys first.</p>}
      {keys.map((k) => (
        <div key={k.key} className="grid items-center gap-2 sm:grid-cols-[14rem_10rem_1fr]">
          <span className="font-mono text-sm">{k.key}</span>
          <select aria-label={`${k.key} backend`} value={backend[k.key]} onChange={(e) => setBackend({ ...backend, [k.key]: e.target.value as "none" | "external" | "sops" })} className={inputClass}>
            <option value="none">not set here</option>
            <option value="external">External Secrets</option>
            <option value="sops">SOPS value</option>
          </select>
          {backend[k.key] === "sops" ? (
            <input
              type="password"
              autoComplete="off"
              aria-label={`${k.key} value`}
              value={values[k.key] ?? ""}
              onChange={(e) => setValues({ ...values, [k.key]: e.target.value })}
              placeholder={existing?.sops?.keys.includes(k.key) ? "encrypted: leave empty to keep, or replace" : "value (encrypted in your browser)"}
              className={`${inputClass} font-mono`}
            />
          ) : backend[k.key] === "external" ? (
            <span className="text-xs text-muted">fetched by ESO from the cluster&apos;s store</span>
          ) : (
            <span />
          )}
        </div>
      ))}
      {Object.values(backend).includes("external") && (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1">
            <span className="block text-xs text-muted">Remote prefix (AWS / Vault / GCP)</span>
            <input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="{chart}/{environment}/" className={`${inputClass} font-mono`} />
          </label>
          <label className="space-y-1">
            <span className="block text-xs text-muted">Azure Key Vault name template</span>
            <input value={nameTemplate} onChange={(e) => setNameTemplate(e.target.value)} placeholder="{chart}-{environment}-{key}" className={`${inputClass} font-mono`} />
          </label>
        </div>
      )}
      {existing?.sops && (
        <div className="space-y-2 rounded-md border border-line p-3">
          <div className="text-xs text-muted">To view or edit the current SOPS values, paste your own age identity. It stays in this browser tab: never sent, never stored.</div>
          <div className="flex flex-wrap gap-2">
            <input type="password" autoComplete="off" aria-label="Your age identity" value={identity} onChange={(e) => setIdentity(e.target.value)} placeholder="AGE-SECRET-KEY-1…" className={`${inputClass} flex-1 font-mono`} />
            <button type="button" disabled={pending || !identity} onClick={decrypt} className={secondary}>
              Decrypt
            </button>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={removeSops} onChange={(e) => setRemoveSops(e.target.checked)} />
            Remove this scope&apos;s SOPS values
          </label>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={pending || !scope.value} onClick={save} className={primary}>
          {pending ? "Working…" : "Encrypt and save"}
        </button>
        {existing && (
          <button
            type="button"
            disabled={pending}
            onClick={() => start(async () => setMsg((await deleteScopeSecrets(chartId, existing.id)).error ?? "Deleted"))}
            className={secondary}
          >
            Delete scope
          </button>
        )}
        {msg && <span className="text-sm text-break">{msg}</span>}
      </div>
    </div>
  );
}

export function ReencryptBadge({ row }: { row: ScopeRow }) {
  if (!row.needsReencryption) return null;
  return <Badge tone="warning">needs re-encryption</Badge>;
}
