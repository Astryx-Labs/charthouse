"use client";

import type { EnvironmentRequirement, RequirementPreview, TrustPolicy, TrustedSigner } from "@charthouse/contracts";
import { plural } from "@charthouse/core/format";
import { ATTESTATION_LABEL, MODE_LABEL, needsConfirmation, signerProblems, STATUS_LABEL, type SignatureMode } from "@charthouse/core/signatures";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";

import { useConfirm } from "@/components/confirm-dialog";
import { Dialog } from "@/components/exception-dialogs";
import { DANGER_BTN, PRIMARY_BTN, SECONDARY_BTN } from "@/components/signatures";
import { Badge, inputClass } from "@/components/ui";
import { deleteSigner, previewRequirement, saveRequirement, saveSigner } from "@/lib/signature-actions";

type Draft = { id?: string; name: string; kind: "keyless" | "key"; issuer: string; identity: string; identityMatch: "exact" | "regexp"; keyRef: string; trustedFor: "images" | "charts" | "both" };
const EMPTY: Draft = { name: "", kind: "keyless", issuer: "https://token.actions.githubusercontent.com", identity: "", identityMatch: "exact", keyRef: "", trustedFor: "both" };
const SEG = "inline-flex min-h-9 cursor-pointer items-center rounded-md border border-line-strong bg-panel px-3 text-sm text-fg-2 hover:bg-hover has-[:checked]:border-info has-[:checked]:bg-info/10 has-[:checked]:text-fg has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-info";

function Segments<T extends string>({ name, value, options, onChange, label, disabled }: { name: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; label: string; disabled?: boolean }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
      {options.map((o) => (
        <label key={o.value} className={SEG}>
          <input type="radio" name={name} className="sr-only" checked={value === o.value} disabled={disabled} onChange={() => onChange(o.value)} />
          {o.label}
        </label>
      ))}
    </div>
  );
}

