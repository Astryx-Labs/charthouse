"use client";

import { useRouter } from "next/navigation";
import { useActionState, useEffect, useState, type FormEvent, type ReactNode } from "react";

import { Field, inputClass } from "@/components/ui";

import { saveGithubAppId, type ActionState } from "./actions";

import { primaryBtn, secondaryBtn } from "./styles";

/** Re-render the server page every few seconds while something is being waited for (live checks, first report, merge). */
export function AutoRefresh({ ms = 5000 }: { ms?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, ms);
    return () => clearInterval(t);
  }, [router, ms]);
  return null;
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function CopyText({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={secondaryBtn}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

/** A code block with a Copy button on top. */
export function CodeBlock({ text, label }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre aria-label={label} className="overflow-x-auto rounded-lg border border-line bg-panel-2 px-3 py-2.5 pr-16 font-mono text-xs leading-relaxed whitespace-pre text-fg-2">
        {text}
      </pre>
      <button
        type="button"
        onClick={async () => {
          if (await copyText(text)) {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }
        }}
        aria-label={`Copy ${label ?? "code"}`}
        className="absolute top-2 right-2 rounded border border-line bg-panel px-2 py-0.5 text-xs text-muted hover:bg-hover hover:text-fg"
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

/** Tabs over a few snippets (Kubernetes Secret / External Secrets / SOPS). */
export function SnippetTabs({ tabs, label }: { tabs: { id: string; label: string; text: string; note?: ReactNode }[]; label: string }) {
  const [active, setActive] = useState(tabs[0]!.id);
  const tab = tabs.find((t) => t.id === active) ?? tabs[0]!;
  return (
    <div className="grid gap-2">
      <div role="tablist" aria-label={label} className="flex flex-wrap gap-1 border-b border-line">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === active}
            onClick={() => setActive(t.id)}
            className={`-mb-px min-h-9 border-b-2 px-3 ${t.id === active ? "border-accent font-medium text-fg" : "border-transparent text-muted hover:text-fg"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">
        <CodeBlock text={tab.text} label={`${tab.label} snippet`} />
        {tab.note && <p className="mt-2 text-xs text-muted">{tab.note}</p>}
      </div>
    </div>
  );
}

export const KEY_DIR = "/var/run/secrets/charthouse/github-app";

/** Where to put the GitHub App's private key: copy-ready snippets for each secret store. */
export function keySnippets(file: string) {
  return [
    {
      id: "k8s",
      label: "Kubernetes Secret",
      text: `kubectl -n charthouse create secret generic charthouse-github-app \\\n  --from-file=private-key.pem=./${file}\nrm ./${file}`,
    },
    {
      id: "eso",
      label: "External Secrets",
      text: `# 1. Store the key in your secret manager (AWS Secrets Manager shown)
aws secretsmanager create-secret --name charthouse/github-app-private-key \\
  --secret-string file://${file}

# 2. Sync it into the charthouse namespace (the API mounts it read-only)
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: {name: charthouse-github-app, namespace: charthouse}
spec:
  secretStoreRef: {kind: SecretStore, name: <YOUR STORE>}
  target: {name: charthouse-github-app}
  data:
    - secretKey: private-key.pem
      remoteRef: {key: charthouse/github-app-private-key}`,
    },
    {
      id: "sops",
      label: "SOPS",
      text: `# Encrypt the Secret to your cluster's age public key, commit it where Flux applies Charthouse
kubectl -n charthouse create secret generic charthouse-github-app \\
  --from-file=private-key.pem=./${file} --dry-run=client -o yaml > charthouse-github-app.sops.yaml
sops --encrypt --age <AGE PUBLIC KEY> --encrypted-regex '^(data|stringData)$' \\
  --in-place charthouse-github-app.sops.yaml
rm ./${file}`,
    },
  ].map((t) => ({
    ...t,
    note: (
      <>
        The Charthouse manifests already mount the Secret <code className="font-mono">charthouse-github-app</code> at <code className="font-mono">{KEY_DIR}</code>. The API reads the key there on first use
        and again whenever it changes: no restart.
      </>
    ),
  }));
}

/** The key snippets as tabs (a client component, so server pages can render it). */
export function KeySnippetTabs({ file }: { file: string }) {
  return <SnippetTabs label="Secret store" tabs={keySnippets(file)} />;
}

/** The App's private key, once: Copy, Download .pem, and where to put it. Charthouse forgets it when the page goes. */
export function PemHandoff({ pem, slug }: { pem: string; slug: string }) {
  const file = `${slug}.private-key.pem`;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const u = URL.createObjectURL(new Blob([pem], { type: "application/x-pem-file" }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [pem]);
  const firstLine = pem.split("\n")[0] ?? "-----BEGIN PRIVATE KEY-----";
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <pre className="min-w-0 flex-1 overflow-hidden rounded-lg border border-line bg-panel-2 px-3 py-2.5 font-mono text-xs text-ellipsis whitespace-nowrap text-muted">
          {firstLine} •••••••••••••••• ({new TextEncoder().encode(pem).length.toLocaleString()} bytes)
        </pre>
        <CopyText text={pem} />
        {url && (
          <a href={url} download={file} className={secondaryBtn}>
            Download .pem
          </a>
        )}
      </div>
      <p className="text-xs text-muted">Charthouse never stores this key and forgets it when you leave this page. If you lose it, generate a new one in the App&apos;s settings on GitHub.</p>
      <SnippetTabs label="Secret store" tabs={keySnippets(file)} />
    </div>
  );
}

/** Step 1: the first owner, with the one-time setup code. Posts to the API (proxied at /api/auth), which signs them in. */
export function OwnerForm() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/setup/owner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(Object.fromEntries(["code", "name", "email", "password", "organization"].map((k) => [k, String(form.get(k) ?? "")]))),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        setError(body?.message ?? "Could not create the owner");
        setPending(false);
        return;
      }
      router.push("/setup?step=delivery");
      router.refresh();
    } catch {
      setError("Couldn't reach Charthouse. Try again.");
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      <Field label="Setup code" htmlFor="code" hint="Printed once in the API's log at first start. Proves you run this install, so nobody else on the network can claim it first.">
        <input id="code" name="code" required autoComplete="off" spellCheck={false} placeholder="CHS-XXXX-XXXX-XXXX-XXXX" className={`${inputClass} font-mono`} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Your name" htmlFor="name">
          <input id="name" name="name" required maxLength={100} autoComplete="name" className={inputClass} />
        </Field>
        <Field label="Email" htmlFor="email">
          <input id="email" name="email" type="email" required autoComplete="email" className={inputClass} />
        </Field>
        <Field label="Password" htmlFor="password" hint="12 characters or more.">
          <input id="password" name="password" type="password" required minLength={12} autoComplete="new-password" className={inputClass} />
        </Field>
        <Field label="Organization" htmlFor="organization">
          <input id="organization" name="organization" required maxLength={63} placeholder="Platform" className={inputClass} />
        </Field>
      </div>
      {error && (
        <p role="alert" className="rounded-md border border-break/40 bg-break/5 px-3 py-2 text-break">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2.5 pt-1">
        <button type="submit" disabled={pending} className={primaryBtn}>
          {pending ? "Creating…" : "Create owner and continue"}
        </button>
        <span className="text-xs text-muted">Then sign-up closes. Everyone else joins by invitation.</span>
      </div>
    </form>
  );
}

/** Step 2: save the App ID by hand (an App created outside the manifest flow). Not a secret. */
export function AppIdForm({ current }: { current: string | null }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(saveGithubAppId, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-end gap-2">
      <label className="space-y-1">
        <span className="block text-xs text-muted">App ID</span>
        <input name="appId" required inputMode="numeric" pattern="\d{1,12}" defaultValue={current ?? ""} placeholder="123456" className={`${inputClass} w-40 font-mono`} />
      </label>
      <button type="submit" disabled={pending} className={secondaryBtn}>
        {pending ? "Saving…" : "Save App ID"}
      </button>
      {state.error && <span className="text-sm text-break">{state.error}</span>}
      {state.ok && !state.error && <span className="text-sm text-safe">{state.message}</span>}
    </form>
  );
}