/** Add or edit a trusted signer: keyless (issuer + identity, exact or regexp) or a key named by its secret reference. */
export function SignerButton({ signer }: { signer?: TrustedSigner }) {
  const [open, setOpen] = useState(false);
  const [d, setD] = useState<Draft>(signer ? { id: signer.id, name: signer.name, kind: signer.kind, issuer: signer.issuer ?? "", identity: signer.identity ?? "", identityMatch: signer.identityMatch, keyRef: signer.keyRef ?? "", trustedFor: signer.trustedFor } : EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const id = useId();
  const input = { id: d.id, name: d.name.trim(), kind: d.kind, issuer: d.kind === "keyless" ? d.issuer.trim() || null : null, identity: d.kind === "keyless" ? d.identity.trim() || null : null, identityMatch: d.identityMatch, keyRef: d.kind === "key" ? d.keyRef.trim() || null : null, trustedFor: d.trustedFor };
  const problems = signerProblems(input);
  const problem = (field: string) => (d.name || d.identity || d.keyRef ? problems.find((p) => p.field === field)?.message : undefined);
  const submit = () =>
    start(async () => {
      const r = await saveSigner(input);
      if (r.error) return setError(r.error);
      setOpen(false);
      if (!signer) setD(EMPTY);
      router.refresh();
    });
  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  return (
    <>
      <button type="button" className={signer ? SECONDARY_BTN : PRIMARY_BTN} onClick={() => setOpen(true)} aria-haspopup="dialog">
        {signer ? "Edit" : "Add signer"}
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        wide
        title={signer ? `Edit ${signer.name}` : "Add a trusted signer"}
        intro="Images and OCI charts verify when this signer signed them. Keys stay in Kubernetes: Charthouse stores the secret's name, never the key."
        footer={
          <>
            {error && (
              <p role="alert" className="mr-auto max-w-xs text-xs text-break">
                {error}
              </p>
            )}
            <button type="button" className={SECONDARY_BTN} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button" className={PRIMARY_BTN} disabled={pending || problems.length > 0} onClick={submit}>
              {pending ? "Saving…" : "Save signer"}
            </button>
          </>
        }
      >
        <div className="space-y-1.5">
          <label htmlFor={`${id}-name`} className="block font-medium">
            Name
          </label>
          <input id={`${id}-name`} value={d.name} onChange={(e) => set({ name: e.target.value })} className={inputClass} placeholder="Platform release workflow" maxLength={80} />
        </div>
        <fieldset className="space-y-1.5">
          <legend className="font-medium">Kind</legend>
          <Segments name={`${id}-kind`} label="Kind" value={d.kind} onChange={(kind) => set({ kind })} options={[{ value: "keyless", label: "Keyless (OIDC)" }, { value: "key", label: "Key" }]} />
        </fieldset>
        {d.kind === "keyless" ? (
          <>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-issuer`} className="block font-medium">
                OIDC issuer
              </label>
              <input id={`${id}-issuer`} value={d.issuer} onChange={(e) => set({ issuer: e.target.value })} className={`${inputClass} font-mono text-[13px]`} aria-describedby={`${id}-issuer-p`} />
              <p id={`${id}-issuer-p`} className={`text-xs ${problem("issuer") ? "text-warn" : "text-muted"}`}>
                {problem("issuer") ?? "GitHub Actions: https://token.actions.githubusercontent.com"}
              </p>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-identity`} className="block font-medium">
                Identity
              </label>
              <input id={`${id}-identity`} value={d.identity} onChange={(e) => set({ identity: e.target.value })} className={`${inputClass} font-mono text-[13px]`} placeholder="https://github.com/acme/web/.github/workflows/release.yml@refs/heads/main" aria-describedby={`${id}-identity-p`} />
              <Segments name={`${id}-match`} label="Match" value={d.identityMatch} onChange={(identityMatch) => set({ identityMatch })} options={[{ value: "exact", label: "Exact" }, { value: "regexp", label: "Regular expression" }]} />
              <p id={`${id}-identity-p`} className={`text-xs ${problem("identity") ? "text-warn" : "text-muted"}`}>
                {problem("identity") ?? "The certificate's subject: a workflow URL or an email. A regular expression is anchored at both ends."}
              </p>
            </div>
          </>
        ) : (
          <div className="space-y-1.5">
            <label htmlFor={`${id}-key`} className="block font-medium">
              Public key secret
            </label>
            <input id={`${id}-key`} value={d.keyRef} onChange={(e) => set({ keyRef: e.target.value })} className={`${inputClass} font-mono text-[13px]`} placeholder="charthouse/release-cosign-pub" aria-describedby={`${id}-key-p`} />
            <p id={`${id}-key-p`} className={`text-xs ${problem("keyRef") ? "text-warn" : "text-muted"}`}>
              {problem("keyRef") ?? "<namespace>/<secret>[:<key>] (default key cosign.pub), mounted into the API under SIGNATURE_KEYS_DIR. Only a public key is read."}
            </p>
          </div>
        )}
        <fieldset className="space-y-1.5">
          <legend className="font-medium">Trusted for</legend>
          <Segments name={`${id}-for`} label="Trusted for" value={d.trustedFor} onChange={(trustedFor) => set({ trustedFor })} options={[{ value: "images", label: "Images" }, { value: "charts", label: "Charts" }, { value: "both", label: "Both" }]} />
        </fieldset>
      </Dialog>
    </>
  );
}

export function RemoveSignerButton({ signer }: { signer: TrustedSigner }) {
  const { ask, dialog } = useConfirm();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const remove = async () => {
    if (!(await ask({ title: `Remove ${signer.name}?`, body: "Images and charts only it signed stop verifying, and Require environments block them at the next plan or wave. Results are checked again against the new policy.", confirmLabel: "Remove signer", danger: true }))) return;
    start(async () => {
      const r = await deleteSigner(signer.id);
      if (r.error) setError(r.error);
      else router.refresh();
    });
  };
  return (
    <>
      <button type="button" className={DANGER_BTN} onClick={remove} disabled={pending}>
        Remove
      </button>
      {error && (
        <p role="alert" className="text-xs text-break">
          {error}
        </p>
      )}
      {dialog}
    </>
  );
}

const MODES: { value: SignatureMode; label: string }[] = (["off", "warn", "require"] as const).map((m) => ({ value: m, label: MODE_LABEL[m] }));
type Req = TrustPolicy["requirements"][number];

/** One environment's row: Off / Warn / Require per kind; tightening to Require previews what it blocks first. */
export function RequirementRow({ req, canEdit }: { req: Req; canEdit: boolean }) {
  const [r, setR] = useState<EnvironmentRequirement>({ environment: req.environment, images: req.images, charts: req.charts, attestations: req.attestations, attestationTypes: req.attestationTypes });
  const [preview, setPreview] = useState<RequirementPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const id = useId();
  const dirty = r.images !== req.images || r.charts !== req.charts || r.attestations !== req.attestations || r.attestationTypes.join() !== req.attestationTypes.join();
  const save = (confirmed: boolean) =>
    start(async () => {
      setError(null);
      const out = await saveRequirement({ ...r, confirmed });
      if (out.error) return setError(out.error);
      setPreview(null);
      router.refresh();
    });
  const submit = () =>
    start(async () => {
      setError(null);
      if (!needsConfirmation(r, req)) return save(false);
      const p = await previewRequirement(r);
      if (p.error || !p.data) return setError(p.error ?? "Couldn't preview it");
      setPreview(p.data);
    });
  const cell = (k: "images" | "charts" | "attestations", label: string) => (
    <td>
      <Segments name={`${id}-${k}`} label={`${label} in ${req.environment}`} value={r[k]} disabled={!canEdit} onChange={(v) => setR((x) => ({ ...x, [k]: v }))} options={MODES} />
    </td>
  );
  return (
    <tr className="align-top">
      <td className="font-mono">{req.environment}</td>
      {cell("images", "Images")}
      {cell("charts", "Charts (OCI)")}
      <td>
        <Segments name={`${id}-attestations`} label={`Attestations in ${req.environment}`} value={r.attestations} disabled={!canEdit} onChange={(v) => setR((x) => ({ ...x, attestations: v }))} options={MODES} />
        {r.attestations !== "off" && (
          <div className="mt-1.5 flex flex-wrap gap-3 text-xs">
            {(["sbom", "slsa"] as const).map((t) => (
              <label key={t} className="inline-flex items-center gap-1.5">
                <input type="checkbox" disabled={!canEdit} checked={r.attestationTypes.includes(t)} onChange={(e) => setR((x) => ({ ...x, attestationTypes: e.target.checked ? [...new Set([...x.attestationTypes, t])] : x.attestationTypes.filter((y) => y !== t) }))} />
                {ATTESTATION_LABEL[t]}
              </label>
            ))}
          </div>
        )}
      </td>
      <td className="text-xs text-muted">{req.updatedBy ? `${req.updatedBy}` : "never set"}</td>
      <td className="text-right">
        {canEdit && (
          <button type="button" className={PRIMARY_BTN} disabled={!dirty || pending || (r.attestations !== "off" && !r.attestationTypes.length)} onClick={submit}>
            {pending ? "Saving…" : "Save"}
          </button>
        )}
        {error && (
          <p role="alert" className="mt-1 max-w-xs text-left text-xs text-break">
            {error}
          </p>
        )}
        <Dialog
          open={!!preview}
          onClose={() => setPreview(null)}
          wide
          title={`Require signatures in ${req.environment}?`}
          intro={
            preview && preview.blocked.length === 0
              ? "Nothing running there now would be blocked. New rollouts to it need verified images from now on."
              : "From now on, plans and waves to this environment are blocked for what isn't verified (unless excepted). This runs there now:"
          }
          footer={
            <>
              <button type="button" className={SECONDARY_BTN} onClick={() => setPreview(null)}>
                Cancel
              </button>
              <button type="button" className={DANGER_BTN} disabled={pending} onClick={() => save(true)}>
                {pending ? "Saving…" : "Require it"}
              </button>
            </>
          }
        >
          {preview && (
            <div className="space-y-3">
              {preview.blocked.length > 0 && (
                <ul className="max-h-72 space-y-2 overflow-y-auto">
                  {preview.blocked.map((b) => (
                    <li key={b.digest} className="rounded-md border border-line px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={b.status === "untrusted" ? "breaking" : b.status === "unsigned" ? "warning" : "muted"}>{b.subject === "attestation" ? "missing attestation" : STATUS_LABEL[b.status]}</Badge>
                        <span className="break-all font-mono text-[12px]">{b.display}</span>
                      </div>
                      <p className="mt-1 text-xs text-muted">
                        {b.releases
                          .slice(0, 3)
                          .map((x) => `${x.cluster} · ${x.namespace}/${x.name}`)
                          .join(", ")}
                        {b.releases.length > 3 ? ` and ${b.releases.length - 3} more` : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-xs text-muted">
                {preview.notChecked > 0 && `${plural(preview.notChecked, "image")} not verified yet count as failing until they are. `}
                {preview.excepted > 0 && `${plural(preview.excepted, "signature exception")} keeps something through. `}
                Running workloads aren&apos;t touched: this gates rollouts (and the admission policy, if you deliver one).
              </p>
            </div>
          )}
        </Dialog>
      </td>
    </tr>
  );
}
